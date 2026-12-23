#[path = "../test-support/test_directory.rs"]
mod test_directory;
use cloudless_core::{
    CoreRuntime, CoreRuntimeConfig, OnboardingError, PersonNameError, WorkspaceId,
};
use test_directory::TestDirectory;

fn directory() -> TestDirectory {
    TestDirectory::new("principal-names")
}
fn durable_name(path: &std::path::Path, workspace: WorkspaceId) -> String {
    rusqlite::Connection::open(path.join("core.sqlite3"))
        .unwrap()
        .query_row(
            "SELECT name FROM principal_names n WHERE hex(n.workspace_id) = ?1
             AND (EXISTS (SELECT 1 FROM pending_principal_name_edits p WHERE p.workspace_id=n.workspace_id AND p.principal_id=n.principal_id)
               OR EXISTS (SELECT 1 FROM principal_name_winners w WHERE w.workspace_id=n.workspace_id AND w.principal_id=n.principal_id))",
            [workspace.to_string().to_uppercase()],
            |row| row.get(0),
        )
        .unwrap()
}

async fn open(path: &std::path::Path) -> CoreRuntime {
    CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(path))
        .await
        .unwrap()
}

#[tokio::test]
async fn person_anchor_and_name_are_workspace_scoped_and_durable() {
    let path = directory();
    let runtime = open(&path).await;
    let a = runtime
        .create_workspace_with_person_name("First", "Alex 🧑‍💻")
        .unwrap();
    let b = runtime
        .create_workspace_with_person_name("Second", "Alex 🧑‍💻")
        .unwrap();
    let identity = runtime.public_identity();
    let a_person = runtime.workspace_person(a.id(), identity).unwrap().unwrap();
    let b_person = runtime.workspace_person(b.id(), identity).unwrap().unwrap();
    assert_ne!(a_person.id(), b_person.id());
    assert_eq!(a_person.name(), Some("Alex 🧑‍💻"));
    assert_eq!(durable_name(&path, a.id()), "Alex 🧑‍💻");
    let before = runtime.membership_snapshot(a.id()).unwrap();
    runtime.set_own_person_name(a.id(), "Another").unwrap();
    assert_eq!(durable_name(&path, a.id()), "Another");
    assert_eq!(runtime.membership_snapshot(a.id()).unwrap(), before);
    assert_eq!(
        runtime
            .workspace_person(b.id(), identity)
            .unwrap()
            .unwrap()
            .name(),
        Some("Alex 🧑‍💻")
    );
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let reopened = open(&path).await;
    assert_eq!(
        reopened
            .workspace_person(a.id(), identity)
            .unwrap()
            .unwrap()
            .id(),
        a_person.id()
    );
    assert_eq!(
        reopened
            .workspace_person(a.id(), identity)
            .unwrap()
            .unwrap()
            .name(),
        Some("Another")
    );
    reopened.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}

#[tokio::test]
async fn unicode_validation_legacy_fallback_and_ownership() {
    let path = directory();
    let runtime = open(&path).await;
    let workspace = runtime.create_workspace("Legacy").unwrap();
    let identity = runtime.public_identity();
    let old = runtime
        .workspace_person(workspace.id(), identity)
        .unwrap()
        .unwrap();
    assert_eq!(old.name(), None);
    assert!(!old.fingerprint().is_empty());
    for name in [
        "",
        " \t",
        "x\n",
        "x\u{0000}",
        "x\u{200b}y",
        &"👩‍🚀".repeat(65),
        &"界".repeat(86),
    ] {
        assert_eq!(
            runtime.set_own_person_name(workspace.id(), name),
            Err(PersonNameError::InvalidName)
        );
    }
    runtime
        .set_own_person_name(workspace.id(), &"👩‍🚀".repeat(64))
        .unwrap_err(); // exceeds byte limit
    runtime
        .set_own_person_name(workspace.id(), &"😀".repeat(64))
        .unwrap(); // exactly 64 graphemes and 256 bytes
    runtime
        .set_own_person_name(workspace.id(), "a\u{0301}")
        .unwrap();
    runtime
        .set_own_person_name(workspace.id(), &"a".repeat(64))
        .unwrap();
    assert_eq!(
        runtime.set_own_person_name_for(workspace.id(), identity, "allowed"),
        Ok(())
    );
    let stranger_directory = directory();
    let stranger = open(&stranger_directory).await;
    assert_eq!(
        runtime.set_own_person_name_for(workspace.id(), stranger.public_identity(), "forged"),
        Err(PersonNameError::NotOwnPerson)
    );
    stranger.shutdown().await.unwrap();
    runtime.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}

