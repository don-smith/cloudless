use rusqlite::{Connection, TransactionBehavior};

use crate::diag::fault;
use crate::error::StorageError;

const LATEST_SCHEMA_VERSION: i64 = 30;
const MIGRATION_0001: &str = include_str!("../../migrations/0001_core.sql");
const MIGRATION_0002: &str = include_str!("../../migrations/0002_workspaces_membership.sql");
const MIGRATION_0003: &str = include_str!("../../migrations/0003_invitations.sql");
const MIGRATION_0004: &str = include_str!("../../migrations/0004_transitions.sql");
const MIGRATION_0005: &str = include_str!("../../migrations/0005_invitation_recovery.sql");
const MIGRATION_0006: &str = include_str!("../../migrations/0006_immutable_record_log.sql");
const MIGRATION_0007: &str = include_str!("../../migrations/0007_p2panda_operation_projection.sql");
const MIGRATION_0008: &str = include_str!("../../migrations/0008_protection_controls.sql");
const MIGRATION_0009: &str = include_str!("../../migrations/0009_synchronization_worker.sql");
const MIGRATION_0010: &str = include_str!("../../migrations/0010_membership_replication.sql");
const MIGRATION_0011: &str = include_str!("../../migrations/0011_sync_bounds_and_recovery.sql");
const MIGRATION_0012: &str = include_str!("../../migrations/0012_single_content_key_copy.sql");
const MIGRATION_0013: &str = include_str!("../../migrations/0013_scope_key_demand.sql");

const MIGRATION_0014: &str = include_str!("../../migrations/0014_person_names.sql");
const MIGRATION_0015: &str = include_str!("../../migrations/0015_person_name_edits.sql");
const MIGRATION_0016: &str = include_str!("../../migrations/0016_membership_action_vocabulary.sql");
const MIGRATION_0017: &str = include_str!("../../migrations/0017_principals.sql");
const MIGRATION_0018: &str = include_str!("../../migrations/0018_deferred_principal_names.sql");
const MIGRATION_0019: &str = include_str!("../../migrations/0019_agent_binding_by_package.sql");
const MIGRATION_0020: &str = include_str!("../../migrations/0020_local_workspace_lifecycle.sql");

const MIGRATION_0021: &str = include_str!("../../migrations/0021_blobs.sql");
const MIGRATION_0022: &str = include_str!("../../migrations/0022_blob_transfer.sql");

const MIGRATION_0023: &str = include_str!("../../migrations/0023_device_membership_actions.sql");
const MIGRATION_0024: &str = include_str!("../../migrations/0024_device_pairing.sql");
const MIGRATION_0025: &str = include_str!("../../migrations/0025_principal_name_membership.sql");
const MIGRATION_0026: &str = include_str!("../../migrations/0026_device_pairing_redemption.sql");

const MIGRATION_0027: &str = include_str!("../../migrations/0027_person_record_scopes.sql");

const MIGRATION_0028: &str = include_str!("../../migrations/0028_person_scope_catalog.sql");

const MIGRATION_0029: &str = include_str!("../../migrations/0029_person_blob_scopes.sql");
const MIGRATION_0030: &str = include_str!("../../migrations/0030_blob_owner_lookup.sql");

pub(super) fn apply(connection: &mut Connection) -> Result<(), StorageError> {
    // A batch may rebuild a table that other tables reference (0016 does), and
    // SQLite can only drop such a table while foreign keys are off. The pragma
    // cannot change inside a transaction, so it brackets the whole run.
    connection
        .pragma_update(None, "foreign_keys", "OFF")
        .map_err(fault!(StorageError::Database))?;
    let result = apply_batches(connection);
    connection
        .pragma_update(None, "legacy_alter_table", "OFF")
        .map_err(fault!(StorageError::Database))?;
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .map_err(fault!(StorageError::Database))?;
    result
}

fn apply_batches(connection: &mut Connection) -> Result<(), StorageError> {
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(fault!(StorageError::Database))?;
    let current_version = transaction
        .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
        .map_err(fault!(StorageError::Database))?;

    if current_version > LATEST_SCHEMA_VERSION {
        return Err(StorageError::UnsupportedSchema);
    }

    if current_version < 1 {
        transaction
            .execute_batch(MIGRATION_0001)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 2 {
        transaction
            .execute_batch(MIGRATION_0002)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 3 {
        transaction
            .execute_batch(MIGRATION_0003)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 4 {
        transaction
            .execute_batch(MIGRATION_0004)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 5 {
        transaction
            .execute_batch(MIGRATION_0005)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 6 {
        transaction
            .execute_batch(MIGRATION_0006)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 7 {
        transaction
            .execute_batch(MIGRATION_0007)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 8 {
        transaction
            .execute_batch(MIGRATION_0008)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 9 {
        transaction
            .execute_batch(MIGRATION_0009)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 10 {
        transaction
            .execute_batch(MIGRATION_0010)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 11 {
        transaction
            .execute_batch(MIGRATION_0011)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 12 {
        transaction
            .execute_batch(MIGRATION_0012)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 13 {
        transaction
            .execute_batch(MIGRATION_0013)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 14 {
        transaction
            .execute_batch(MIGRATION_0014)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 15 {
        transaction
            .execute_batch(MIGRATION_0015)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 16 {
        transaction
            .execute_batch(MIGRATION_0016)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 17 {
        transaction
            .execute_batch(MIGRATION_0017)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 18 {
        transaction
            .execute_batch(MIGRATION_0018)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 19 {
        transaction
            .execute_batch(MIGRATION_0019)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 20 {
        transaction
            .execute_batch(MIGRATION_0020)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 21 {
        transaction
            .execute_batch(MIGRATION_0021)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 22 {
        transaction
            .execute_batch(MIGRATION_0022)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 23 {
        transaction
            .execute_batch(MIGRATION_0023)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 24 {
        transaction
            .execute_batch(MIGRATION_0024)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 25 {
        transaction
            .execute_batch(MIGRATION_0025)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 26 {
        transaction
            .execute_batch(MIGRATION_0026)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 27 {
        transaction
            .execute_batch(MIGRATION_0027)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 28 {
        transaction
            .execute_batch(MIGRATION_0028)
            .map_err(fault!(StorageError::Migration))?;
    }
    if current_version < 29 {
        transaction
            .execute_batch(MIGRATION_0029)
            .map_err(fault!(StorageError::Migration))?;
        let has_orphan: bool = transaction
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)",
                [],
                |row| row.get(0),
            )
            .map_err(fault!(StorageError::Migration))?;
        if has_orphan {
            return Err(StorageError::Migration);
        }
    }
    if current_version < 30 {
        transaction
            .execute_batch(MIGRATION_0030)
            .map_err(fault!(StorageError::Migration))?;
    }
    transaction
        .pragma_update(None, "user_version", LATEST_SCHEMA_VERSION)
        .map_err(fault!(StorageError::Migration))?;

    transaction
        .commit()
        .map_err(fault!(StorageError::UncertainOutcome))
}
