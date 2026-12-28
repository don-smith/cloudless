#[path = "../../../../test-support/schema_26.rs"]
mod schema_26;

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
    let issued = offer.verified().unwrap();
    let redeem = |boundary| {
        respond_to_pairing_with_fault(
            &issuer.state,
            joiner.public_identity(),
            PairingRequest {
                token: issued.token.clone(),
                genesis: issued.genesis_id,
                label: "Laptop".into(),
            },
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
        redeem(RedemptionBoundary::BeforeCommit),
        Err(OnboardingError::LocalConflict)
    );
    assert_eq!(rows(&issuer), (0, 0));
    assert_eq!(issuer.membership_snapshot(workspace).unwrap(), original);
    assert_eq!(
        redeem(RedemptionBoundary::AfterCommit),
        Err(OnboardingError::UncertainStorageOutcome)
    );
    assert_eq!(rows(&issuer), (1, 0));
    assert_eq!(
        joiner.link_device(&offer, "Different label").await,
        Err(OnboardingError::UncertainStorageOutcome)
    );
    issuer.shutdown().await.unwrap();
    drop(issuer);
    time.store(issued.token.expires_at_unix_ms + 1, Ordering::Relaxed);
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
    let Err(interruption) = joiner.link_device(&offer, "Different label").await else {
        panic!("lost response cannot confirm the import");
    };
    assert!(interruption.is_retryable());
    assert_eq!(
        interruption.to_string(),
        "workspace onboarding connection was interrupted"
    );
    assert!(joiner.list_workspaces().unwrap().is_empty());
    assert_eq!(rows(&issuer), (1, 0));

    joiner.invalidate_next_bootstrap_for_test();
    assert_eq!(
        joiner.link_device(&offer, "Different label").await,
        Err(OnboardingError::InvalidBootstrap)
    );
    assert!(joiner.list_workspaces().unwrap().is_empty());
    assert_eq!(rows(&joiner), (0, 0));

    let failed_before = joiner
        .link_device_inner(&offer, "Different label", |boundary| {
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
        .link_device_inner(&offer, "Different label", |boundary| {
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
        joiner.link_device(&offer, "Different label").await,
        Err(OnboardingError::UncertainStorageOutcome)
    );
    joiner.shutdown().await.unwrap();
    drop(joiner);
    let joiner = CoreRuntime::open_for_onboarding_test(joiner_config)
        .await
        .unwrap();
    let recovered = joiner.link_device(&offer, "Different label").await.unwrap();
    assert_eq!(recovered.membership, accepted);
    assert_eq!(
        joiner
            .device_roster(workspace)
            .unwrap()
            .devices
            .iter()
            .find(|device| device.identity == joiner.public_identity())
            .unwrap()
            .label
            .as_deref(),
        Some("Laptop")
    );
    assert_eq!(
        joiner.link_device(&offer, "Different label").await.unwrap(),
        recovered
    );
    assert_eq!(rows(&joiner), (0, 1));
    assert_eq!(rows(&issuer), (1, 0));
    joiner.shutdown().await.unwrap();
    issuer.shutdown().await.unwrap();
}

/// Verifies: TEAM.SYS.MEM-R03, TEAM.SYS.MEM-R09
#[tokio::test]
async fn unused_device_offer_expires_in_five_minutes_but_ordinary_offer_lasts_fifteen() {
    let issuer_dir = TestDirectory::new("pairing-expiry-issuer");
    let joiner_dir = TestDirectory::new("pairing-expiry-joiner");
    let issuer_time = SystemClock.now_unix_ms();
    let time = Arc::new(AtomicI64::new(issuer_time));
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
    let ordinary = issuer.create_workspace_invitation(workspace).await.unwrap();
    let offer = issuer
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    assert_eq!(
        ordinary.verified().unwrap().token.expires_at_unix_ms,
        issuer_time + 15 * 60_000
    );
    assert_eq!(
        offer.verified().unwrap().token.expires_at_unix_ms,
        issuer_time + 5 * 60_000
    );
    time.store(issuer_time + 5 * 60_000, Ordering::Relaxed);
    assert_eq!(
        joiner.link_device(&offer, "Laptop").await,
        Err(OnboardingError::Expired)
    );
    assert_eq!(issuer.membership_snapshot(workspace).unwrap(), original);
    assert!(joiner.list_workspaces().unwrap().is_empty());
    joiner.join_workspace(&ordinary).await.unwrap();
    joiner.shutdown().await.unwrap();
    issuer.shutdown().await.unwrap();
}

/// Verifies: TEAM.SYS.MEM-R03, TEAM.SYS.MEM-R09, TEAM.SYS.TRANS-R05
#[tokio::test]
async fn schema_cutover_retires_stored_draft_offers_but_preserves_historical_links() {
    let issuer_dir = TestDirectory::new("pairing-draft-issuer");
    let joined_dir = TestDirectory::new("pairing-draft-joined");
    let fresh_dir = TestDirectory::new("pairing-draft-fresh");
    let issuer_config = CoreRuntimeConfig::new(&issuer_dir);
    let joined_config = CoreRuntimeConfig::new(&joined_dir);
    let issuer = CoreRuntime::open_for_onboarding_test(issuer_config.clone())
        .await
        .unwrap();
    let joined = CoreRuntime::open_for_onboarding_test(joined_config.clone())
        .await
        .unwrap();
    let fresh = CoreRuntime::open_for_onboarding_test(CoreRuntimeConfig::new(&fresh_dir))
        .await
        .unwrap();
    let workspace = issuer.create_workspace("Historical pairing").unwrap();
    let id = workspace.id();
    // The new flow writes the same canonical attachment and import receipt as the draft.
    let completed = issuer.create_device_pairing_invitation(id).await.unwrap();
    let historical = joined
        .link_device(&completed, "Historical laptop")
        .await
        .unwrap();
    let (draft, genesis) = {
        let state = issuer.state.lock().unwrap();
        let now = state.clock.now_unix_ms();
        let draft = crate::invitation::sign_token_for_kind(
            &state.secret_key,
            id,
            now,
            now + INVITATION_LIFETIME_MS,
            [7; 32],
            crate::invitation::InvitationKind::Device,
        )
        .unwrap();
        let genesis = state.memberships.get(&id).unwrap().genesis_id();
        (draft, genesis)
    };
    let completed = completed.verified().unwrap();
    issuer.shutdown().await.unwrap();
    joined.shutdown().await.unwrap();
    drop((issuer, joined));

    let schema_24 = include_str!("../../../../migrations/0024_device_pairing.sql");
    let old_offer_table = schema_24
        .split_once("CREATE TABLE device_pairing_imports")
        .unwrap()
        .0;
    let db = rusqlite::Connection::open(issuer_dir.join("core.sqlite3")).unwrap();
    schema_26::rewind_record_scopes_to_v26(&db);
    db.execute_batch(&format!(
        "ALTER TABLE device_pairing_offers RENAME TO new_offers;\n{old_offer_table}\n
        INSERT INTO device_pairing_offers SELECT token_id, workspace_id, issuer, person_group,
            expires_at_unix_ms, recipient, 0, attachment FROM new_offers;
        DROP TABLE new_offers; PRAGMA user_version=25;"
    ))
    .unwrap();
    db.execute("INSERT INTO device_pairing_offers (token_id, workspace_id, issuer, person_group, expires_at_unix_ms)
        SELECT ?1, workspace_id, issuer, person_group, ?2 FROM device_pairing_offers WHERE token_id=?3",
        rusqlite::params![draft.id.as_bytes().as_slice(), draft.expires_at_unix_ms, completed.token.id.as_bytes().as_slice()]).unwrap();
    drop(db);
    let db = rusqlite::Connection::open(joined_dir.join("core.sqlite3")).unwrap();
    schema_26::rewind_record_scopes_to_v26(&db);
    db.execute_batch(&format!(
        "DROP TABLE device_pairing_offers;\n{old_offer_table}\nPRAGMA user_version=25;"
    ))
    .unwrap();
    drop(db);

    let issuer = CoreRuntime::open_for_onboarding_test(issuer_config)
        .await
        .unwrap();
    let joined = CoreRuntime::open_for_onboarding_test(joined_config)
        .await
        .unwrap();
    assert_eq!(
        issuer.membership_snapshot(id).unwrap(),
        historical.membership
    );
    assert_eq!(joined.list_workspaces().unwrap(), vec![workspace]);
    assert_eq!(
        joined.membership_snapshot(id).unwrap(),
        historical.membership
    );
    assert_eq!(rows(&joined), (0, 1));
    assert_eq!(rows(&issuer), (0, 0));
    // Use a current transfer/route with the genuine signed draft offer to check
    // retirement at the issuer, separately from the old copyable format.
    let offered =
        DevicePairingInvitation::from_parts(&draft, genesis, issuer.endpoint_address_for_test())
            .unwrap();
    let draft_text = offered.encoded().replacen(
        "cloudless-device-pairing-v2.",
        "cloudless-device-pairing-v1.",
        1,
    );
    assert!(draft_text.parse::<DevicePairingInvitation>().is_err());
    assert_eq!(
        fresh.link_device(&offered, "Laptop").await,
        Err(OnboardingError::Expired)
    );
    assert!(fresh.list_workspaces().unwrap().is_empty());
    assert_eq!(
        issuer.membership_snapshot(id).unwrap(),
        historical.membership
    );
    for runtime in [&issuer, &joined, &fresh] {
        runtime.shutdown().await.unwrap();
    }
}
