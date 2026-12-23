#[path = "../test-support/test_directory.rs"]
mod test_directory;
use cloudless_core::{
    CoreRuntime, CoreRuntimeConfig, PersonNameError, PrincipalKind, SynchronizationError,
};
use test_directory::TestDirectory;

fn directory() -> TestDirectory {
    TestDirectory::new("principals")
}
async fn open(path: &std::path::Path) -> CoreRuntime {
    CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(path))
        .await
        .unwrap()
}

#[tokio::test]
async fn agent_custody_name_and_removal_survive_restart_without_resurrection() {
    let path = directory();
    let runtime = open(&path).await;
    let workspace = runtime
        .create_workspace_with_person_name("Team", "Steward")
        .unwrap()
        .id();
    let person = runtime
        .workspace_person(workspace, runtime.public_identity())
        .unwrap()
        .unwrap();
    let first = runtime.add_agent(workspace, "First").unwrap();
    let second = runtime.add_agent(workspace, "Second").unwrap();
    assert_ne!(first, second);
    let (_, rows) = runtime.principals_snapshot(workspace).unwrap();
    assert_eq!(rows.len(), 3);
    let agent = runtime.principal(workspace, first).unwrap().unwrap();
    assert_eq!(agent.kind(), PrincipalKind::Agent);
    assert_eq!(agent.steward_principal_id(), Some(person.id()));
    assert_eq!(agent.name(), Some("First"));
    runtime
        .rename_principal(workspace, first, "Renamed")
        .unwrap();
    runtime.remove_agent(workspace, first).unwrap();
    assert!(runtime.principal(workspace, first).unwrap().is_none());
    assert_eq!(
        runtime
            .principal(workspace, second)
            .unwrap()
            .unwrap()
            .name(),
        Some("Second")
    );
    assert_eq!(
        runtime.remove_agent(workspace, first),
        Err(PersonNameError::AgentNotFound)
    );
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let reopened = open(&path).await;
    assert!(reopened.principal(workspace, first).unwrap().is_none());
    assert!(reopened.principal(workspace, second).unwrap().is_some());
    // A retained local custody row must never put a remotely removed key back
    // in a current registry: the registry is exclusively membership-derived.
    reopened.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}

/// Verifies: TEAM.SYS.ID-R10, TEAM.SYS.PKG-R03
#[tokio::test]
async fn a_paired_device_does_not_inherit_agent_custody_or_bindings() {
    let original_path = directory();
    let paired_path = directory();
    let original = open(&original_path).await;
    let paired = open(&paired_path).await;
    let workspace = original.create_workspace("Team").unwrap().id();
    let agent = original.add_agent(workspace, "Local Agent").unwrap();
    original
        .bind_agent_package(workspace, agent, "team.cloudless.test")
        .unwrap();
    let offer = original
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    paired.claim_device_pairing(&offer).await.unwrap();
    let claim = original.pending_device_pairings(workspace).unwrap();
    original
        .approve_device_pairing(workspace, claim[0].id, "Laptop")
        .unwrap();
    paired.complete_device_pairing(&offer).await.unwrap();
    assert_eq!(
        original.local_agent_candidates(workspace).unwrap()[0].id(),
        agent
    );
    assert!(paired.principal(workspace, agent).unwrap().is_some());
    assert!(paired.local_agent_candidates(workspace).unwrap().is_empty());
    assert_eq!(
        paired
            .bound_agent(workspace, "team.cloudless.test")
            .unwrap(),
        None
    );
    assert_eq!(
        paired.bind_agent_package(workspace, agent, "team.cloudless.test"),
        Err(PersonNameError::NotOwnPerson)
    );
    assert_eq!(
        paired.rename_principal(workspace, agent, "Not my Agent"),
        Err(PersonNameError::NotOwnPerson)
    );
    paired.shutdown().await.unwrap();
    original.shutdown().await.unwrap();
}

