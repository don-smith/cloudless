use super::*;
use crate::test_directory::TestDirectory;
use std::sync::atomic::{AtomicI64, Ordering};

fn rows(runtime: &CoreRuntime) -> (i64, i64) {
    runtime
        .state
        .lock()
        .unwrap()
        .connection
        .query_row(
            "SELECT (SELECT COUNT(*) FROM device_pairing_offers WHERE attachment IS NOT NULL),
                (SELECT COUNT(*) FROM device_pairing_imports)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
}

/// Verifies: TEAM.SYS.MEM-R03, TEAM.SYS.MEM-R09, TEAM.SYS.TRANS-R05
#[tokio::test]
async fn pairing_commit_edges_recover_one_attachment_and_one_import_after_reopen() {
    let issuer_dir = TestDirectory::new("pairing-issuer-reopen");
    let joiner_dir = TestDirectory::new("pairing-joiner-reopen");
    let issuer_config = CoreRuntimeConfig::new(&issuer_dir);
    let joiner_config = CoreRuntimeConfig::new(&joiner_dir);
    let time = Arc::new(AtomicI64::new(SystemClock.now_unix_ms()));
    let open_issuer = || {
        CoreRuntime::open_with_clock(
            issuer_config.clone(),
            Box::new(crate::runtime::tests::AdjustableClock(Arc::clone(&time))),
        )
    };
    let issuer = open_issuer().await.unwrap();
    let joiner = CoreRuntime::open_for_onboarding_test(joiner_config.clone())
        .await
        .unwrap();
    let workspace = issuer.create_workspace("Pairing recovery").unwrap().id();
    let original = issuer.membership_snapshot(workspace).unwrap();
    let offer = issuer
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    joiner.claim_device_pairing(&offer).await.unwrap();
    let pending = issuer.pending_device_pairings(workspace).unwrap()[0];
    let approve = |boundary| {
        issuer.decide_device_pairing(
            workspace,
            pending.id,
            pairing::Decision::Approve("Laptop"),
            |reached| {
                if reached == boundary {
                    Err(StorageError::Io)
                } else {
                    Ok(())
                }
            },
        )
    };
    assert_eq!(
        approve(RedemptionBoundary::BeforeCommit),
        Err(OnboardingError::LocalConflict)
    );
    assert_eq!(rows(&issuer), (0, 0));
    assert_eq!(issuer.membership_snapshot(workspace).unwrap(), original);
    assert_eq!(
        issuer.pending_device_pairings(workspace).unwrap(),
        vec![pending]
    );
    assert_eq!(
        approve(RedemptionBoundary::AfterCommit),
        Err(OnboardingError::UncertainStorageOutcome)
    );
    assert_eq!(rows(&issuer), (1, 0));
    assert_eq!(
        joiner.complete_device_pairing(&offer).await,
        Err(OnboardingError::UncertainStorageOutcome)
    );
    let issued = offer.verified().unwrap();
    issuer.shutdown().await.unwrap();
    drop(issuer);
    time.store(pending.expires_at_unix_ms + 1, Ordering::Relaxed);
    let issuer = open_issuer().await.unwrap();
    // On loopback a reopened endpoint binds a new port. Replace just the public
    // address hint, preserving the exact signed invitation and genesis.
    let offer = DevicePairingInvitation::from_parts(
        &issued.token,
        issued.genesis_id,
        issuer.endpoint_address_for_test(),
    )
    .unwrap();
    let accepted = issuer.membership_snapshot(workspace).unwrap();
    assert_eq!(accepted.epoch().value(), original.epoch().value() + 1);
    assert_eq!(rows(&issuer), (1, 0));

    issuer.drop_next_onboarding_response_for_test();
    assert!(joiner.complete_device_pairing(&offer).await.is_err());
    assert!(joiner.list_workspaces().unwrap().is_empty());
    assert_eq!(rows(&issuer), (1, 0));

    let failed_before = joiner
        .complete_device_pairing_inner(&offer, |boundary| {
            if boundary == ImportBoundary::BeforeCommit {
                Err(StorageError::Io)
            } else {
                Ok(())
            }
        })
        .await;
    assert_eq!(failed_before, Err(OnboardingError::LocalConflict));
    assert!(joiner.list_workspaces().unwrap().is_empty());
    assert_eq!(rows(&joiner), (0, 0));
    let failed_after = joiner
        .complete_device_pairing_inner(&offer, |boundary| {
            if boundary == ImportBoundary::AfterCommit {
                Err(StorageError::UncertainOutcome)
            } else {
                Ok(())
            }
        })
        .await;
    assert_eq!(failed_after, Err(OnboardingError::UncertainStorageOutcome));
    assert_eq!(rows(&joiner), (0, 1));
    assert_eq!(
        joiner.complete_device_pairing(&offer).await,
        Err(OnboardingError::UncertainStorageOutcome)
    );
    joiner.shutdown().await.unwrap();
    drop(joiner);
    let joiner = CoreRuntime::open_for_onboarding_test(joiner_config)
        .await
        .unwrap();
    let recovered = joiner.complete_device_pairing(&offer).await.unwrap();
    assert_eq!(recovered.membership, accepted);
    assert_eq!(
        joiner.complete_device_pairing(&offer).await.unwrap(),
        recovered
    );
    assert_eq!(rows(&joiner), (0, 1));
    assert_eq!(rows(&issuer), (1, 0));
    joiner.shutdown().await.unwrap();
    issuer.shutdown().await.unwrap();
}

/// Verifies: TEAM.SYS.MEM-R03, TEAM.SYS.MEM-R09
#[tokio::test]
async fn an_unapproved_claim_expires_without_changing_the_roster() {
    let issuer_dir = TestDirectory::new("pairing-expiry-issuer");
    let joiner_dir = TestDirectory::new("pairing-expiry-joiner");
    let time = Arc::new(AtomicI64::new(SystemClock.now_unix_ms()));
    let issuer = CoreRuntime::open_with_clock(
        CoreRuntimeConfig::new(&issuer_dir),
        Box::new(crate::runtime::tests::AdjustableClock(Arc::clone(&time))),
    )
    .await
    .unwrap();
    let joiner = CoreRuntime::open_for_onboarding_test(CoreRuntimeConfig::new(&joiner_dir))
        .await
        .unwrap();
    let workspace = issuer.create_workspace("Pairing expiry").unwrap().id();
    let original = issuer.membership_snapshot(workspace).unwrap();
    let offer = issuer
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    joiner.claim_device_pairing(&offer).await.unwrap();
    let pending = issuer.pending_device_pairings(workspace).unwrap()[0];
    time.store(pending.expires_at_unix_ms, Ordering::Relaxed);
    assert_eq!(
        issuer.approve_device_pairing(workspace, pending.id, "Laptop"),
        Err(OnboardingError::Expired)
    );
    assert_eq!(
        joiner.complete_device_pairing(&offer).await,
        Err(OnboardingError::Expired)
    );
    assert!(
        issuer
            .pending_device_pairings(workspace)
            .unwrap()
            .is_empty()
    );
    assert_eq!(issuer.membership_snapshot(workspace).unwrap(), original);
    assert!(joiner.list_workspaces().unwrap().is_empty());
    joiner.shutdown().await.unwrap();
    issuer.shutdown().await.unwrap();
}
