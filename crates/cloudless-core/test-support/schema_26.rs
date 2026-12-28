use rusqlite::Connection;

/// Restore the two original pair constraints from their actual migration DDL.
pub fn rewind_record_scopes_to_v26(db: &Connection) {
    let version: i64 = db
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap();
    if version == 26 {
        return;
    }
    rewind_blob_scopes_to_v28(db);
    db.execute_batch(
        "PRAGMA foreign_keys=OFF; BEGIN;
        DROP TABLE IF EXISTS person_scope_catalog_progress;
        DROP TABLE IF EXISTS person_scope_catalog_interests;
        DROP TABLE person_scope_create_operations;
        DROP TABLE person_scope_geneses;",
    )
    .unwrap();
    for (ddl, table, columns) in [
        (
            include_str!("../migrations/0006_immutable_record_log.sql"),
            "sync_scopes",
            "scope_id,package_identity,workspace_id,journal_id,content_key_id,content_key",
        ),
        (
            include_str!("../migrations/0013_scope_key_demand.sql"),
            "sync_scope_key_demands",
            "scope_id,package_identity,workspace_id,demand_generation",
        ),
    ] {
        let previous = ddl.split_once(';').unwrap().0;
        db.execute_batch(&format!("CREATE TEMP TABLE old_scope_rows AS SELECT {columns} FROM {table};
            DROP TABLE {table}; {previous}; INSERT INTO {table}({columns}) SELECT {columns} FROM old_scope_rows; DROP TABLE old_scope_rows;")).unwrap();
    }
    db.execute_batch(
        "CREATE INDEX sync_scope_key_demands_workspace ON sync_scope_key_demands(workspace_id);
        PRAGMA user_version=26; COMMIT; PRAGMA foreign_keys=ON;",
    )
    .unwrap();
}

/// Restore the original Workspace-only blob namespace and leave every dependent row intact.
pub fn rewind_blob_scopes_to_v28(db: &Connection) {
    let migrated: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('blob_scopes') WHERE name='person_scope_id')", [], |r| r.get(0)).unwrap();
    if migrated {
        let previous = include_str!("../migrations/0021_blobs.sql")
            .split_once(';')
            .unwrap()
            .0;
        db.execute_batch(&format!(
            "PRAGMA foreign_keys=OFF; BEGIN;
            CREATE TEMP TABLE old_blob_scopes AS SELECT scope,workspace_id,package FROM blob_scopes;
            DROP TABLE blob_scopes; {previous};
            INSERT INTO blob_scopes SELECT * FROM old_blob_scopes; DROP TABLE old_blob_scopes;
            PRAGMA user_version=28; COMMIT; PRAGMA foreign_keys=ON;"
        ))
        .unwrap();
    }
}
