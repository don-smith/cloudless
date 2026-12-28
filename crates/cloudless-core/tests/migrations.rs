use std::fs;
#[path = "../test-support/test_directory.rs"]
mod test_directory;
use test_directory::TestDirectory;
#[path = "../test-support/schema_26.rs"]
mod schema_26;
use schema_26::rewind_record_scopes_to_v26;

use cloudless_core::{CoreRuntime, CoreRuntimeConfig};
use rusqlite::{Connection, OptionalExtension, params};

fn private_data_directory(test_name: &str) -> TestDirectory {
    TestDirectory::new(test_name)
}

fn undo_device_pairing(connection: &Connection) {
    rewind_record_scopes_to_v26(connection);
    connection
        .execute_batch("DROP TABLE principal_name_membership; DROP TABLE device_pairing_imports; DROP TABLE device_pairing_offers;")
        .unwrap();
}

/// Tests replaying historical migrations must remove the later ALTER as well
/// as its tables; merely lowering user_version is not a historical database.
fn undo_blob_transfer(connection: &Connection) {
    connection
        .execute_batch(
            "DROP INDEX blob_foreground_owners;
             DROP INDEX blob_owners_by_blob;
             DROP TRIGGER blob_download_cleanup;
             DROP TABLE blob_attempts;
             DROP TABLE blob_downloads;
             DROP TABLE blob_partial_cleanup;
             DROP TABLE blob_peer_progress;
             DROP TABLE blob_wakes;
             ALTER TABLE blob_owners DROP COLUMN foreground;",
        )
        .unwrap();
}

/// Returns a current database to its pre-0020 shape, so a test can rewind `user_version` and
/// replay earlier migrations that rebuild tables 0020's triggers refer to.
fn undo_local_workspace_lifecycle(connection: &Connection) {
    undo_device_pairing(connection);
    undo_blob_transfer(connection);
    let restore = [
        (
            "workspaces_no_update",
            "BEFORE UPDATE ON workspaces",
            "ready workspace trust anchors are immutable",
        ),
        (
            "workspaces_no_delete",
            "BEFORE DELETE ON workspaces",
            "ready workspace trust anchors are immutable",
        ),
        (
            "membership_operations_no_delete",
            "BEFORE DELETE ON membership_operations",
            "canonical membership operations are append-only",
        ),
        (
            "membership_dependencies_no_delete",
            "BEFORE DELETE ON membership_dependencies",
            "canonical membership dependencies are append-only",
        ),
        (
            "membership_transitions_no_delete",
            "BEFORE DELETE ON membership_transitions",
            "membership transitions are append-only",
        ),
        (
            "used_invitation_nonces_no_delete",
            "BEFORE DELETE ON used_invitation_nonces",
            "spent invitation bindings are append-only",
        ),
        (
            "immutable_operations_no_delete",
            "BEFORE DELETE ON immutable_operations",
            "immutable operations are append-only",
        ),
        (
            "immutable_operation_dependencies_no_delete",
            "BEFORE DELETE ON immutable_operation_dependencies",
            "operation dependencies are append-only",
        ),
        (
            "immutable_records_no_delete",
            "BEFORE DELETE ON immutable_records",
            "immutable records are append-only",
        ),
        (
            "record_delivery_no_delete",
            "BEFORE DELETE ON record_delivery",
            "delivery rows are append-only",
        ),
        (
            "p2panda_operations_no_delete",
            "BEFORE DELETE ON p2panda_operations",
            "p2panda operations are append-only",
        ),
        (
            "protection_control_operations_no_delete",
            "BEFORE DELETE ON protection_control_operations",
            "protection controls are append-only",
        ),
    ];
    let mut batch = String::new();
    for (name, event, message) in restore {
        batch.push_str(&format!(
            "DROP TRIGGER {name}; CREATE TRIGGER {name} {event} BEGIN SELECT RAISE(ABORT, '{message}'); END;"
        ));
    }
    batch.push_str("DROP TABLE workspace_deletions;");
    connection.execute_batch(&batch).unwrap();
}