#[tokio::test]
async fn non_steward_cannot_rename_or_bind_remote_agent_but_manager_can_remove_one() {
    let manager_path = directory();
    let steward_path = directory();
    let manager = open(&manager_path).await;
    let steward = open(&steward_path).await;
    let workspace = manager.create_workspace("Team").unwrap().id();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let invitation = loop {
        match manager.create_workspace_invitation(workspace).await {
            Ok(invitation) => break invitation,
            Err(_) if std::time::Instant::now() < deadline => {
                // negative-wait: bounded backoff while the invitation transport becomes ready.
                tokio::time::sleep(std::time::Duration::from_millis(100)).await
            }
            Err(error) => panic!("invitation readiness: {error}"),
        }
    };
    steward.join_workspace(&invitation).await.unwrap();
    manager.remember_loopback_peer_for_tests(&steward);
    steward.remember_loopback_peer_for_tests(&manager);
    let mut manager_principals = manager.subscribe_principals(workspace).unwrap();
    let first = steward.add_agent(workspace, "One").unwrap();
    let second = steward.add_agent(workspace, "Two").unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while manager.principal(workspace, first).unwrap().is_none()
        && std::time::Instant::now() < deadline
    {
        // poll-interval: bounded retry until the peer has the Agent membership.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(manager.principal(workspace, first).unwrap().is_some());
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        manager_principals.changed(),
    )
    .await
    .unwrap()
    .unwrap();
    let (added_cursor, added_rows) = manager.principals_snapshot(workspace).unwrap();
    assert!(added_rows.iter().any(|row| row.id() == first));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(25);
    while manager.principal(workspace, first).unwrap().unwrap().name() != Some("One")
        && std::time::Instant::now() < deadline
    {
        // poll-interval: bounded retry until the private name edit replicates.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(
        manager.principal(workspace, first).unwrap().unwrap().name(),
        Some("One")
    );
    assert_eq!(
        manager.rename_principal(workspace, first, "No"),
        Err(PersonNameError::NotOwnPerson)
    );
    assert_eq!(
        manager.bind_agent_package(workspace, first, "pkg"),
        Err(PersonNameError::NotOwnPerson)
    );
    let mut steward_principals = steward.subscribe_principals(workspace).unwrap();
    steward
        .bind_agent_package(workspace, first, "agent.runtime")
        .unwrap();
    assert_eq!(
        steward.bound_agent(workspace, "agent.runtime").unwrap(),
        Some(first)
    );
    manager.remove_agent(workspace, first).unwrap();
    assert!(manager.principal(workspace, first).unwrap().is_none());
    let (removed_cursor, removed_rows) = manager.principals_snapshot(workspace).unwrap();
    assert!(removed_cursor > added_cursor);
    assert!(!removed_rows.iter().any(|row| row.id() == first));
    assert!(manager.principal(workspace, second).unwrap().is_some());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while steward.principal(workspace, first).unwrap().is_some()
        && std::time::Instant::now() < deadline
    {
        // poll-interval: bounded retry until the Manager removal replicates.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(steward.principal(workspace, first).unwrap().is_none());
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        steward_principals.changed(),
    )
    .await
    .unwrap()
    .unwrap();
    let (_, steward_rows) = steward.principals_snapshot(workspace).unwrap();
    assert!(!steward_rows.iter().any(|row| row.id() == first));
    // A peer-removed Agent has left the registry: the binding read is None and
    // the key never signs again, whatever local rows remain.
    assert_eq!(
        steward.bound_agent(workspace, "agent.runtime").unwrap(),
        None
    );
    assert_eq!(
        steward
            .append_record_as_principal(
                workspace,
                "agent.runtime",
                "message.post",
                b"late",
                Some(first)
            )
            .err(),
        Some(SynchronizationError::PrincipalNotBound)
    );
    assert_eq!(
        steward
            .principal(workspace, second)
            .unwrap()
            .unwrap()
            .kind(),
        PrincipalKind::Agent
    );
    assert_eq!(
        steward.rename_principal(workspace, first, "Resurrect"),
        Err(PersonNameError::NotOwnPerson)
    );
    assert_eq!(
        steward.bind_agent_package(workspace, second, "internal:cloudless.principals"),
        Err(PersonNameError::InvalidPackageIdentity)
    );
    assert_eq!(
        steward.bind_agent_package(workspace, second, "not-ascii-🦀"),
        Err(PersonNameError::InvalidPackageIdentity)
    );
    steward
        .bind_agent_package(workspace, second, "agent.runtime")
        .unwrap();
    assert_eq!(
        steward.bound_agent(workspace, "agent.runtime").unwrap(),
        Some(second)
    );
    manager
        .revoke_member(workspace, steward.public_identity())
        .unwrap();
    assert!(manager.principal(workspace, second).unwrap().is_none());
    manager.shutdown().await.unwrap();
    steward.shutdown().await.unwrap();
    std::fs::remove_dir_all(manager_path).unwrap();
    std::fs::remove_dir_all(steward_path).unwrap();
}

