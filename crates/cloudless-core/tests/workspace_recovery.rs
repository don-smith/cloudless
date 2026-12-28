use std::fs;
use std::path::Path;
#[path = "../test-support/test_directory.rs"]
mod test_directory;
use test_directory::TestDirectory;
#[path = "../test-support/schema_26.rs"]
mod schema_26;

use cloudless_core::{CoreRuntime, CoreRuntimeConfig, MembershipRole, WorkspaceError};
use rusqlite::{Connection, OptionalExtension, params};

fn private_data_directory(test_name: &str) -> TestDirectory {
    TestDirectory::new(test_name)
}

fn database(directory: &Path) -> Connection {
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection
}

#[tokio::test]
async fn create_workspace_persists_one_immutable_manager_genesis() {
    let directory = private_data_directory("workspace-create");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let creator = runtime.public_identity();

    let created = runtime.create_workspace("Field Notes").unwrap();
    assert_eq!(created.name(), "Field Notes");
    assert_eq!(created.created_by(), creator);
    assert!(created.created_at_unix_ms() > 0);
    assert_eq!(runtime.list_workspaces().unwrap(), vec![created.clone()]);
    runtime.shutdown().await.unwrap();
    drop(runtime);

    let reopened = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    assert_eq!(reopened.list_workspaces().unwrap(), vec![created.clone()]);

    let connection = database(&directory);
    let durable: (i64, i64, i64, i64, String) = connection
        .query_row(
            "SELECT
                (SELECT COUNT(*) FROM workspaces),
                (SELECT COUNT(*) FROM membership_operations),
                (SELECT epoch FROM workspace_membership_state WHERE workspace_id = ?1),
                (SELECT COUNT(*) FROM membership_snapshot_members
                 WHERE workspace_id = ?1 AND member_identity = ?2),
                (SELECT status FROM workspace_creation_requests WHERE workspace_id = ?1)",
            params![created.id().to_string_bytes(), creator.to_string_bytes()],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    // One workspace; genesis plus the creator's group create and attachment;
    // epoch 2; one snapshot row for the creator.
    assert_eq!(durable, (1, 3, 2, 1, "Complete".to_owned()));
    let role: i64 = connection
        .query_row(
            "SELECT role FROM membership_snapshot_members WHERE workspace_id = ?1",
            [created.id().to_string_bytes()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(role, MembershipRole::Manager as i64);

    drop(connection);
    reopened.shutdown().await.unwrap();
    drop(reopened);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn pending_creation_rolls_forward_without_changing_genesis_bytes() {
    let directory = private_data_directory("workspace-pending-recovery");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let workspace = runtime.create_workspace("Recovered").unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);

    let connection = database(&directory);
    let original: Vec<u8> = connection
        .query_row(
            "SELECT genesis_envelope FROM workspace_creation_requests WHERE workspace_id = ?1",
            [workspace.id().to_string_bytes()],
            |row| row.get(0),
        )
        .unwrap();
    connection
        .execute_batch("DROP TRIGGER workspaces_no_delete;")
        .unwrap();
    connection
        .execute(
            "DELETE FROM membership_snapshot_members WHERE workspace_id = ?1",
            [workspace.id().to_string_bytes()],
        )
        .unwrap();
    connection
        .execute(
            "DELETE FROM workspace_membership_state WHERE workspace_id = ?1",
            [workspace.id().to_string_bytes()],
        )
        .unwrap();
    connection
        .execute_batch(
            "DROP TRIGGER membership_operations_no_delete;
             DROP TRIGGER membership_dependencies_no_delete;
             DROP TRIGGER membership_transitions_no_delete;",
        )
        .unwrap();
    // The creator's group create and attachment depend on genesis and each
    // other, so the dependency and transition rows go before the operations.
    connection
        .execute(
            "DELETE FROM membership_transitions WHERE workspace_id = ?1",
            [workspace.id().to_string_bytes()],
        )
        .unwrap();
    connection
        .execute(
            "DELETE FROM membership_dependencies WHERE operation_id IN
                 (SELECT operation_id FROM membership_operations WHERE workspace_id = ?1)",
            [workspace.id().to_string_bytes()],
        )
        .unwrap();
    connection
        .execute(
            "DELETE FROM membership_operations WHERE workspace_id = ?1",
            [workspace.id().to_string_bytes()],
        )
        .unwrap();
    connection
        .execute(
            "DELETE FROM membership_sync_wakes WHERE workspace_id = ?1",
            [workspace.id().to_string_bytes()],
        )
        .unwrap();
    // Simulate the pre-recovery creation boundary while retaining the private
    // scope that automatic name synchronization now initializes after creation.
    connection
        .execute_batch("PRAGMA foreign_keys = OFF;")
        .unwrap();
    connection
        .execute(
            "DELETE FROM workspaces WHERE workspace_id = ?1",
            [workspace.id().to_string_bytes()],
        )
        .unwrap();
    connection
        .execute_batch("PRAGMA foreign_keys = ON;")
        .unwrap();
    connection
        .execute(
            "UPDATE workspace_creation_requests SET status = 'Pending' WHERE workspace_id = ?1",
            [workspace.id().to_string_bytes()],
        )
        .unwrap();
    drop(connection);

    let recovered = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    assert_eq!(
        recovered.list_workspaces().unwrap(),
        vec![workspace.clone()]
    );
    let connection = database(&directory);
    let recovered_bytes: Vec<u8> = connection
        .query_row(
            "SELECT canonical_envelope FROM membership_operations WHERE workspace_id = ?1 AND action = 0",
            [workspace.id().to_string_bytes()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(recovered_bytes, original);
    let counts: (i64, i64, i64) = connection
        .query_row(
            "SELECT
                (SELECT COUNT(*) FROM workspaces WHERE workspace_id = ?1),
                (SELECT COUNT(*) FROM membership_operations WHERE workspace_id = ?1),
                (SELECT COUNT(*) FROM workspace_creation_requests
                 WHERE workspace_id = ?1 AND status = 'Complete')",
            [workspace.id().to_string_bytes()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(counts, (1, 3, 1));

    drop(connection);
    recovered.shutdown().await.unwrap();
    drop(recovered);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn workspace_names_are_validated_before_any_request_is_written() {
    let directory = private_data_directory("workspace-name");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();

    for invalid in [
        "",
        " leading",
        "trailing ",
        "line\nbreak",
        "name/with/slash",
        &"x".repeat(65),
    ] {
        assert_eq!(
            runtime.create_workspace(invalid).unwrap_err(),
            WorkspaceError::InvalidName
        );
    }
    assert!(runtime.list_workspaces().unwrap().is_empty());
    let connection = database(&directory);
    let pending: Option<i64> = connection
        .query_row("SELECT 1 FROM workspace_creation_requests", [], |row| {
            row.get(0)
        })
        .optional()
        .unwrap();
    assert_eq!(pending, None);

    drop(connection);
    runtime.shutdown().await.unwrap();
    drop(runtime);
    fs::remove_dir_all(directory).unwrap();
}

trait SqlBytes {
    fn to_string_bytes(self) -> Vec<u8>;
}

impl SqlBytes for cloudless_core::WorkspaceId {
    fn to_string_bytes(self) -> Vec<u8> {
        hex_bytes(&self.to_string())
    }
}

impl SqlBytes for cloudless_core::PublicIdentity {
    fn to_string_bytes(self) -> Vec<u8> {
        hex_bytes(&self.to_string())
    }
}

fn hex_bytes(value: &str) -> Vec<u8> {
    (0..value.len())
        .step_by(2)
        .map(|offset| u8::from_str_radix(&value[offset..offset + 2], 16).unwrap())
        .collect()
}

/// Verifies: TEAM.SYS.MEM-R09. The creator's own key group create and its
/// attachment are committed beside genesis, recovered byte-identically when
/// creation is interrupted, and counted by the bootstrap bound.
#[tokio::test]
async fn creation_commits_the_creator_group_beside_genesis_and_counts_it_in_the_bootstrap() {
    use cloudless_core::{MembershipEpoch, MembershipRole};

    let directory = private_data_directory("creator-group");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let creator = runtime.public_identity();
    let workspace = runtime.create_workspace("Creator group").unwrap().id();

    let snapshot = runtime.membership_snapshot(workspace).unwrap();
    assert_eq!(snapshot.epoch(), MembershipEpoch::new(2));
    assert_eq!(snapshot.members().len(), 1);
    assert_eq!(snapshot.members()[0].role(), MembershipRole::Manager);
    let group = runtime
        .person_group_for_tests(workspace, creator)
        .expect("the creator holds an attached key group");
    let operations = runtime.export_membership_operations_for_tests(workspace);
    assert_eq!(operations.len(), 3, "genesis, group create, attachment");
    assert_eq!(
        cloudless_core::test_authoring::operation_id(&operations[1]),
        group
    );
    runtime.shutdown().await.unwrap();
    drop(runtime);

    let connection = database(&directory);
    let (operation_rows, transition_rows, actions): (i64, i64, String) = connection
        .query_row(
            "SELECT
                (SELECT COUNT(*) FROM membership_operations WHERE workspace_id = ?1),
                (SELECT COUNT(*) FROM membership_transitions WHERE workspace_id = ?1),
                (SELECT group_concat(action, ',') FROM
                    (SELECT action FROM membership_operations WHERE workspace_id = ?1
                     ORDER BY action))",
            [workspace.to_string_bytes()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!((operation_rows, transition_rows), (3, 2));
    assert_eq!(actions, "0,3,4", "create, create person, attach person");
    drop(connection);

    // The same material survives reopen unchanged.
    let reopened = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    assert_eq!(
        reopened.export_membership_operations_for_tests(workspace),
        operations
    );
    assert_eq!(reopened.membership_snapshot(workspace).unwrap(), snapshot);
    reopened.shutdown().await.unwrap();
    drop(reopened);
    fs::remove_dir_all(directory).unwrap();
}

/// Verifies: TEAM.SYS.MEM-R09, TEAM.SYS.MEM-R10, TEAM.SYS.TRANS-R06
#[tokio::test]
async fn a_pre_cutover_workspace_reopens_with_the_same_membership_identity_and_data() {
    let directory = private_data_directory("pre-pairing-workspace");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let workspace = runtime
        .create_workspace_with_person_name("Existing Workspace", "Ari")
        .unwrap();
    let identity = runtime.public_identity();
    let person = runtime
        .workspace_person(workspace.id(), identity)
        .unwrap()
        .unwrap();
    let snapshot = runtime.membership_snapshot(workspace.id()).unwrap();
    let record = runtime
        .append_record(workspace.id(), "cloudless.test", "test", b"retained")
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);

    // Undo the record-scope migration, then the pairing additions to get v23.
    // Ordinary creation's accepted envelopes and data existed before the cutover.
    let connection = database(&directory);
    schema_26::rewind_record_scopes_to_v26(&connection);
    connection
        .execute_batch(
            "DROP TABLE principal_name_membership;
        DROP TABLE device_pairing_imports;
        DROP TABLE device_pairing_offers;
        PRAGMA user_version=23;",
        )
        .unwrap();
    drop(connection);

    let reopened = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    assert_eq!(reopened.public_identity(), identity);
    assert_eq!(reopened.list_workspaces().unwrap(), vec![workspace.clone()]);
    assert_eq!(
        reopened.membership_snapshot(workspace.id()).unwrap(),
        snapshot
    );
    assert_eq!(
        reopened.workspace_person(workspace.id(), identity).unwrap(),
        Some(person)
    );
    let opened = reopened
        .open_records(
            workspace.id(),
            "cloudless.test",
            &[record.sealed_record().to_vec()],
        )
        .unwrap();
    assert_eq!(opened[0].canonical(), b"retained");
    reopened.shutdown().await.unwrap();
}
