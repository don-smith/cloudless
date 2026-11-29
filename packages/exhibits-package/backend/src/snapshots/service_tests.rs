use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use teamarness_package_sdk::{
    BackendError,
    testing::{Harness, HarnessBuilder, ScriptedCapability},
};
use tokio::sync::Notify;

fn event(n: u8, canonical: &[u8]) -> Value {
    json!({"kind":"record","cursor":format!("{n:050x}"),"recordId":format!("{n:064x}"),"orderKey":format!("{n:082x}"),"author":"11".repeat(32),"purpose":DomainRecord::decode(canonical).unwrap().purpose(),"signature":"signature","canonical":URL_SAFE_NO_PAD.encode(canonical),"sealedRecord":URL_SAFE_NO_PAD.encode([n])})
}
struct Fixture {
    harness: Harness,
    log: ScriptedCapability,
    blobs: ScriptedCapability,
    called: Arc<Notify>,
    principals: ScriptedCapability,
}
async fn start(
    directory: &std::path::Path,
    records: Vec<Value>,
    fail: Arc<Mutex<bool>>,
) -> Fixture {
    let log=ScriptedCapability::new().calls(move |method,payload| {
        assert_eq!(method,"open");let seal=URL_SAFE_NO_PAD.decode(payload["sealedRecords"][0].as_str().unwrap()).unwrap();
        let r=&records[(seal[0]-1) as usize];Ok(json!({"results":[{"status":"ready","recordId":r["recordId"],"orderKey":r["orderKey"],"author":r["author"],"purpose":r["purpose"],"signature":r["signature"],"canonical":r["canonical"]}]}))
    });
    let called = Arc::new(Notify::new());
    let wake = called.clone();
    let blobs = ScriptedCapability::new().calls(move |method, _| {
        assert!(
            matches!(method, "retain" | "release"),
            "passive projection must not {method}"
        );
        wake.notify_one();
        if *fail.lock().unwrap() {
            return Err(BackendError::new("storage_error", true, json!({})));
        }
        Ok(json!({}))
    });
    let principals=ScriptedCapability::new().calls(|method,p|{if method=="current"{return Ok(json!({"workspaceId":"ab".repeat(16),"cursor":"0","principals":[]}));}assert_eq!(method,"resolve_author");Ok(json!({"authors":p["identities"].as_array().unwrap().iter().map(|id|json!({"identity":id,"status":"resolved","principalId":"aa".repeat(32),"kind":"person"})).collect::<Vec<_>>()}))});
    let views = ScriptedCapability::new();
    let mut harness = HarnessBuilder::new(crate::router().into_backend())
        .data_directory(directory)
        .installation(&"11".repeat(32), "Person")
        .capability_minor("teamarness.content-views", views, 1)
        .capability_minor(
            "teamarness.synchronization.immutable-record-log",
            log.clone(),
            1,
        )
        .capability_minor("teamarness.principals", principals.clone(), 1)
        .capability_minor("teamarness.synchronization.blobs", blobs.clone(), 1)
        .start()
        .await;
    harness.activate().await.unwrap();
    log.stream().opened().await;
    Fixture {
        harness,
        log,
        blobs,
        called,
        principals,
    }
}
async fn wait_call(f: &Fixture, count: usize) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let notified = f.called.notified();
            if f.blobs.recorded_calls().len() >= count {
                return;
            }
            notified.await;
        }
    })
    .await
    .expect("eager owner reconciliation without any UI request");
}
#[tokio::test]
async fn eager_projection_reconciles_background_without_ui_and_replay_preserves_removed_policy() {
    let directory = tempfile::tempdir().unwrap();
    let mut small = super::tests::snapshot();
    small.files[0].size = 8 * 1024 * 1024;
    let mut large = small.clone();
    large.files[0].size += 1;
    large.nonce = [9; 16];
    let records = vec![
        event(1, &DomainRecord::Snapshot(small).encode().unwrap()),
        event(2, &DomainRecord::Snapshot(large).encode().unwrap()),
    ];
    let fail = Arc::new(Mutex::new(false));
    let mut f = start(directory.path(), records.clone(), fail.clone()).await;
    for (n, r) in records.iter().enumerate() {
        assert!(f.log.stream().send(r.clone()).await);
        wait_call(&f, n + 1).await;
    }
    let calls = f.blobs.recorded_calls();
    assert_eq!(calls[0].payload["fetch"], true);
    assert_eq!(calls[1].payload["fetch"], false);
    let page = f.harness.request("snapshot.list", json!({})).await.unwrap();
    assert_eq!(page["snapshots"].as_array().unwrap().len(), 2);
    let db = rusqlite::Connection::open(directory.path().join("exhibits.sqlite3")).unwrap();
    db.execute("UPDATE snapshot_owners SET removed=1,dirty=1,policy_version=policy_version+1 WHERE snapshot_id=?1",[format!("{:064x}",1)]).unwrap();
    f.harness.dispose().await.unwrap();
    drop(f);
    let mut f = start(directory.path(), records, fail).await;
    wait_call(&f, 1).await;
    assert_eq!(f.blobs.recorded_calls()[0].method, "release");
    let page = f.harness.request("snapshot.list", json!({})).await.unwrap();
    assert!(
        page["snapshots"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["snapshotId"] == format!("{:064x}", 1))
            .unwrap()["locallyRemoved"]
            .as_bool()
            .unwrap()
    );
    assert!(
        !f.blobs
            .recorded_calls()
            .iter()
            .any(|c| c.method == "prefer_fetch"
                || c.method == "retain" && c.payload["owner"] == format!("snapshot:{:064x}", 1))
    );
    let count: i64 = db
        .query_row("SELECT count(*) FROM shared_records", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 2);
    let cursor: String = db
        .query_row("SELECT cursor FROM shared_state", [], |r| r.get(0))
        .unwrap();
    assert_eq!(cursor, format!("{:050x}", 2));
    f.harness.dispose().await.unwrap();
}