fn admission_rows(path: &std::path::Path) -> (i64, i64, i64, i64) {
    let db = rusqlite::Connection::open(path.join("core.sqlite3")).unwrap();
    db.query_row(
        "SELECT (SELECT COUNT(*) FROM membership_operations WHERE action=5),
                (SELECT COUNT(*) FROM agent_keys),
                (SELECT COUNT(*) FROM principal_names n JOIN workspace_principals p USING(workspace_id,principal_id) WHERE p.kind='agent'),
                (SELECT COUNT(*) FROM pending_principal_name_edits e JOIN workspace_principals p USING(workspace_id,principal_id) WHERE p.kind='agent')",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).unwrap()
}

#[tokio::test]
async fn failed_named_agent_add_commits_neither_membership_nor_custody() {
    use cloudless_core::AgentAddFaultForTests as Fault;
    for boundary in [
        Fault::BeforeName,
        Fault::BeforeCommit,
        Fault::BootstrapBound,
    ] {
        let path = directory();
        let runtime = open(&path).await;
        let workspace = runtime
            .create_workspace_with_person_name("Team", "Owner")
            .unwrap()
            .id();
        let before = runtime.membership_snapshot(workspace).unwrap();
        assert!(
            runtime
                .add_agent_with_fault_for_tests(workspace, "Agent", boundary)
                .is_err()
        );
        assert_eq!(runtime.membership_snapshot(workspace).unwrap(), before);
        assert_eq!(admission_rows(&path), (0, 0, 0, 0));
        let id = runtime.add_agent(workspace, "Agent").unwrap();
        assert_eq!(
            runtime.principal(workspace, id).unwrap().unwrap().name(),
            Some("Agent")
        );
        assert_eq!(admission_rows(&path).0, 1);
        runtime.shutdown().await.unwrap();
        drop(runtime);
        let reopened = open(&path).await;
        assert_eq!(
            reopened.principal(workspace, id).unwrap().unwrap().name(),
            Some("Agent")
        );
        reopened.shutdown().await.unwrap();
        std::fs::remove_dir_all(path).unwrap();
    }
}

#[tokio::test]
async fn uncertain_named_agent_commit_poisoned_until_roster_reconciliation() {
    use cloudless_core::{AgentAddFaultForTests as Fault, MembershipError, StorageError};
    let path = directory();
    let runtime = open(&path).await;
    let workspace = runtime
        .create_workspace_with_person_name("Team", "Owner")
        .unwrap()
        .id();
    assert_eq!(
        runtime.add_agent_with_fault_for_tests(workspace, "Agent", Fault::AfterCommit),
        Err(PersonNameError::Membership(MembershipError::Storage(
            StorageError::UncertainOutcome
        )))
    );
    assert_eq!(
        runtime.add_agent(workspace, "Agent"),
        Err(PersonNameError::Storage(StorageError::RuntimePoisoned))
    );
    assert_eq!(admission_rows(&path), (1, 1, 1, 1));
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let reopened = open(&path).await;
    let (membership, principals) = reopened.principal_roster(workspace).unwrap();
    assert_eq!(membership.members().len(), 2);
    assert_eq!(
        principals
            .iter()
            .filter(|p| p.kind() == PrincipalKind::Agent && p.name() == Some("Agent"))
            .count(),
        1
    );
    assert_eq!(admission_rows(&path).0, 1);
    reopened.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}

#[tokio::test]
async fn committed_agent_name_survives_deferred_sync_initialization() {
    let path = directory();
    let runtime = open(&path).await;
    let workspace = runtime
        .create_workspace_with_person_name("Team", "Owner")
        .unwrap()
        .id();
    let id = runtime
        .add_agent_with_fault_for_tests(
            workspace,
            "Agent",
            cloudless_core::AgentAddFaultForTests::PostCommitInitialization,
        )
        .unwrap();
    assert_eq!(
        runtime.principal(workspace, id).unwrap().unwrap().name(),
        Some("Agent")
    );
    assert_eq!(admission_rows(&path).0, 1);
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let reopened = open(&path).await;
    assert_eq!(
        reopened.principal(workspace, id).unwrap().unwrap().name(),
        Some("Agent")
    );
    reopened.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}

#[tokio::test]
async fn principal_roster_reads_one_transition_not_two_separate_epochs() {
    let path = directory();
    let runtime = open(&path).await;
    let workspace = runtime
        .create_workspace_with_person_name("Team", "Owner")
        .unwrap()
        .id();
    let old = runtime.membership_snapshot(workspace).unwrap();
    let id = runtime.add_agent(workspace, "Agent").unwrap();
    let (_, new_rows) = runtime.principals_snapshot(workspace).unwrap();
    assert!(
        old.members()
            .iter()
            .all(|m| new_rows.iter().any(|p| p.keys().contains(&m.identity())))
    );
    let (snapshot, rows) = runtime.principal_roster(workspace).unwrap();
    assert_eq!(snapshot.members().len(), 2);
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().any(|p| p.id() == id));
    runtime.remove_agent(workspace, id).unwrap();
    let (snapshot, rows) = runtime.principal_roster(workspace).unwrap();
    assert_eq!(snapshot.members().len(), 1);
    assert_eq!(rows.len(), 1);
    runtime.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}

