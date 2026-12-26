use rusqlite::Connection;

/// Restore the two original pair constraints from their actual migration DDL.
pub fn rewind_record_scopes_to_v26(db: &Connection) {
    let version: i64 = db
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap();
    if version == 26 {
        return;
    }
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