#[tokio::test]
async fn failed_reconciliation_remains_durable_and_restart_rebuilds_only_from_sealed_records() {
    let directory = tempfile::tempdir().unwrap();
    let record = event(
        1,
        &DomainRecord::Snapshot(super::tests::snapshot())
            .encode()
            .unwrap(),
    );
    let fail = Arc::new(Mutex::new(true));
    let mut f = start(directory.path(), vec![record.clone()], fail.clone()).await;
    assert!(f.log.stream().send(record.clone()).await);
    wait_call(&f, 1).await;
    let db = rusqlite::Connection::open(directory.path().join("exhibits.sqlite3")).unwrap();
    assert_eq!(
        db.query_row("SELECT dirty FROM snapshot_owners", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    f.harness.dispose().await.unwrap();
    drop(f);
    *fail.lock().unwrap() = false;
    let mut f = start(directory.path(), vec![record], fail).await;
    wait_call(&f, 1).await;
    let read = f
        .harness
        .request("snapshot.read", json!({"snapshotId":format!("{:064x}",1)}))
        .await
        .unwrap();
    assert_eq!(read["title"], "Demo");
    assert_eq!(read["files"][0]["path"], "index.html");
    assert_eq!(
        db.query_row("SELECT dirty FROM snapshot_owners", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let columns: Vec<String> = db
        .prepare("SELECT name FROM pragma_table_info('shared_records')")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(
        !columns
            .iter()
            .any(|c| matches!(c.as_str(), "canonical" | "title" | "files" | "entry"))
    );
    f.harness.dispose().await.unwrap();
}

#[tokio::test]
async fn maximum_shared_pages_bind_query_identity_and_never_fetch() {
    let directory = tempfile::tempdir().unwrap();
    let mut records = Vec::new();
    for n in 1..=66 {
        let mut s = super::tests::snapshot();
        s.nonce = [n; 16];
        s.title = "🦀".repeat(120);
        if n == 66 {
            s.files = (0..1000)
                .map(|i| super::codec::SnapshotFile {
                    path: format!("{i:04}{}.html", "x".repeat(119)),
                    blob_id: format!("{i:064x}"),
                    sha256: "44".repeat(32),
                    size: 0,
                })
                .collect();
            s.entry = s.files[0].path.clone();
        }
        records.push(event(n, &DomainRecord::Snapshot(s).encode().unwrap()));
    }
    let mut newest = super::tests::snapshot();
    newest.nonce = [67; 16];
    records.push(event(67, &DomainRecord::Snapshot(newest).encode().unwrap()));
    let mut f = start(
        directory.path(),
        records.clone(),
        Arc::new(Mutex::new(false)),
    )
    .await;
    for (n, r) in records.iter().take(66).enumerate() {
        assert!(f.log.stream().send(r.clone()).await);
        wait_call(&f, n + 1).await;
    }
    let contract = teamarness_package_contract::port_contract::compile_port_contracts(
        include_bytes!("../../../ports.json"),
    )
    .unwrap();
    let first = f.harness.request("snapshot.list", json!({})).await.unwrap();
    contract
        .validate(crate::CONTRACT, "snapshot.list", "response", &first)
        .unwrap();
    assert_eq!(first["snapshots"].as_array().unwrap().len(), 64);
    assert!(serde_json::to_vec(&first).unwrap().len() < 262144);
    let cursor = first["nextBefore"].clone();
    let next = f
        .harness
        .request("snapshot.list", json!({"before":cursor}))
        .await
        .unwrap();
    assert_eq!(next["highWater"], first["highWater"]);
    assert_eq!(next["snapshots"].as_array().unwrap().len(), 2);
    assert!(
        f.harness
            .request(
                "snapshot.list",
                json!({"before":cursor,"showArchived":true})
            )
            .await
            .is_err()
    );
    let before = f.blobs.recorded_calls().len();
    let mut offset = 0;
    let mut count = 0;
    loop {
        let page = f
            .harness
            .request(
                "snapshot.read",
                json!({"snapshotId":format!("{:064x}",66),"offset":offset}),
            )
            .await
            .unwrap();
        contract
            .validate(crate::CONTRACT, "snapshot.read", "response", &page)
            .unwrap();
        assert!(serde_json::to_vec(&page).unwrap().len() < 262144);
        count += page["files"].as_array().unwrap().len();
        if let Some(next) = page["nextOffset"].as_u64() {
            offset = next;
        } else {
            break;
        }
    }
    assert_eq!(count, 1000);
    assert_eq!(f.blobs.recorded_calls().len(), before);
    f.log.stream().send(records[66].clone()).await;
    wait_call(&f, 67).await;
    assert!(
        f.harness
            .request("snapshot.list", json!({"before":cursor}))
            .await
            .is_err()
    );
    let after = f.harness.request("snapshot.list", json!({})).await.unwrap();
    assert_ne!(after["highWater"], first["highWater"]);
    let mut changes = f
        .harness
        .subscribe("snapshots.changed", json!({}))
        .await
        .unwrap();
    f.log.stream().send(records[66].clone()).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), changes.next_event())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        f.harness.request("snapshot.list", json!({})).await.unwrap()["highWater"],
        after["highWater"]
    );
    changes.close().await;

    assert_eq!(
        f.harness
            .request("snapshot.preferences", json!({"showArchived":true}))
            .await
            .unwrap(),
        json!({"showArchived":true})
    );
    f.harness.dispose().await.unwrap();
    drop(f);
    let mut f = start(directory.path(), records, Arc::new(Mutex::new(false))).await;
    assert_eq!(
        f.harness
            .request("snapshot.preferences", json!({}))
            .await
            .unwrap(),
        json!({"showArchived":true})
    );
    f.harness.dispose().await.unwrap();
}

#[tokio::test]
async fn sealed_key_and_author_waits_retry_on_capability_invalidations_without_fetching() {
    let dir = tempfile::tempdir().unwrap();
    let r = event(
        1,
        &DomainRecord::Snapshot(super::tests::snapshot())
            .encode()
            .unwrap(),
    );
    let mut f = start(dir.path(), vec![r.clone()], Arc::new(Mutex::new(false))).await;
    let attempted = Arc::new(Notify::new());
    let wake = attempted.clone();
    let _ = f.log.clone().calls(move |_, _| {
        wake.notify_one();
        Ok(json!({"results":[{"status":"waiting_for_history_access"}]}))
    });
    let _=f.principals.clone().calls(|method,p|{if method=="current"{return Ok(json!({"workspaceId":"ab".repeat(16),"cursor":"0","principals":[]}));}Ok(json!({"authors":p["identities"].as_array().unwrap().iter().map(|id|json!({"identity":id,"status":"unknown","principalId":null,"kind":null})).collect::<Vec<_>>()}))});
    f.log.stream().send(r.clone()).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), attempted.notified())
        .await
        .unwrap();
    assert!(
        f.harness.request("snapshot.list", json!({})).await.unwrap()["snapshots"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(f.blobs.recorded_calls().is_empty());
    let ready = r.clone();
    let _=f.log.clone().calls(move |_,_|Ok(json!({"results":[{"status":"ready","recordId":ready["recordId"],"orderKey":ready["orderKey"],"author":ready["author"],"purpose":ready["purpose"],"signature":ready["signature"],"canonical":ready["canonical"]}]})));
    f.log
        .stream()
        .send(json!({"kind":"state","availability":"current","pendingRecordCount":"0"}))
        .await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while f.principals.recorded_calls().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(
        f.harness.request("snapshot.list", json!({})).await.unwrap()["snapshots"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(f.blobs.recorded_calls().is_empty());
    let _=f.principals.clone().calls(|method,p|{if method=="current"{return Ok(json!({"workspaceId":"ab".repeat(16),"cursor":"0","principals":[]}));}Ok(json!({"authors":p["identities"].as_array().unwrap().iter().map(|id|json!({"identity":id,"status":"resolved","principalId":"aa".repeat(32),"kind":"person"})).collect::<Vec<_>>()}))});
    f.principals.stream().opened().await;
    f.principals
        .stream()
        .send(json!({"workspaceId":"ab".repeat(16),"cursor":"1","principals":[]}))
        .await;
    wait_call(&f, 1).await;
    assert_eq!(
        f.harness.request("snapshot.list", json!({})).await.unwrap()["snapshots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    f.harness.dispose().await.unwrap();
}

#[tokio::test]
async fn one_failed_owner_does_not_block_an_unrelated_roots_background_work() {
    let dir = tempfile::tempdir().unwrap();
    let mut second = super::tests::snapshot();
    second.nonce = [2; 16];
    second.exhibit_id = "other".into();
    let records = vec![
        event(
            1,
            &DomainRecord::Snapshot(super::tests::snapshot())
                .encode()
                .unwrap(),
        ),
        event(2, &DomainRecord::Snapshot(second).encode().unwrap()),
    ];
    let mut f = start(dir.path(), records.clone(), Arc::new(Mutex::new(false))).await;
    let wake = f.called.clone();
    let _ = f.blobs.clone().calls(move |_, p| {
        wake.notify_one();
        if p["owner"] == format!("snapshot:{:064x}", 1) {
            Err(BackendError::new("storage_error", true, json!({})))
        } else {
            Ok(json!({}))
        }
    });
    for r in records {
        f.log.stream().send(r).await;
    }
    wait_call(&f, 3).await;
    assert!(
        f.blobs
            .recorded_calls()
            .iter()
            .any(|c| c.payload["owner"] == format!("snapshot:{:064x}", 2))
    );
    f.harness.dispose().await.unwrap();
}

#[tokio::test]
async fn removed_open_and_continuation_require_restore_and_passive_status_never_prefers() {
    let dir = tempfile::tempdir().unwrap();
    let r = event(
        1,
        &DomainRecord::Snapshot(super::tests::snapshot())
            .encode()
            .unwrap(),
    );
    let mut f = start(dir.path(), vec![r.clone()], Arc::new(Mutex::new(false))).await;
    f.log.stream().send(r).await;
    wait_call(&f, 1).await;
    let _=f.blobs.clone().calls(|method,p|match method {
        "status"=>Ok(json!({"blobs":p["blobs"].as_array().unwrap().iter().map(|b|json!({"blob":b,"state":"unavailable","reason":"no_peer"})).collect::<Vec<_>>()})),
        "retain"|"release"|"prefer_fetch"=>Ok(json!({})),other=>panic!("unexpected {other}"),
    });
    let id = format!("{:064x}", 1);
    let status = f
        .harness
        .request("snapshot.status", json!({"snapshotId":id}))
        .await
        .unwrap();
    assert_eq!(status["ready"], false);
    assert_eq!(status["states"][0]["state"], "unavailable");
    assert!(
        !f.blobs
            .recorded_calls()
            .iter()
            .any(|c| c.method == "prefer_fetch")
    );
    f.harness
        .request(
            "snapshot.remove",
            json!({"snapshotId":id,"operationId":"a".repeat(32)}),
        )
        .await
        .unwrap();
    let before = f.blobs.recorded_calls().len();
    for (name, payload) in [
        ("snapshot.open", json!({"snapshotId":id})),
        (
            "snapshot.continue",
            json!({"snapshotId":id,"exhibitId":"copy","expectedRevision":0,"operationId":"b".repeat(32)}),
        ),
    ] {
        assert_eq!(
            f.harness.request(name, payload).await.unwrap_err().code(),
            "exhibits.locally_removed"
        );
    }
    assert_eq!(f.blobs.recorded_calls().len(), before);
    let restored = f
        .harness
        .request(
            "snapshot.restore",
            json!({"snapshotId":id,"operationId":"c".repeat(32)}),
        )
        .await
        .unwrap();
    assert_eq!(restored["ready"], false);
    assert_eq!(restored["locallyRemoved"], false);
    let calls = f.blobs.recorded_calls();
    let preference = calls
        .iter()
        .position(|c| c.method == "prefer_fetch")
        .unwrap();
    assert_eq!(calls[preference - 1].method, "retain");
    f.harness.dispose().await.unwrap();
}

#[tokio::test]
async fn unrelated_owner_failure_cannot_block_an_explicit_retained_snapshot_action() {
    let dir = tempfile::tempdir().unwrap();
    let mut other = super::tests::snapshot();
    other.nonce = [2; 16];
    let records = vec![
        event(
            1,
            &DomainRecord::Snapshot(super::tests::snapshot())
                .encode()
                .unwrap(),
        ),
        event(2, &DomainRecord::Snapshot(other).encode().unwrap()),
    ];
    let mut f = start(dir.path(), records.clone(), Arc::new(Mutex::new(false))).await;
    for (n, r) in records.into_iter().enumerate() {
        f.log.stream().send(r).await;
        wait_call(&f, n + 1).await;
    }
    let db = rusqlite::Connection::open(dir.path().join("exhibits.sqlite3")).unwrap();
    db.execute(
        "UPDATE snapshot_owners SET dirty=1 WHERE snapshot_id=?1",
        [format!("{:064x}", 1)],
    )
    .unwrap();
    let _=f.blobs.clone().calls(|method,p|{
        if method=="retain" && p["owner"]==format!("snapshot:{:064x}",1){return Err(BackendError::new("storage_error",true,json!({})))}
        if method=="status" {return Ok(json!({"blobs":p["blobs"].as_array().unwrap().iter().map(|b|json!({"blob":b,"state":"unavailable","reason":"no_peer"})).collect::<Vec<_>>()}))}
        Ok(json!({}))
    });
    assert!(
        f.harness
            .request(
                "snapshot.restore",
                json!({"snapshotId":format!("{:064x}",2),"operationId":"d".repeat(32)})
            )
            .await
            .is_ok()
    );
    f.harness.dispose().await.unwrap();
}

#[tokio::test]
async fn an_opened_record_with_mismatched_metadata_is_not_projected() {
    let dir = tempfile::tempdir().unwrap();
    let r = event(
        1,
        &DomainRecord::Snapshot(super::tests::snapshot())
            .encode()
            .unwrap(),
    );
    let mut f = start(dir.path(), vec![r.clone()], Arc::new(Mutex::new(false))).await;
    let mismatched = r.clone();
    let _ = f.log.clone().calls(move |_, _| {
        Ok(json!({"results":[{"status":"ready","recordId":"ff".repeat(32),"orderKey":mismatched["orderKey"],"author":mismatched["author"],"purpose":mismatched["purpose"],"signature":mismatched["signature"],"canonical":mismatched["canonical"]}]}))
    });
    f.log.stream().send(r.clone()).await;
    // Refresh is sequential, so a second open of the same input means the first pass finished
    // without accepting it. An accepted input is cached and never opened again.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while f
            .log
            .recorded_calls()
            .iter()
            .filter(|c| c.method == "open")
            .count()
            < 2
        {
            f.log
                .stream()
                .send(json!({"kind":"state","availability":"current","pendingRecordCount":"0"}))
                .await;
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("a mismatched input stays unopened and is retried");
    assert!(
        f.harness.request("snapshot.list", json!({})).await.unwrap()["snapshots"]
            .as_array()
            .unwrap()
            .is_empty(),
        "a record whose opened metadata does not match is not authenticated"
    );
    assert!(f.blobs.recorded_calls().is_empty());
    let ready = r.clone();
    let _=f.log.clone().calls(move |_,_|Ok(json!({"results":[{"status":"ready","recordId":ready["recordId"],"orderKey":ready["orderKey"],"author":ready["author"],"purpose":ready["purpose"],"signature":ready["signature"],"canonical":ready["canonical"]}]})));
    f.log
        .stream()
        .send(json!({"kind":"state","availability":"current","pendingRecordCount":"0"}))
        .await;
    wait_call(&f, 1).await;
    assert_eq!(
        f.harness.request("snapshot.list", json!({})).await.unwrap()["snapshots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    f.harness.dispose().await.unwrap();
}