/// Verifies: TEAM.SYS.MEM-R07, TEAM.SYS.MEM-R10, TEAM.SYS.ID-R06, TEAM.SYS.SHELL-R04
#[tokio::test]
async fn device_roster_reads_replicated_labels_for_current_installations() {
    use std::time::Duration;

    let manager_path = directory();
    let issuer_path = directory();
    let joiner_path = directory();
    let manager = open(&manager_path).await;
    let issuer = open(&issuer_path).await;
    let joiner = open(&joiner_path).await;
    manager.remember_loopback_peer_for_tests(&issuer);
    issuer.remember_loopback_peer_for_tests(&manager);
    let workspace = manager.create_workspace("Team").unwrap().id();
    let invite = manager
        .create_workspace_invitation(workspace)
        .await
        .unwrap();
    issuer
        .join_workspace_with_person_name(&invite, "Avery")
        .await
        .unwrap();
    let original = issuer.public_identity();
    let device = joiner.public_identity();
    let person_id = issuer
        .workspace_person(workspace, original)
        .unwrap()
        .unwrap()
        .id();
    let agent_id = issuer.add_agent(workspace, "Helper").unwrap();
    let offer = issuer
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    joiner.claim_device_pairing(&offer).await.unwrap();
    let claim = issuer.pending_device_pairings(workspace).unwrap()[0];
    assert_eq!(claim.device, device);
    issuer
        .approve_device_pairing(workspace, claim.id, "Travel laptop")
        .unwrap();
    assert_eq!(
        joiner
            .complete_device_pairing(&offer)
            .await
            .unwrap()
            .person_id,
        person_id
    );

    async fn wait_for_roster(
        runtime: &CoreRuntime,
        workspace: cloudless_core::WorkspaceId,
        device: cloudless_core::PublicIdentity,
        person_id: cloudless_core::PrincipalId,
        agent_id: cloudless_core::PrincipalId,
        attached: bool,
    ) -> cloudless_core::WorkspaceDeviceRoster {
        let mut changes = runtime.subscribe_principals(workspace).unwrap();
        tokio::time::timeout(Duration::from_secs(25), async {
            loop {
                let roster = runtime.device_roster(workspace).unwrap();
                if roster
                    .membership
                    .members()
                    .iter()
                    .any(|m| m.identity() == device)
                    == attached
                    && roster
                        .principals
                        .iter()
                        .any(|p| p.id() == person_id && p.name() == Some("Avery"))
                    && roster.principals.iter().any(|p| p.id() == agent_id)
                {
                    break roster;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .expect("current membership and the Person name converge")
    }
    let issuer_roster =
        wait_for_roster(&issuer, workspace, device, person_id, agent_id, true).await;
    let joiner_roster =
        wait_for_roster(&joiner, workspace, device, person_id, agent_id, true).await;
    let peer_roster = wait_for_roster(&manager, workspace, device, person_id, agent_id, true).await;
    manager.shutdown().await.unwrap();
    drop(manager);
    let manager = open(&manager_path).await;
    manager.remember_loopback_peer_for_tests(&issuer);
    issuer.remember_loopback_peer_for_tests(&manager);
    let reopened_roster = manager.device_roster(workspace).unwrap();

    let assert_roster = |roster: cloudless_core::WorkspaceDeviceRoster, attached| {
        let person = roster
            .principals
            .iter()
            .find(|p| p.id() == person_id)
            .unwrap();
        assert_eq!(person.name(), Some("Avery"));
        let agent = roster
            .principals
            .iter()
            .find(|p| p.id() == agent_id)
            .unwrap();
        assert_eq!(agent.kind(), PrincipalKind::Agent);
        let devices: Vec<_> = roster
            .devices
            .iter()
            .filter(|d| d.person_id == person_id)
            .collect();
        assert_eq!(devices.len(), person.keys().len());
        assert_eq!(devices.len(), if attached { 2 } else { 1 });
        for row in &roster.devices {
            assert!(
                roster
                    .membership
                    .members()
                    .iter()
                    .any(|m| m.identity() == row.identity)
            );
            assert!(
                roster
                    .principals
                    .iter()
                    .any(|p| p.kind() == PrincipalKind::Person
                        && p.id() == row.person_id
                        && p.keys().contains(&row.identity))
            );
        }
        assert!(
            !roster
                .devices
                .iter()
                .any(|d| agent.keys().contains(&d.identity))
        );
        assert_eq!(
            devices
                .iter()
                .find(|d| d.identity == original)
                .unwrap()
                .label,
            None
        );
        if attached {
            assert_eq!(
                devices
                    .iter()
                    .find(|d| d.identity == device)
                    .unwrap()
                    .label
                    .as_deref(),
                Some("Travel laptop")
            );
        } else {
            assert!(
                !roster
                    .devices
                    .iter()
                    .any(|d| d.identity == device || d.label.as_deref() == Some("Travel laptop"))
            );
            assert!(!person.keys().contains(&device));
        }
    };
    for roster in [issuer_roster, joiner_roster, peer_roster, reopened_roster] {
        assert_roster(roster, true);
    }
    issuer.remove_device(workspace, device).unwrap();
    assert_roster(issuer.device_roster(workspace).unwrap(), false);
    assert_roster(
        wait_for_roster(&manager, workspace, device, person_id, agent_id, false).await,
        false,
    );
    joiner.shutdown().await.unwrap();
    issuer.shutdown().await.unwrap();
    manager.shutdown().await.unwrap();
}

fn binding_rows(path: &std::path::Path) -> Vec<(String, Vec<u8>)> {
    let db = rusqlite::Connection::open(path.join("core.sqlite3")).unwrap();
    let mut statement = db
        .prepare(
            "SELECT package_identity, agent_principal_id FROM agent_package_bindings ORDER BY package_identity",
        )
        .unwrap();
    statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

#[tokio::test]
// Verifies: TEAM.SYS.ID-R10, TEAM.SYS.PKG-R10
async fn bound_agent_signs_for_any_local_package_until_unbound_or_removed() {
    let path = directory();
    let runtime = open(&path).await;
    let workspace = runtime
        .create_workspace_with_person_name("Team", "Steward")
        .unwrap()
        .id();
    let person = runtime
        .workspace_person(workspace, runtime.public_identity())
        .unwrap()
        .unwrap()
        .id();
    let first = runtime.add_agent(workspace, "First").unwrap();
    let second = runtime.add_agent(workspace, "Second").unwrap();
    let second_key = runtime
        .principal(workspace, second)
        .unwrap()
        .unwrap()
        .keys()[0];
    let sign = |package: &str, principal| {
        runtime
            .append_record_as_principal(
                workspace,
                package,
                "message.post",
                b"hello",
                Some(principal),
            )
            .map(|record| record.author())
    };

    assert_eq!(runtime.bound_agent(workspace, "pkg.one").unwrap(), None);
    assert_eq!(
        runtime.bound_agent(workspace, "not-ascii-\u{1F980}"),
        Err(PersonNameError::InvalidPackageIdentity)
    );
    assert_eq!(
        runtime.unbind_agent_package(workspace, "internal:cloudless.principals"),
        Err(PersonNameError::InvalidPackageIdentity)
    );
    assert_eq!(
        sign("pkg.one", first),
        Err(SynchronizationError::PrincipalNotBound)
    );

    // A Package maps to one Agent; a later bind replaces the earlier one.
    runtime
        .bind_agent_package(workspace, first, "pkg.one")
        .unwrap();
    runtime
        .bind_agent_package(workspace, second, "pkg.one")
        .unwrap();
    assert_eq!(
        runtime.bound_agent(workspace, "pkg.one").unwrap(),
        Some(second)
    );
    assert_eq!(
        sign("pkg.one", first),
        Err(SynchronizationError::PrincipalNotBound)
    );

    // Two Packages share one Agent; the signing rule ignores the caller.
    runtime
        .bind_agent_package(workspace, second, "pkg.two")
        .unwrap();
    assert_eq!(
        runtime.bound_agent(workspace, "pkg.two").unwrap(),
        Some(second)
    );
    assert_eq!(sign("pkg.one", second), Ok(second_key));
    assert_eq!(sign("pkg.two", second), Ok(second_key));
    assert_eq!(sign("pkg.three", second), Ok(second_key));
    assert_eq!(
        sign("pkg.one", person),
        Err(SynchronizationError::PrincipalNotBound)
    );
    assert_eq!(
        binding_rows(&path),
        vec![
            ("pkg.one".to_string(), second.as_bytes().to_vec()),
            ("pkg.two".to_string(), second.as_bytes().to_vec()),
        ]
    );

    // Unbinding one Package leaves the other binding, and the authority, in place.
    runtime.unbind_agent_package(workspace, "pkg.two").unwrap();
    runtime.unbind_agent_package(workspace, "pkg.two").unwrap();
    assert_eq!(runtime.bound_agent(workspace, "pkg.two").unwrap(), None);
    assert_eq!(sign("pkg.two", second), Ok(second_key));
    runtime.unbind_agent_package(workspace, "pkg.one").unwrap();
    assert_eq!(
        sign("pkg.one", second),
        Err(SynchronizationError::PrincipalNotBound)
    );
    assert!(binding_rows(&path).is_empty());

    // Own removal clears this Installation's rows for the Agent.
    runtime
        .bind_agent_package(workspace, second, "pkg.one")
        .unwrap();
    runtime
        .bind_agent_package(workspace, first, "pkg.two")
        .unwrap();
    runtime.remove_agent(workspace, second).unwrap();
    assert_eq!(runtime.bound_agent(workspace, "pkg.one").unwrap(), None);
    assert_eq!(
        runtime.bound_agent(workspace, "pkg.two").unwrap(),
        Some(first)
    );
    assert_eq!(
        binding_rows(&path),
        vec![("pkg.two".to_string(), first.as_bytes().to_vec())]
    );
    assert_eq!(
        sign("pkg.one", second),
        Err(SynchronizationError::PrincipalNotBound)
    );
    assert_eq!(
        runtime.bind_agent_package(workspace, second, "pkg.one"),
        Err(PersonNameError::AgentNotFound)
    );
    runtime.shutdown().await.unwrap();
    drop(runtime);

    // Bindings are durable local configuration.
    let reopened = open(&path).await;
    assert_eq!(
        reopened.bound_agent(workspace, "pkg.two").unwrap(),
        Some(first)
    );
    assert_eq!(reopened.bound_agent(workspace, "pkg.one").unwrap(), None);
    reopened.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}

#[tokio::test]
async fn historical_authors_survive_agent_removal_without_current_signing_authority() {
    use cloudless_core::AuthorResolution;
    let path = directory();
    let runtime = open(&path).await;
    let workspace = runtime.create_workspace("History").unwrap().id();
    let person = runtime
        .workspace_principal(workspace, runtime.public_identity())
        .unwrap()
        .unwrap();
    let agent = runtime.add_agent(workspace, "Writer").unwrap();
    let key = runtime.principal(workspace, agent).unwrap().unwrap().keys()[0];
    runtime
        .bind_agent_package(workspace, agent, "neutral.history")
        .unwrap();
    runtime.remove_agent(workspace, agent).unwrap();
    let unknown = cloudless_core::test_authoring::identity_of(&[219; 32]);
    assert_eq!(
        runtime
            .resolve_authors(workspace, &[runtime.public_identity(), key, unknown])
            .unwrap(),
        vec![
            AuthorResolution::Resolved {
                principal_id: person.id(),
                kind: PrincipalKind::Person
            },
            AuthorResolution::Resolved {
                principal_id: agent,
                kind: PrincipalKind::Agent
            },
            AuthorResolution::Unknown,
        ]
    );
    assert!(
        runtime
            .workspace_principal(workspace, key)
            .unwrap()
            .is_none()
    );
    assert!(
        runtime
            .append_record_as_principal(workspace, "neutral.history", "test", b"no", Some(agent))
            .is_err()
    );
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let runtime = open(&path).await;
    assert_eq!(
        runtime.resolve_authors(workspace, &[key]).unwrap(),
        vec![AuthorResolution::Resolved {
            principal_id: agent,
            kind: PrincipalKind::Agent
        }]
    );
    assert!(runtime.resolve_authors(workspace, &vec![key; 257]).is_err());
    runtime.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}

#[tokio::test]
async fn historical_authors_wait_for_accepted_anchors_and_fail_closed_on_conflicting_keys() {
    use cloudless_core::test_authoring::{
        TestAction, identity_of, operation_id, sign_admission, sign_operation,
    };
    use cloudless_core::{AuthorResolution, MembershipApplyOutcomeForTests as Applied};
    let path = directory();
    let core = open(&path).await;
    let workspace = core.create_workspace("Anchors").unwrap().id();
    let creator = core.installation_secret_for_tests();
    let genesis = core.genesis_id_for_tests(workspace);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let agent = [73; 32];
    let mut agents = Vec::new();
    let mut people = Vec::new();
    let mut claims = Vec::new();
    for (index, secret) in [[71; 32], [72; 32]].iter().enumerate() {
        let now = now + index as i64 * 3 + 1;
        let key = identity_of(secret);
        assert_eq!(
            core.resolve_authors(workspace, &[key]).unwrap(),
            vec![AuthorResolution::Unknown]
        );
        let (create, admit) = sign_admission(
            &creator,
            secret,
            workspace,
            genesis,
            now,
            now + 100_000,
            [index as u8 + 1; 32],
            now,
            &core.membership_heads_for_tests(workspace),
        );
        assert_eq!(
            core.apply_membership_operation_for_tests(&create).unwrap(),
            Applied::Quarantined
        );
        assert_eq!(
            core.resolve_authors(workspace, &[key]).unwrap(),
            vec![AuthorResolution::Unknown]
        );
        assert!(matches!(
            core.apply_membership_operation_for_tests(&admit).unwrap(),
            Applied::Accepted(_)
        ));
        let person = core.workspace_principal(workspace, key).unwrap().unwrap();
        people.push((key, person.id()));
        let add = sign_operation(
            secret,
            workspace,
            now + 1,
            TestAction::AddAgentKey {
                group: operation_id(&create),
                agent_secret: agent,
            },
            &[operation_id(&admit)],
        );
        claims.push(add);
    }
    for claim in claims {
        assert!(matches!(
            core.apply_membership_operation_for_tests(&claim).unwrap(),
            Applied::Accepted(_)
        ));
        agents.push(
            core.resolve_authors(workspace, &[identity_of(&agent)])
                .unwrap()[0],
        );
    }
    assert!(matches!(
        agents[0],
        AuthorResolution::Resolved {
            kind: PrincipalKind::Agent,
            ..
        }
    ));
    assert_eq!(agents[1], AuthorResolution::Ambiguous);
    assert!(
        core.workspace_principal(workspace, identity_of(&agent))
            .unwrap()
            .is_none()
    );
    core.revoke_member(workspace, people[0].0).unwrap();
    assert!(
        core.workspace_principal(workspace, people[0].0)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        core.resolve_authors(workspace, &[people[0].0]).unwrap(),
        vec![AuthorResolution::Resolved {
            principal_id: people[0].1,
            kind: PrincipalKind::Person
        }]
    );
    assert_eq!(
        core.resolve_authors(workspace, &[identity_of(&agent)])
            .unwrap(),
        vec![AuthorResolution::Ambiguous]
    );
    core.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}
