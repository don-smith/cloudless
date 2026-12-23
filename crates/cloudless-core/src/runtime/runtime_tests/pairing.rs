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
    device.claim_device_pairing(&offer).await.unwrap();
    assert!(matches!(
        receiver.protection_bundle_for(workspace, package, target),
        Err(SyncRejection::NotMember)
    ));
    let pending = issuer.pending_device_pairings(workspace).unwrap()[0];
    issuer
        .approve_device_pairing(workspace, pending.id, "Laptop")
        .unwrap();
    let paired = device.complete_device_pairing(&offer).await.unwrap();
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
    let (result, ()) = tokio::join!(device.complete_device_pairing(&offer), async {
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
        device.complete_device_pairing(&offer).await,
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
