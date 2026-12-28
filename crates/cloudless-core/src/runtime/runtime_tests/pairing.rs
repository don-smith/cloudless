use super::cluster::{DEFAULT_DEADLINE, SyncCluster};
use crate::OnboardingError;
use crate::runtime::RuntimeSyncReceiver;
use crate::synchronization::{SyncReceiver, SyncRejection};
use std::sync::Arc;

/// Verifies: TEAM.SYS.MEM-R06, TEAM.SYS.MEM-R09, TEAM.SYS.ID-R08, TEAM.SYS.TRANS-R05, TEAM.SYS.TRANS-R06
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pairing_grants_require_the_attachment_and_local_revocation_overrides_a_bootstrap_in_flight()
 {
    let cluster =
        SyncCluster::start_paused("pairing-revocation", &["issuer", "device", "outsider"]).await;
    let issuer = cluster.node("issuer");
    let device = cluster.node("device");
    let workspace = issuer.create_workspace("Pairing grant").unwrap().id();
    let package = "team.cloudless.pairing-test";
    let record = issuer
        .append_record(workspace, package, "test", b"seed")
        .unwrap();
    let receiver = RuntimeSyncReceiver {
        person: None,
        state: Arc::downgrade(&issuer.state),
        clock: Arc::clone(&issuer.clock),
        demand: Arc::clone(&issuer.membership_demand),
        health: Arc::clone(&issuer.health),
    };
    let target = device.public_identity();
    let offer = issuer
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    assert!(matches!(
        receiver.protection_bundle_for(workspace, package, target),
        Err(SyncRejection::NotMember)
    ));
    let paired = device.link_device(&offer, "Laptop").await.unwrap();
    assert_eq!(
        cluster
            .node("outsider")
            .link_device(&offer, "Outsider")
            .await,
        Err(OnboardingError::AlreadyUsed)
    );
    let bundle = receiver
        .protection_bundle_for(workspace, package, target)
        .unwrap()
        .unwrap();
    let (author, admission) =
        crate::synchronization::protection_grant_binding(&bundle.grant).unwrap();
    let attachment = paired.membership.epoch();
    let mut changes = issuer
        .subscribe_membership(
            workspace,
            crate::MembershipEpoch::new(attachment.value() - 1),
        )
        .unwrap();
    let attached = changes
        .next_transition_timeout(std::time::Duration::ZERO)
        .unwrap()
        .unwrap();
    assert_eq!(attached.epoch(), attachment);
    assert_eq!(&admission, attached.cause().as_bytes());
    assert_eq!(author, issuer.public_identity());
    assert!(matches!(
        receiver.protection_bundle_for(workspace, package, cluster.identity("outsider")),
        Err(SyncRejection::NotMember)
    ));

    issuer
        .replicate_records_to_address_for_test(
            workspace,
            package,
            cluster.address("device"),
            target,
        )
        .await
        .unwrap();
    assert_eq!(
        cluster.record_ids("device", workspace, package),
        [record.record_id()].into()
    );
    assert!(
        cluster
            .record_ids("outsider", workspace, package)
            .is_empty()
    );

    // Pause only after an authenticated, still-current bootstrap has arrived.
    device.hold_next_join_after_response_for_test();
    let (result, ()) = tokio::join!(device.link_device(&offer, "Laptop"), async {
        tokio::time::timeout(
            DEFAULT_DEADLINE,
            device.wait_for_join_held_after_response_for_test(),
        )
        .await
        .unwrap();
        issuer.remove_device(workspace, target).unwrap();
        cluster
            .replicate_membership("issuer", "device", workspace)
            .await;
        assert!(!cluster.members("device", workspace).contains(&target));
        device.release_join_held_after_response_for_test();
    });
    assert_eq!(result, Err(OnboardingError::AdmissionNoLongerCurrent));
    assert_eq!(
        device.link_device(&offer, "Laptop").await,
        Err(OnboardingError::AdmissionNoLongerCurrent)
    );
    assert!(matches!(
        receiver.protection_bundle_for(workspace, package, target),
        Err(SyncRejection::NotMember)
    ));
    let outcome = device
        .probe_package_sync_for_test(
            cluster.address("issuer"),
            workspace,
            package,
            issuer.public_identity(),
        )
        .await;
    assert_eq!(
        outcome,
        crate::runtime::test_hooks::ProbeOutcome::Refused(
            crate::synchronization::Refusal::NotAuthorized
        )
    );
    let retained = device
        .open_records(workspace, package, &[record.sealed_record().to_vec()])
        .unwrap();
    assert_eq!(retained[0].canonical(), b"seed");
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.MEM-R03, TEAM.SYS.MEM-R09, TEAM.SYS.TRANS-R05
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_revoked_issuer_cannot_redeem_or_recover_even_if_its_prior_attachment_survives() {
    let cluster = SyncCluster::start_paused(
        "pairing-issuer-removal",
        &["manager", "issuer", "device", "fresh"],
    )
    .await;
    let manager = cluster.node("manager");
    let issuer = cluster.node("issuer");
    let device = cluster.node("device");
    let fresh = cluster.node("fresh");
    let workspace = manager.create_workspace("Issuer removal").unwrap().id();
    let invitation = manager
        .create_workspace_invitation(workspace)
        .await
        .unwrap();
    issuer.join_workspace(&invitation).await.unwrap();
    let used = issuer
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    let unused = issuer
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    device.link_device(&used, "Laptop").await.unwrap();
    cluster
        .replicate_membership("issuer", "manager", workspace)
        .await;
    // The export is still authorized, but the joiner learns of the issuer's
    // retirement before confirming the exact import it already committed.
    device.hold_next_join_after_response_for_test();
    let (confirmation, current_version) =
        tokio::join!(device.link_device(&used, "Laptop"), async {
            tokio::time::timeout(
                DEFAULT_DEADLINE,
                device.wait_for_join_held_after_response_for_test(),
            )
            .await
            .unwrap();
            manager
                .remove_device(workspace, issuer.public_identity())
                .unwrap();
            cluster
                .replicate_membership("manager", "device", workspace)
                .await;
            let current = cluster.members("device", workspace);
            assert!(!current.contains(&issuer.public_identity()));
            assert!(current.contains(&device.public_identity()));
            let version = device.membership_snapshot(workspace).unwrap().version();
            device.release_join_held_after_response_for_test();
            version
        });
    assert_eq!(
        confirmation
            .expect("the exact local import is still current")
            .membership
            .version(),
        current_version,
    );
    cluster
        .replicate_membership("manager", "issuer", workspace)
        .await;
    let members = cluster.members("issuer", workspace);
    assert!(!members.contains(&issuer.public_identity()));
    assert!(members.contains(&device.public_identity()));
    assert_eq!(
        device.link_device(&used, "Laptop").await,
        Err(OnboardingError::AdmissionNoLongerCurrent)
    );
    assert_eq!(
        fresh.link_device(&unused, "Fresh").await,
        Err(OnboardingError::AdmissionNoLongerCurrent)
    );
    assert!(fresh.list_workspaces().unwrap().is_empty());
    cluster.finish().await;
}