#[tokio::test]
async fn migration_0021_adds_key_independent_blob_ownership_without_changing_records() {
    let directory = private_data_directory("migration-blobs");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let workspace = runtime.create_workspace("Kept").unwrap().id();
    let record = runtime
        .append_record(workspace, "dev.test.blobs", "test", b"kept record")
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let db = Connection::open(directory.join("core.sqlite3")).unwrap();
    undo_device_pairing(&db);
    undo_blob_transfer(&db);
    db.execute_batch("DROP TABLE blob_owners; DROP TABLE blob_owner_versions; DROP TABLE blob_files; DROP TABLE blob_scopes; DROP TABLE blob_cleanup; PRAGMA user_version=20;").unwrap();
    drop(db);
    let runtime = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    assert_eq!(
        runtime
            .open_records(
                workspace,
                "dev.test.blobs",
                &[record.sealed_record().to_vec()]
            )
            .unwrap()
            .len(),
        1
    );
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let db = Connection::open(directory.join("core.sqlite3")).unwrap();
    for table in [
        "blob_scopes",
        "blob_files",
        "blob_owners",
        "blob_owner_versions",
        "blob_cleanup",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
    drop(db);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0001_reserves_nullable_human_identity_subjects() {
    let directory = private_data_directory("migration-human-identity");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();

    let human_column: Option<(i64, String)> = connection
        .query_row(
            "SELECT [notnull], COALESCE(dflt_value, 'NULL')
             FROM pragma_table_info('identity_subjects')
             WHERE name = 'human_identity_id'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .unwrap();
    assert_eq!(human_column, Some((0, "NULL".to_owned())));

    let local_subject: (i64, Option<Vec<u8>>) = connection
        .query_row(
            "SELECT COUNT(*), human_identity_id FROM identity_subjects",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(local_subject, (1, None));

    connection
        .execute(
            "INSERT INTO identity_subjects (
                installation_public_identity,
                human_identity_id
             ) VALUES (?1, NULL)",
            params![[7_u8; 32].as_slice()],
        )
        .unwrap();
    let ungrouped_subjects: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM identity_subjects WHERE human_identity_id IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(ungrouped_subjects, 2);

    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

/// Batch 16 widens the membership action CHECK without weakening the
/// append-only guards or the foreign keys held by dependent tables.
#[tokio::test]
async fn migration_0016_upgrades_v15_membership_actions_and_preserves_guards() {
    let directory = private_data_directory("migration-person-groups");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);

    // Build an empty version-15 membership table with its old action CHECK.
    // It has no Workspace rows, so the structural downgrade loses no data.
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    undo_local_workspace_lifecycle(&connection);
    connection
        .pragma_update(None, "foreign_keys", "OFF")
        .unwrap();
    connection
        .execute_batch(
            "DROP TRIGGER membership_operations_no_update;
         DROP TRIGGER membership_operations_no_delete;
         DROP TABLE membership_operations;
         CREATE TABLE membership_operations (
             operation_id BLOB PRIMARY KEY CHECK (length(operation_id) = 32),
             workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id),
             author_public_identity BLOB NOT NULL CHECK (length(author_public_identity) = 32),
             authored_at_unix_ms INTEGER NOT NULL,
             action INTEGER NOT NULL CHECK (action IN (0, 1, 2)),
             canonical_envelope BLOB NOT NULL UNIQUE
         ) STRICT;
         CREATE TRIGGER membership_operations_no_update
         BEFORE UPDATE ON membership_operations BEGIN
             SELECT RAISE(ABORT, 'canonical membership operations are append-only');
         END;
         CREATE TRIGGER membership_operations_no_delete
         BEFORE DELETE ON membership_operations BEGIN
             SELECT RAISE(ABORT, 'canonical membership operations are append-only');
         END;
         PRAGMA user_version = 15;",
        )
        .unwrap();
    drop_principal_tables(&connection);
    restore_legacy_names(&connection, true);
    drop(connection);

    let upgraded = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    upgraded.create_workspace("Upgraded").unwrap();
    upgraded.shutdown().await.unwrap();
    drop(upgraded);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 30);
    let violations: i64 = connection
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(violations, 0);
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM membership_operations WHERE action IN (3, 4)",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        count, 2,
        "creator group creation and attachment use the widened CHECK"
    );
    assert!(
        connection
            .execute("UPDATE membership_operations SET action = 2", [])
            .is_err()
    );
    assert!(
        connection
            .execute("DELETE FROM membership_operations", [])
            .is_err()
    );
    let workspace_id: Vec<u8> = connection
        .query_row("SELECT workspace_id FROM workspaces", [], |row| row.get(0))
        .unwrap();
    let error = connection.execute(
        "INSERT INTO membership_operations (operation_id, workspace_id, author_public_identity, authored_at_unix_ms, action, canonical_envelope) VALUES (?1, ?2, ?3, 0, 10, ?4)",
        params![[9_u8; 32].as_slice(), workspace_id, [8_u8; 32].as_slice(), [7_u8].as_slice()],
    ).unwrap_err();
    assert!(error.to_string().contains("CHECK constraint failed"));
    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0002_adds_workspace_membership_state_and_append_only_guards() {
    let directory = private_data_directory("migration-workspaces");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    runtime.create_workspace("Migration").unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();

    for table in [
        "workspace_creation_requests",
        "workspaces",
        "membership_operations",
        "membership_dependencies",
        "future_membership_operations",
        "future_membership_dependencies",
        "workspace_membership_state",
        "membership_snapshot_members",
    ] {
        let exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = ?1",
                [table],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "missing migration table {table}");
    }
    assert!(
        connection
            .execute(
                "UPDATE membership_operations SET authored_at_unix_ms = 0",
                []
            )
            .is_err()
    );
    assert!(
        connection
            .execute("DELETE FROM membership_operations", [])
            .is_err()
    );

    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0003_adds_the_unique_invitation_nonce_ledger() {
    let directory = private_data_directory("migration-invitations");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();

    let table_exists: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema
             WHERE type = 'table' AND name = 'used_invitation_nonces'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let nonce_primary_key: i64 = connection
        .query_row(
            "SELECT pk FROM pragma_table_info('used_invitation_nonces') WHERE name = 'nonce'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(table_exists, 1);
    assert_eq!(nonce_primary_key, 1);

    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0004_adds_the_append_only_transition_ledger() {
    let directory = private_data_directory("migration-transitions");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();

    let table_exists: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema
             WHERE type = 'table' AND name = 'membership_transitions'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let composite_primary_key: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('membership_transitions') WHERE pk > 0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(table_exists, 1);
    assert_eq!(composite_primary_key, 2);

    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0006_adds_strict_immutable_journal_and_append_only_guards() {
    let directory = private_data_directory("migration-immutable-record-log");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    runtime.create_workspace("Journal").unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    for table in [
        "sync_scopes",
        "immutable_operations",
        "immutable_operation_dependencies",
        "immutable_author_heads",
        "immutable_records",
        "immutable_idempotency",
        "sealed_envelopes",
        "protection_state",
        "protection_pre_keys",
        "protection_grant_slots",
        "pending_records",
        "record_delivery",
        "durable_wakes",
    ] {
        let exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name=?1",
                [table],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "missing migration table {table}");
    }
    let trigger_count: i64 = connection.query_row(
        "SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND name LIKE 'immutable_%_no_%'", [], |row| row.get(0)
    ).unwrap();
    assert!(trigger_count >= 6);
    let consumed_generation: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('durable_wakes')
             WHERE name = 'consumed_generation'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(consumed_generation, 1);
    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0007_adds_authenticated_p2panda_operation_projection() {
    let directory = private_data_directory("migration-p2panda-projection");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    let workspace = runtime.create_workspace("Projection").unwrap();
    runtime
        .append_record(workspace.id(), "cloudless.test", "message.post", b"sealed")
        .unwrap();
    runtime
        .append_record(
            workspace.id(),
            "cloudless.test",
            "message.post",
            b"sealed-2",
        )
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 30);
    for column in [
        "scope_id",
        "log_id",
        "operation_id",
        "author_public_identity",
        "author_sequence",
        "backlink",
        "payload_hash",
        "payload",
        "header",
        "true_height",
    ] {
        let exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('p2panda_operations') WHERE name = ?1",
                [column],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "missing p2panda projection column {column}");
    }
    let projection: (i64, i64, i64) = connection
        .query_row(
            "SELECT length(header), length(payload), true_height FROM p2panda_operations
             WHERE author_sequence = 0",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert!(projection.0 > 0);
    assert!(projection.1 > 0);
    assert_eq!(projection.2, 0);
    let first_operation: Vec<u8> = connection
        .query_row(
            "SELECT operation_id FROM p2panda_operations WHERE author_sequence = 0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let second_backlink: Vec<u8> = connection
        .query_row(
            "SELECT backlink FROM p2panda_operations WHERE author_sequence = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(second_backlink, first_operation);
    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn ordered_migration_is_idempotent_on_reopen() {
    let directory = private_data_directory("migration-reopen");
    let config = CoreRuntimeConfig::new(&directory);

    let first = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    first.shutdown().await.unwrap();
    drop(first);
    let second = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    second.shutdown().await.unwrap();
    drop(second);

    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    let installation_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM installation_identity", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(version, 30);
    assert_eq!(installation_count, 1);

    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0010_adds_membership_wakes_and_parking_and_drops_pending_records() {
    let directory = private_data_directory("migration-membership-replication");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    let workspace = runtime.create_workspace("Replication").unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();

    let wake: (Vec<u8>, i64, i64) = connection
        .query_row(
            "SELECT workspace_id, wake_generation, consumed_generation FROM membership_sync_wakes",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(wake.0, hex_bytes(&workspace.id().to_string()));
    // The creator's group create and attachment each bump the wake once.
    assert_eq!((wake.1, wake.2), (2, 0));

    for column in [
        "operation_hash",
        "scope_id",
        "workspace_id",
        "package_identity",
        "author_public_identity",
        "author_sequence",
        "reason",
        "received_from",
        "operation_bytes",
        "parked_at_unix_ms",
    ] {
        let exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('parked_operations') WHERE name = ?1",
                [column],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "missing parked_operations column {column}");
    }
    let retired: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema
             WHERE type = 'table' AND name = 'pending_protection_records'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retired, 0, "the pending record table has no writer left");

    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn accepted_membership_operations_bump_the_membership_wake() {
    let directory = private_data_directory("migration-membership-wake-bump");
    let joiner_directory = private_data_directory("migration-membership-wake-joiner");
    // Real Installations over loopback addressing: the admission is the real
    // one, and nothing off this machine is contacted (SF-002).
    let manager = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    let workspace = manager.create_workspace("Wakes").unwrap();
    let invitation = manager
        .create_workspace_invitation(workspace.id())
        .await
        .unwrap();
    let joiner = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&joiner_directory))
        .await
        .unwrap();
    manager.remember_loopback_peer_for_tests(&joiner);
    joiner.remember_loopback_peer_for_tests(&manager);
    joiner.join_workspace(&invitation).await.unwrap();
    manager
        .revoke_member(workspace.id(), joiner.public_identity())
        .unwrap();
    manager.shutdown().await.unwrap();
    joiner.shutdown().await.unwrap();
    drop(manager);
    drop(joiner);

    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let generation: i64 = connection
        .query_row(
            "SELECT wake_generation FROM membership_sync_wakes",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        generation, 5,
        "creation (group create, attachment), one admission (group create, admit) and one revocation"
    );
    drop(connection);

    let joiner_connection = Connection::open(joiner_directory.join("core.sqlite3")).unwrap();
    let imported: i64 = joiner_connection
        .query_row(
            "SELECT wake_generation FROM membership_sync_wakes",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        imported >= 1,
        "a bootstrap import leaves the joiner due to advertise itself"
    );
    drop(joiner_connection);

    fs::remove_dir_all(directory).unwrap();
    fs::remove_dir_all(joiner_directory).unwrap();
}

#[tokio::test]
async fn membership_wake_row_is_seeded_for_existing_workspaces() {
    let directory = private_data_directory("migration-membership-wake-seed");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    runtime.create_workspace("Seeded").unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);

    // Rewind to the schema before this migration, keeping the workspace row.
    // `pending_protection_records` and `protection_state.state_bytes` are
    // restored only so the forward migrations have the table and the column
    // they drop; neither shape is the subject of this test.
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    undo_local_workspace_lifecycle(&connection);
    connection
        .execute_batch(
            "DROP TABLE deferred_principal_names;
             DROP TRIGGER principal_name_intent_insert; DROP TRIGGER principal_name_intent_name_update;
             DROP TABLE principal_name_consumption; DROP TABLE principal_name_generations;
             DROP TABLE principal_name_winners; DROP TABLE principal_name_intent_revisions;
             DROP TABLE pending_principal_join_names; DROP TABLE pending_principal_name_edits;
             DROP TABLE principal_names; DROP TABLE workspace_principals; DROP TABLE agent_package_bindings; DROP TABLE agent_keys;
             ALTER TABLE workspace_creation_requests DROP COLUMN initial_person_name;
             DROP TABLE sync_scope_key_demand_peer_progress;
             DROP TABLE sync_scope_key_demands;
             DROP TABLE sync_peer_progress;
             DROP TABLE membership_peer_progress;
             DROP TABLE scope_validation;
             DROP TABLE quarantined_scopes;
             DROP TABLE quarantined_records;
             DROP TABLE membership_sync_wakes;
             DROP TABLE parked_operations;
             CREATE TABLE pending_protection_records (pending_id INTEGER PRIMARY KEY);
             ALTER TABLE protection_state ADD COLUMN state_bytes BLOB;
             PRAGMA user_version = 9;",
        )
        .unwrap();
    drop(connection);

    let runtime = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let seeded: (i64, i64) = connection
        .query_row(
            "SELECT COUNT(*), COALESCE(MAX(wake_generation), -1) FROM membership_sync_wakes",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(seeded, (1, 1), "an existing workspace is seeded as due");
    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0011_adds_progress_and_quarantine_tables() {
    let directory = private_data_directory("migration-sync-bounds");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    let workspace = runtime.create_workspace("Bounds").unwrap();
    runtime
        .append_record(workspace.id(), "cloudless.test", "message.post", b"sealed")
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();

    for table in [
        "sync_peer_progress",
        "membership_peer_progress",
        "scope_validation",
        "quarantined_scopes",
        "quarantined_records",
    ] {
        let rows: i64 = connection
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap_or_else(|error| panic!("missing migration table {table}: {error}"));
        assert_eq!(rows, 0, "{table} starts empty");
    }

    let scope: Vec<u8> = connection
        .query_row("SELECT scope_id FROM sync_scopes", [], |row| row.get(0))
        .unwrap();
    let rejected = connection.execute(
        "INSERT INTO quarantined_records(record_id, scope_id, reason, detected_at_unix_ms)
         VALUES (?1, ?2, 'not_a_reason', 1)",
        params![[9_u8; 32].as_slice(), scope.as_slice()],
    );
    assert!(rejected.is_err(), "an unknown quarantine reason is refused");

    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0013_adds_bounded_key_demand_and_upgrades_v12() {
    let directory = private_data_directory("migration-key-demand");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let workspace = runtime.create_workspace("Demand").unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);

    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    undo_local_workspace_lifecycle(&connection);
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    let workspace_bytes = hex_bytes(&workspace.id().to_string());
    let insert = "INSERT INTO sync_scope_key_demands(scope_id, package_identity, workspace_id, demand_generation) VALUES (?1, ?2, ?3, ?4)";
    let scope = [3_u8; 32];
    connection
        .execute(
            insert,
            params![scope.as_slice(), "cloudless.test", workspace_bytes, 1],
        )
        .unwrap();
    assert!(
        connection
            .execute(
                insert,
                params![[4_u8; 32].as_slice(), "cloudless.test", workspace_bytes, 1]
            )
            .is_err(),
        "Package and Workspace uniquely determine demand"
    );
    assert!(
        connection
            .execute(
                insert,
                params![scope.as_slice(), "other", workspace_bytes, 1]
            )
            .is_err(),
        "scope digest is unique"
    );
    assert!(
        connection
            .execute(
                insert,
                params![[5_u8; 31].as_slice(), "other", workspace_bytes, 1]
            )
            .is_err(),
        "scope digest must be 32 bytes"
    );
    assert!(
        connection
            .execute(
                insert,
                params![[5_u8; 32].as_slice(), "other", workspace_bytes, -1]
            )
            .is_err(),
        "generation cannot be negative"
    );
    assert!(
        connection
            .execute(
                insert,
                params![[5_u8; 32].as_slice(), "other", [8_u8; 16].as_slice(), 1]
            )
            .is_err(),
        "Workspace must exist"
    );
    let progress = "INSERT INTO sync_scope_key_demand_peer_progress(scope_id, peer_public_identity, consumed_generation) VALUES (?1, ?2, ?3)";
    connection
        .execute(
            progress,
            params![scope.as_slice(), [7_u8; 32].as_slice(), 0],
        )
        .unwrap();
    assert!(
        connection
            .execute(
                progress,
                params![scope.as_slice(), [8_u8; 31].as_slice(), 0]
            )
            .is_err()
    );
    assert!(
        connection
            .execute(
                progress,
                params![scope.as_slice(), [8_u8; 32].as_slice(), -1]
            )
            .is_err()
    );
    connection
        .execute("DELETE FROM sync_scope_key_demands", [])
        .unwrap();
    let left: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sync_scope_key_demand_peer_progress",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(left, 0, "peer progress cascades when demand is cleared");
    connection.execute_batch("DROP TABLE deferred_principal_names; DROP TRIGGER principal_name_intent_insert; DROP TRIGGER principal_name_intent_name_update;              DROP TABLE principal_name_consumption; DROP TABLE principal_name_generations;              DROP TABLE principal_name_winners; DROP TABLE principal_name_intent_revisions;              DROP TABLE pending_principal_join_names; DROP TABLE pending_principal_name_edits;              DROP TABLE principal_names; DROP TABLE workspace_principals; DROP TABLE agent_package_bindings; DROP TABLE agent_keys; ALTER TABLE workspace_creation_requests DROP COLUMN initial_person_name; DROP TABLE sync_scope_key_demand_peer_progress; DROP TABLE sync_scope_key_demands; PRAGMA user_version = 12;").unwrap();
    drop(connection);

    let reopened = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    reopened.shutdown().await.unwrap();
    drop(reopened);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 30);
    connection
        .execute(
            insert,
            params![scope.as_slice(), "cloudless.test", workspace_bytes, 1],
        )
        .unwrap();
    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

/// Batch 17 starts Principal presentation fresh on schema 16. There is no
/// pre-production name-data migration; membership anchors remain canonical.
#[tokio::test]
async fn migration_0017_replaces_names_with_principals_from_v16() {
    let directory = private_data_directory("migration-v16-principals");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    undo_device_pairing(&connection);
    undo_blob_transfer(&connection);
    drop_principal_tables(&connection);
    restore_legacy_names(&connection, true);
    connection.pragma_update(None, "user_version", 16).unwrap();
    drop(connection);
    let reopened = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    let workspace = reopened.create_workspace("Upgraded").unwrap().id();
    let agent = reopened.add_agent(workspace, "Agent").unwrap();
    assert!(reopened.principal(workspace, agent).unwrap().is_some());
    reopened.shutdown().await.unwrap();
    drop(reopened);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    assert_eq!(
        connection
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        30
    );
    assert_eq!(
        connection
            .query_row("SELECT COUNT(*) FROM agent_keys", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        connection
            .query_row("SELECT COUNT(*) FROM workspace_principals", [], |row| row
                .get::<_, i64>(
                0
            ))
            .unwrap(),
        2
    );
    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0018_opens_v17_and_is_idempotent() {
    let directory = private_data_directory("migration-early-names");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    undo_device_pairing(&connection);
    undo_blob_transfer(&connection);
    connection
        .execute_batch("DROP TABLE deferred_principal_names; PRAGMA user_version=17;")
        .unwrap();
    drop(connection);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 30);
    let columns: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('deferred_principal_names')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(columns, 3);
    let indexes: i64 = connection.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='deferred_principal_names_target'", [], |row| row.get(0)).unwrap();
    assert_eq!(indexes, 1);
    drop(connection);
    let runtime = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    runtime.shutdown().await.unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
// Verifies: TEAM.SYS.ID-R10
async fn migration_0019_rekeys_agent_bindings_by_package_and_preserves_rows() {
    let directory = private_data_directory("migration-v18-agent-bindings");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let workspace = runtime.create_workspace("Bindings").unwrap().id();
    let agent = runtime.add_agent(workspace, "Agent").unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    // Restore the v17 shape, keyed by Agent, with one bound Package.
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    undo_device_pairing(&connection);
    undo_blob_transfer(&connection);
    connection
        .execute_batch(
            "DROP TABLE agent_package_bindings;
             CREATE TABLE agent_package_bindings (
                 workspace_id BLOB NOT NULL CHECK(length(workspace_id)=16),
                 agent_principal_id BLOB NOT NULL CHECK(length(agent_principal_id)=32),
                 package_identity TEXT NOT NULL,
                 PRIMARY KEY(workspace_id,agent_principal_id),
                 FOREIGN KEY(workspace_id,agent_principal_id) REFERENCES agent_keys(workspace_id,agent_principal_id)
             ) STRICT;
             PRAGMA user_version=18;",
        )
        .unwrap();
    let workspace_bytes: Vec<u8> = connection
        .query_row(
            "SELECT workspace_id FROM agent_keys WHERE agent_principal_id=?1",
            [agent.as_bytes().as_slice()],
            |row| row.get(0),
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO agent_package_bindings (workspace_id, agent_principal_id, package_identity) VALUES (?1, ?2, ?3)",
            params![
                workspace_bytes.as_slice(),
                agent.as_bytes().as_slice(),
                "team.cloudless.agent"
            ],
        )
        .unwrap();
    drop(connection);
    let reopened = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    assert_eq!(
        reopened
            .bound_agent(workspace, "team.cloudless.agent")
            .unwrap(),
        Some(agent)
    );
    reopened.shutdown().await.unwrap();
    drop(reopened);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 30);
    let primary_key: Vec<String> = connection
        .prepare(
            "SELECT name FROM pragma_table_info('agent_package_bindings') WHERE pk > 0 ORDER BY pk",
        )
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(primary_key, ["workspace_id", "package_identity"]);
    let rows: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM agent_package_bindings WHERE workspace_id=?1 AND package_identity=?2 AND agent_principal_id=?3",
            params![
                workspace_bytes.as_slice(),
                "team.cloudless.agent",
                agent.as_bytes().as_slice()
            ],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(rows, 1);
    let indexes: i64 = connection.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='agent_package_bindings_agent'", [], |row| row.get(0)).unwrap();
    assert_eq!(indexes, 1);
    drop(connection);
    let runtime = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    runtime.shutdown().await.unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0019_rejects_future_schema_versions() {
    let directory = private_data_directory("migration-future-schema");
    let config = CoreRuntimeConfig::new(&directory);
    let runtime = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);
    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let current: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    connection
        .pragma_update(None, "user_version", current + 1)
        .unwrap();
    drop(connection);
    assert!(matches!(
        CoreRuntime::open_loopback_for_tests(config).await,
        Err(cloudless_core::CoreError::Storage(
            cloudless_core::StorageError::UnsupportedSchema
        ))
    ));
    fs::remove_dir_all(directory).unwrap();
}

fn hex_bytes(value: &str) -> Vec<u8> {
    (0..value.len() / 2)
        .map(|index| u8::from_str_radix(&value[index * 2..index * 2 + 2], 16).unwrap())
        .collect()
}

#[tokio::test]
// Verifies: TEAM.SYS.ID-R07
async fn migration_0012_removes_duplicate_content_key_copy() {
    let directory = private_data_directory("migration-single-content-key");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    runtime.shutdown().await.unwrap();
    drop(runtime);

    let connection = Connection::open(directory.join("core.sqlite3")).unwrap();
    let columns: Vec<String> = {
        let mut statement = connection
            .prepare("SELECT name FROM pragma_table_info('protection_state')")
            .unwrap();
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap();
        rows.map(Result::unwrap).collect()
    };
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();

    assert!(
        !columns.iter().any(|column| column == "state_bytes"),
        "the second content-key copy is gone: {columns:?}"
    );
    assert!(columns.iter().any(|column| column == "content_key_id"));
    assert!(
        columns
            .iter()
            .any(|column| column == "creator_public_identity")
    );
    assert_eq!(version, 30);

    drop(connection);
    fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn migration_0017_unnamed_person_is_not_given_a_name() {
    let directory = private_data_directory("migration-unnamed-principal");
    let runtime = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&directory))
        .await
        .unwrap();
    let workspace = runtime.create_workspace("Unnamed").unwrap();
    assert_eq!(
        runtime
            .workspace_person(workspace.id(), runtime.public_identity())
            .unwrap()
            .unwrap()
            .name(),
        None
    );
    runtime.shutdown().await.unwrap();
    fs::remove_dir_all(directory).unwrap();
}

fn drop_principal_tables(connection: &Connection) {
    connection.execute_batch("DROP TABLE deferred_principal_names; DROP TRIGGER principal_name_intent_insert; DROP TRIGGER principal_name_intent_name_update;
        DROP TABLE principal_name_consumption; DROP TABLE principal_name_generations;
        DROP TABLE principal_name_winners; DROP TABLE principal_name_intent_revisions;
        DROP TABLE pending_principal_join_names; DROP TABLE pending_principal_name_edits;
        DROP TABLE principal_names; DROP TABLE workspace_principals; DROP TABLE agent_package_bindings; DROP TABLE agent_keys;").unwrap();
}

fn restore_legacy_names(connection: &Connection, with_edits: bool) {
    let legacy = include_str!("../migrations/0014_person_names.sql").replace(
        "ALTER TABLE workspace_creation_requests ADD COLUMN initial_person_name TEXT;",
        "",
    );
    connection.execute_batch(&legacy).unwrap();
    if with_edits {
        connection
            .execute_batch(include_str!("../migrations/0015_person_name_edits.sql"))
            .unwrap();
    }
}

// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn migration_0022_preserves_keyless_owners_and_seeds_only_missing_fetch_demand() {
    use cloudless_core::BlobDescriptor;
    let directory = private_data_directory("migration-blob-demand");
    let config = CoreRuntimeConfig::new(&directory);
    let core = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let ws = core.create_workspace("Demand upgrade").unwrap().id();
    let blob = BlobDescriptor {
        id: "01".repeat(32).parse().unwrap(),
        sha256: [3; 32],
        size: 1,
    };
    core.retain_blobs(ws, "dev.test.keyless", "fetch", vec![blob], true)
        .await
        .unwrap();
    core.retain_blobs(ws, "dev.test.keyless", "metadata", vec![blob], false)
        .await
        .unwrap();
    core.shutdown().await.unwrap();
    drop(core);
    let db = Connection::open(directory.join("core.sqlite3")).unwrap();
    undo_device_pairing(&db);
    undo_blob_transfer(&db);
    db.pragma_update(None, "user_version", 21).unwrap();
    drop(db);
    let core = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    core.shutdown().await.unwrap();
    drop(core);
    let db = Connection::open(directory.join("core.sqlite3")).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_owners", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_downloads", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM sync_scopes WHERE package_identity='dev.test.keyless'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        30
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
    drop(db);
    fs::remove_dir_all(directory).unwrap();
}

/// Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R08 (ADR 0063 preserves Workspace state).
#[tokio::test]
async fn migration_0027_preserves_populated_v26_workspace_scopes() {
    use cloudless_core::BlobDescriptor;
    const PACKAGE: &str = "dev.test.workspace-records";
    let directory = private_data_directory("migration-populated-v26-scope");
    let config = CoreRuntimeConfig::new(&directory);
    let core = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let ws = core.create_workspace("Legacy Scope").unwrap().id();
    let first = core.append_record(ws, PACKAGE, "test", b"first").unwrap();
    let second = core.append_record(ws, PACKAGE, "test", b"second").unwrap();
    let third = core
        .append_record(ws, PACKAGE, "test", b"quarantined")
        .unwrap();
    let mut replay = core.subscribe_records(ws, PACKAGE, None).unwrap();
    assert_eq!(replay.next_page(1).unwrap().events[0].record(), &first);
    let cursor = replay.cursor().unwrap();
    core.retain_blobs(
        ws,
        PACKAGE,
        "legacy-owner",
        vec![BlobDescriptor {
            id: "01".repeat(32).parse().unwrap(),
            sha256: [3; 32],
            size: 1024,
        }],
        true,
    )
    .await
    .unwrap();
    let plaintext = b"retained before migration";
    let input = directory.join("blob-source");
    fs::write(&input, plaintext).unwrap();
    let put = |file| {
        core.put_blob(
            ws,
            PACKAGE,
            "source",
            file,
            {
                use sha2::{Digest, Sha256};
                Sha256::digest(plaintext).into()
            },
            plaintext.len() as u64,
        )
    };
    let local_blob = put(fs::File::open(&input).unwrap()).await.unwrap();
    core.shutdown().await.unwrap();
    drop(core);

    let db_path = directory.join("core.sqlite3");
    let db = Connection::open(&db_path).unwrap();
    rewind_record_scopes_to_v26(&db);
    let scope: Vec<u8> = db
        .query_row(
            "SELECT scope_id FROM sync_scopes WHERE package_identity=?1",
            [PACKAGE],
            |r| r.get(0),
        )
        .unwrap();
    let keyless = [8_u8; 32];
    db.execute("INSERT INTO sync_scope_key_demands(scope_id,package_identity,workspace_id,demand_generation) VALUES(?1,'dev.test.pending',?2,3)", params![keyless, hex_bytes(&ws.to_string())]).unwrap();
    db.execute(
        "INSERT INTO sync_scope_key_demand_peer_progress VALUES(?1,zeroblob(32),2)",
        [keyless],
    )
    .unwrap();
    db.execute("INSERT INTO parked_operations SELECT zeroblob(32),?1,?2,'dev.test.pending',zeroblob(32),0,'missing_content_key',zeroblob(32),x'01',MAX(created_at_unix_ms) FROM record_delivery", params![keyless, hex_bytes(&ws.to_string())]).unwrap();
    db.execute(
        "INSERT INTO quarantined_records VALUES(?1,?2,'open',1)",
        params![hex_bytes(&third.record_id().to_string()), &scope],
    )
    .unwrap();
    db.execute(
        "UPDATE blob_downloads SET token=?1,offset=16,reserved=128",
        [[0x5a_u8; 16]],
    )
    .unwrap();
    let partial = directory
        .join("blobs")
        .join(format!("{}.part", "5a".repeat(16)));
    fs::write(&partial, [0x42_u8; 16]).unwrap();
    let snapshot = |db: &Connection| {
        [
            "scope_id,package_identity,workspace_id,demand_generation FROM sync_scope_key_demands",
            "* FROM sync_scope_key_demand_peer_progress",
            "* FROM parked_operations",
            "* FROM blob_owners",
            "scope,id,token,size,offset,reserved FROM blob_downloads",
            "* FROM quarantined_records",
            "* FROM durable_wakes",
            "* FROM record_delivery",
            "* FROM immutable_records",
        ]
        .map(|projection| {
            let mut statement = db
                .prepare(&format!("SELECT {projection} ORDER BY rowid"))
                .unwrap();
            let width = statement.column_count();
            statement
                .query_map([], |row| {
                    (0..width)
                        .map(|column| row.get::<_, rusqlite::types::Value>(column))
                        .collect::<Result<Vec<_>, _>>()
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        })
    };
    let before = snapshot(&db);
    drop(db);

    let core = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    let db = Connection::open(&db_path).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        30
    );
    let after: Vec<u8> = db
        .query_row(
            "SELECT scope_id FROM sync_scopes WHERE package_identity=?1",
            [PACKAGE],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(after, scope);
    let after = snapshot(&db);
    for (index, (before, after)) in before.iter().zip(&after).enumerate() {
        assert!(
            before == after,
            "legacy snapshot changed at projection {index}"
        );
    }
    assert_eq!(fs::metadata(&partial).unwrap().len(), 16);
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
    assert!(
        db.execute(
            "DELETE FROM immutable_records WHERE record_id=?1",
            [hex_bytes(&first.record_id().to_string())]
        )
        .is_err()
    );
    let mut replay = core.subscribe_records(ws, PACKAGE, Some(cursor)).unwrap();
    let page = replay.next_page(8).unwrap();
    assert_eq!(page.events.len(), 1);
    assert_eq!(page.events[0].record(), &second);
    assert_eq!(page.quarantined_skipped, 1);
    assert_eq!(
        core.blob_status(ws, PACKAGE, vec![local_blob])
            .await
            .unwrap()[0]
            .state,
        cloudless_core::BlobState::Present
    );
    assert_eq!(
        core.read_blob(ws, PACKAGE, local_blob, 0, 128)
            .await
            .unwrap(),
        plaintext
    );
    assert_eq!(
        core.put_blob(
            ws,
            PACKAGE,
            "another-owner",
            fs::File::open(input).unwrap(),
            local_blob.sha256,
            local_blob.size
        )
        .await
        .unwrap(),
        local_blob
    );
    core.release_blobs(ws, PACKAGE, "source").await.unwrap();
    assert_eq!(
        core.read_blob(ws, PACKAGE, local_blob, 0, 128)
            .await
            .unwrap(),
        plaintext
    );
    core.delete_workspace(ws).unwrap();
    assert!(snapshot(&db).iter().all(Vec::is_empty));
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
    core.shutdown().await.unwrap();
}

/// Verifies: TEAM.SYS.TRANS-R07 (rollback rather than committing invalid ownership).
#[tokio::test]
async fn migration_0027_refuses_orphans_and_rolls_back_to_v26() {
    use cloudless_core::{CoreError, StorageError};
    let directory = private_data_directory("migration-v26-scope-rollback");
    let config = CoreRuntimeConfig::new(&directory);
    let core = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    let ws = core.create_workspace("Legacy Scope").unwrap().id();
    core.append_record(ws, "dev.test.records", "test", b"preserved")
        .unwrap();
    core.shutdown().await.unwrap();
    drop(core);
    let db = Connection::open(directory.join("core.sqlite3")).unwrap();
    rewind_record_scopes_to_v26(&db);
    db.execute_batch("PRAGMA foreign_keys=OFF; INSERT INTO sync_scope_key_demand_peer_progress VALUES(zeroblob(32),zeroblob(32),0);").unwrap();
    assert!(matches!(
        CoreRuntime::open_loopback_for_tests(config.clone()).await,
        Err(CoreError::Storage(StorageError::Migration))
    ));
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        26
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM sync_scope_key_demand_peer_progress",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM immutable_records", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name='person_scope_geneses'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    db.execute("DELETE FROM sync_scope_key_demand_peer_progress", [])
        .unwrap();
    let core = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        30
    );
    core.shutdown().await.unwrap();
}

/// Verifies: TEAM.SYS.PKG-R25, TEAM.SYS.TRANS-R09 (Workspace range resume across migration).
#[tokio::test]
async fn migration_0029_resumes_workspace_blob_fetch_from_v28() {
    use cloudless_core::{BlobError, BlobState};
    use sha2::{Digest, Sha256};
    use std::time::Duration;
    const PACKAGE: &str = "dev.test.v28-blob";
    let dir = private_data_directory("migration-person-blob-namespace");
    let holder_dir = dir.join("holder");
    let reader_dir = dir.join("reader");
    let holder = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&holder_dir))
        .await
        .unwrap();
    let config = CoreRuntimeConfig::new(&reader_dir);
    let reader = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    holder.pause_sync_scheduler_for_tests(true);
    reader.pause_sync_scheduler_for_tests(true);
    holder.remember_loopback_peer_for_tests(&reader);
    reader.remember_loopback_peer_for_tests(&holder);
    let workspace = holder.create_workspace("Legacy Blob").unwrap().id();
    let offer = holder.create_workspace_invitation(workspace).await.unwrap();
    reader.join_workspace(&offer).await.unwrap();
    holder
        .append_record(workspace, PACKAGE, "test", b"key authority")
        .unwrap();
    drop(reader.subscribe_records(workspace, PACKAGE, None).unwrap());
    let input = dir.join("input");
    let bytes = b"legacy authenticated range";
    fs::write(&input, bytes).unwrap();
    let blob = holder
        .put_blob(
            workspace,
            PACKAGE,
            "retained",
            fs::File::open(input).unwrap(),
            Sha256::digest(bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    reader.pause_sync_scheduler_for_tests(false);
    tokio::time::timeout(Duration::from_secs(15), async {
        while reader
            .blob_status(workspace, PACKAGE, vec![blob])
            .await
            .unwrap()[0]
            .state
            == BlobState::WaitingForKey
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("reader gets an accepted Workspace key");
    reader.pause_sync_scheduler_for_tests(true);
    tokio::time::timeout(Duration::from_secs(10), async {
        while !reader.sync_idle_for_tests() || !holder.sync_idle_for_tests() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("paused sessions drain before seeding the historical fixture");
    reader
        .retain_blobs(workspace, PACKAGE, "download", vec![blob], true)
        .await
        .unwrap();
    reader
        .prefer_blob_fetch(workspace, PACKAGE, "download")
        .await
        .unwrap();
    let before = reader
        .blob_status(workspace, PACKAGE, vec![blob])
        .await
        .unwrap();
    assert_eq!(before[0].state, BlobState::Queued);
    reader.shutdown().await.unwrap();
    drop(reader);

    let encoded_path = fs::read_dir(holder_dir.join("blobs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let encoded = fs::read(encoded_path).unwrap();
    let prefix_len = 64;
    let token = [29_u8; 16];
    let partial = reader_dir
        .join("blobs")
        .join(format!("{}.part", "1d".repeat(16)));
    fs::write(&partial, &encoded[..prefix_len]).unwrap();
    let db = Connection::open(reader_dir.join("core.sqlite3")).unwrap();
    schema_26::rewind_blob_scopes_to_v28(&db);
    db.execute(
        "UPDATE blob_downloads SET token=?1,offset=?2,reserved=?3",
        params![token, prefix_len, encoded.len()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO blob_attempts SELECT scope,id,zeroblob(32),1 FROM blob_downloads",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO blob_peer_progress SELECT scope,zeroblob(32),1 FROM blob_wakes",
        [],
    )
    .unwrap();
    let row = |db: &Connection| {
        db.query_row("SELECT token,offset,reserved,foreground,foreground_turn FROM blob_downloads JOIN blob_owners USING(scope,id) JOIN blob_wakes USING(scope)", [], |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, usize>(1)?, r.get::<_, usize>(2)?, r.get::<_, bool>(3)?, r.get::<_, bool>(4)?))).unwrap()
    };
    let expected = row(&db);
    let reader = CoreRuntime::open_loopback_for_tests(config).await.unwrap();
    reader.pause_sync_scheduler_for_tests(true);
    assert_eq!(row(&db), expected);
    assert_eq!(fs::read(&partial).unwrap(), encoded[..prefix_len]);
    assert_eq!(
        reader
            .blob_status(workspace, PACKAGE, vec![blob])
            .await
            .unwrap(),
        before
    );
    assert_eq!(
        reader.read_blob(workspace, PACKAGE, blob, 0, 128).await,
        Err(BlobError::NotPresent)
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM blob_attempts JOIN blob_peer_progress USING(scope)",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    reader.remember_loopback_peer_for_tests(&holder);
    holder.remember_loopback_peer_for_tests(&reader);
    assert!(
        reader
            .fetch_blob_session_for_tests(workspace, PACKAGE, holder.public_identity())
            .await
            .unwrap()
    );
    assert_eq!(
        reader
            .read_blob(workspace, PACKAGE, blob, 0, 128)
            .await
            .unwrap(),
        bytes
    );
    assert!(!partial.exists());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_attempts", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
    reader
        .release_blobs(workspace, PACKAGE, "download")
        .await
        .unwrap();
    assert_eq!(
        reader.read_blob(workspace, PACKAGE, blob, 0, 128).await,
        Err(BlobError::NotPresent)
    );
    reader.shutdown().await.unwrap();
    holder.shutdown().await.unwrap();
}

/// Verifies: TEAM.SYS.TRANS-R07 (roll back instead of changing broken ownership).
#[tokio::test]
async fn migration_0029_refuses_orphaned_transfer_ownership_without_rewriting_v28() {
    use cloudless_core::{CoreError, StorageError};
    let dir = private_data_directory("migration-person-blobs-orphan");
    let config = CoreRuntimeConfig::new(&dir);
    let core = CoreRuntime::open_loopback_for_tests(config.clone())
        .await
        .unwrap();
    core.shutdown().await.unwrap();
    drop(core);
    let db = Connection::open(dir.join("core.sqlite3")).unwrap();
    schema_26::rewind_blob_scopes_to_v28(&db);
    db.execute_batch(
        "PRAGMA foreign_keys=OFF; INSERT INTO blob_wakes(scope,generation) VALUES(zeroblob(32),1);",
    )
    .unwrap();
    assert!(matches!(
        CoreRuntime::open_loopback_for_tests(config).await,
        Err(CoreError::Storage(StorageError::Migration))
    ));
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        28
    );
    assert!(!db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('blob_scopes') WHERE name='person_scope_id')", [], |r| r.get::<_, bool>(0)).unwrap());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_wakes", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}