async fn invite(
    runtime: &CoreRuntime,
    workspace: WorkspaceId,
) -> cloudless_core::WorkspaceInvitation {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        match runtime.create_workspace_invitation(workspace).await {
            Ok(invitation) => return invitation,
            Err(OnboardingError::Readiness) if std::time::Instant::now() < deadline => {
                // poll-interval: bounded retry until invitation transport is ready.
                tokio::time::sleep(std::time::Duration::from_millis(100)).await
            }
            Err(error) => panic!("invitation: {error}"),
        }
    }
}

#[tokio::test]
async fn named_join_retry_preserves_one_person_and_allows_later_rename() {
    let creator_path = directory();
    let joiner_path = directory();
    let creator = open(&creator_path).await;
    let joiner = open(&joiner_path).await;
    let workspace = creator
        .create_workspace_with_person_name("Team", "Shared")
        .unwrap();
    let invitation = invite(&creator, workspace.id()).await;
    let before = creator.membership_snapshot(workspace.id()).unwrap();
    let (joined, first) = joiner
        .join_workspace_with_person_name(&invitation, "Shared")
        .await
        .unwrap();
    assert_eq!(joined.id(), workspace.id());
    assert_eq!(first.members().len(), 2);
    assert_eq!(
        creator
            .membership_snapshot(workspace.id())
            .unwrap()
            .members()
            .len(),
        before.members().len() + 1
    );
    let person = joiner
        .workspace_person(workspace.id(), joiner.public_identity())
        .unwrap()
        .unwrap();
    assert_eq!(person.name(), Some("Shared")); // duplicates allowed
    assert_eq!(durable_name(&joiner_path, workspace.id()), "Shared");
    let issuer_person = creator
        .workspace_person(workspace.id(), joiner.public_identity())
        .unwrap()
        .unwrap();
    assert_eq!(issuer_person.id(), person.id());
    assert!(matches!(issuer_person.name(), None | Some("Shared"))); // Delivery may still be pending.
    let (_, retry) = joiner
        .join_workspace_with_person_name(&invitation, "Renamed")
        .await
        .unwrap();
    assert_eq!(retry, first);
    assert_eq!(durable_name(&joiner_path, workspace.id()), "Renamed");
    assert_eq!(
        joiner
            .workspace_person(workspace.id(), joiner.public_identity())
            .unwrap()
            .unwrap()
            .id(),
        person.id()
    );
    assert_eq!(
        joiner
            .workspace_person(workspace.id(), joiner.public_identity())
            .unwrap()
            .unwrap()
            .name(),
        Some("Renamed")
    );
    joiner.shutdown().await.unwrap();
    drop(joiner);
    let reopened = open(&joiner_path).await;
    assert_eq!(
        reopened
            .workspace_person(workspace.id(), reopened.public_identity())
            .unwrap()
            .unwrap()
            .name(),
        Some("Renamed")
    );
    reopened.shutdown().await.unwrap();
    creator.shutdown().await.unwrap();
    std::fs::remove_dir_all(joiner_path).unwrap();
    std::fs::remove_dir_all(creator_path).unwrap();
}

/// Verifies: TEAM.SYS.ID-R06, TEAM.SYS.ID-R09
#[tokio::test]
async fn paired_device_can_rename_the_shared_person() {
    let original_path = directory();
    let paired_path = directory();
    let original = open(&original_path).await;
    let paired = open(&paired_path).await;
    let workspace = original
        .create_workspace_with_person_name("Team", "Original name")
        .unwrap()
        .id();
    let person = original
        .workspace_person(workspace, original.public_identity())
        .unwrap()
        .unwrap()
        .id();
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

    paired
        .set_own_person_name(workspace, "Shared name")
        .unwrap();
    let (_, rows) = paired.principals_snapshot(workspace).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id(), person);
    assert_eq!(rows[0].name(), Some("Shared name"));
    assert_eq!(rows[0].keys().len(), 2);
    assert!(rows[0].keys().contains(&original.public_identity()));
    assert!(rows[0].keys().contains(&paired.public_identity()));
    assert_eq!(
        paired
            .workspace_person(workspace, paired.public_identity())
            .unwrap(),
        Some(rows[0].clone())
    );
    paired.shutdown().await.unwrap();
    original.shutdown().await.unwrap();
}

