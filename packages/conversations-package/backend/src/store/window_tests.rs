use super::window::{NEWER_SQL, OLDER_SQL, TARGET_SQL, WindowQuery};
use super::*;

#[test]
fn window_reads_old_target_in_ten_thousand_rows_using_indexed_bounded_neighbors() {
    let directory = tempfile::tempdir().unwrap();
    let store = ConversationStore::open(directory.path().join("window.sqlite")).unwrap();
    let channel = hex_id(GENERAL_ID);
    let mut inner = store.inner.lock().unwrap();
    let tx = inner.conn.transaction().unwrap();
    for n in 1..=10_000 {
        tx.execute("INSERT INTO records(record_id,order_key,author,purpose,signature,sealed_record,ingestion_ordinal) VALUES(?1,?2,'alice','message.post','s',X'00',?3)", params![format!("{n:064x}"), format!("{n:082x}"), n]).unwrap();
        tx.execute("INSERT INTO messages(message_id,channel_id,order_key,author,record_id,ingestion_ordinal) VALUES(?1,?2,?3,'alice',?4,?5)", params![format!("{n:032x}"), channel, format!("{n:082x}"), format!("{n:064x}"), n]).unwrap();
    }
    tx.execute("UPDATE history_state SET revision=10000", [])
        .unwrap();
    tx.commit().unwrap();
    for sql in [OLDER_SQL, NEWER_SQL] {
        let mut query = inner
            .conn
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap();
        let details = query
            .query_map(params![channel, format!("{:082x}", 100), 17], |row| {
                row.get::<_, String>(3)
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(details.contains("messages_channel_order"), "{details}");
        assert!(
            !details.contains("SCAN ") && !details.contains("TEMP B-TREE"),
            "{details}"
        );
    }
    let mut query = inner
        .conn
        .prepare(&format!("EXPLAIN QUERY PLAN {TARGET_SQL}"))
        .unwrap();
    let details = query
        .query_map(params![channel, format!("{:032x}", 100)], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
        .join("\n");
    assert!(
        details.contains("SEARCH m USING INDEX sqlite_autoindex_messages"),
        "{details}"
    );
    drop(query);
    drop(inner);
    let page = store
        .window_rows(&channel, WindowQuery::Around(format!("{:032x}", 100)), 32)
        .unwrap();
    assert_eq!(page.revision, 10_000);
    assert_eq!(page.rows.len(), 32);
    assert_eq!(page.rows[0].0, format!("{:032x}", 100));
    let mut positions = page
        .rows
        .iter()
        .map(|row| row.1.clone())
        .collect::<Vec<_>>();
    positions.sort();
    assert_eq!(
        positions,
        (85..=116).map(|n| format!("{n:082x}")).collect::<Vec<_>>()
    );
    assert!(page.more_older && page.more_newer);
    // The store itself enforces the UI row bound, not just the Router schema.
    assert!(
        store
            .window_rows(
                &channel,
                WindowQuery::Around(format!("{:032x}", 100)),
                10_000
            )
            .unwrap()
            .rows
            .len()
            <= 32
    );
    store
        .inner
        .lock()
        .unwrap()
        .conn
        .execute_batch("DROP TABLE messages")
        .unwrap();
    assert!(matches!(
        store.window_rows(&channel, WindowQuery::Around(format!("{:032x}", 100)), 32),
        Err(StoreError::Storage)
    ));
}