/// Verifies: TEAM.SYS.ID-R06, TEAM.SYS.ID-R09
#[tokio::test]
async fn a_late_member_resolves_the_removed_original_devices_name_and_author() {
    use cloudless_core::{AuthorResolution, PrincipalId, PrincipalKind};

    async fn sees_name(
        runtime: &CoreRuntime,
        workspace: WorkspaceId,
        person: PrincipalId,
        expected: &str,
    ) {
        let mut changes = runtime.subscribe_principals(workspace).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            while runtime
                .principal(workspace, person)
                .unwrap()
                .and_then(|row| row.name().map(str::to_owned))
                .as_deref()
                != Some(expected)
            {
                changes.changed().await.unwrap();
            }
        })
        .await
        .expect("observer resolves the shared Person name");
    }

    let manager_path = directory();
    let original_path = directory();
    let paired_path = directory();
    let late_path = directory();
    let manager = open(&manager_path).await;
    let original = open(&original_path).await;
    let paired = open(&paired_path).await;
    let late = open(&late_path).await;
    let workspace = manager.create_workspace("Team").unwrap().id();
    let original_key = original.public_identity();
    original
        .join_workspace(&invite(&manager, workspace).await)
        .await
        .unwrap();
    let person = original
        .workspace_person(workspace, original_key)
        .unwrap()
        .unwrap()
        .id();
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
    for (node, peer) in [
        (&manager, &original),
        (&original, &manager),
        (&manager, &paired),
        (&paired, &manager),
        (&original, &paired),
        (&paired, &original),
    ] {
        node.remember_loopback_peer_for_tests(peer);
    }
    original
        .set_own_person_name(workspace, "Original edit")
        .unwrap();
    sees_name(&paired, workspace, person, "Original edit").await;
    paired.remove_device(workspace, original_key).unwrap();
    original.shutdown().await.unwrap();

    let mut changes = manager.subscribe_principals(workspace).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        while manager
            .workspace_principal(workspace, original_key)
            .unwrap()
            .is_some()
            || manager
                .workspace_principal(workspace, paired.public_identity())
                .unwrap()
                .is_none()
        {
            changes.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    late.join_workspace(&invite(&manager, workspace).await)
        .await
        .unwrap();
    late.remember_loopback_peer_for_tests(&manager);
    late.remember_loopback_peer_for_tests(&paired);
    manager.remember_loopback_peer_for_tests(&late);
    paired.remember_loopback_peer_for_tests(&late);
    assert!(
        late.workspace_principal(workspace, original_key)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        late.resolve_authors(workspace, &[original_key, paired.public_identity()])
            .unwrap(),
        vec![
            AuthorResolution::Resolved {
                principal_id: person,
                kind: PrincipalKind::Person
            };
            2
        ]
    );
    sees_name(&late, workspace, person, "Original edit").await;
    late.shutdown().await.unwrap();
    drop(late);
    let reopened = open(&late_path).await;
    assert_eq!(
        reopened
            .principal(workspace, person)
            .unwrap()
            .unwrap()
            .name(),
        Some("Original edit")
    );
    reopened.shutdown().await.unwrap();
    paired.shutdown().await.unwrap();
    manager.shutdown().await.unwrap();
}

#[tokio::test]
async fn forged_person_anchor_is_rejected_without_changing_membership() {
    let path = directory();
    let runtime = open(&path).await;
    let workspace = runtime
        .create_workspace_with_person_name("Guarded", "Right")
        .unwrap();
    let identity = runtime.public_identity();
    let person = runtime
        .workspace_person(workspace.id(), identity)
        .unwrap()
        .unwrap();
    let before = runtime.membership_snapshot(workspace.id()).unwrap();
    let connection = rusqlite::Connection::open(path.join("core.sqlite3")).unwrap();
    // The public IDs are text; use hex decoding in SQLite to target the row.
    connection
        .execute(
            "UPDATE principal_names SET anchor_operation_id = ?1 WHERE hex(principal_id) = ?2",
            rusqlite::params![
                [99_u8; 32].as_slice(),
                person.id().to_string().to_uppercase()
            ],
        )
        .unwrap();
    assert!(runtime.workspace_person(workspace.id(), identity).is_err());
    assert_eq!(runtime.membership_snapshot(workspace.id()).unwrap(), before);
    runtime.shutdown().await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
}
