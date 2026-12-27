//! Faults cross the SDK capability boundary; all Package transactions/files are real.
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use cloudless_package_sdk::{
    BackendError,
    testing::{Harness, HarnessBuilder, ScriptedCapability},
};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct Faults {
    reply_lost: bool,
    release: bool,
    put: bool,
    /// The Member who signs has no display name.
    unnamed: bool,
    /// The membership lookup fails.
    names_fail: bool,
}
struct Fixture {
    h: Harness,
    log: ScriptedCapability,
    blobs: ScriptedCapability,
    records: Arc<Mutex<Vec<Value>>>,
    faults: Arc<Mutex<Faults>>,
}
async fn start(
    dir: &std::path::Path,
    records: Arc<Mutex<Vec<Value>>>,
    faults: Arc<Mutex<Faults>>,
) -> Fixture {
    let rows = records.clone();
    let errors = faults.clone();
    let log=ScriptedCapability::new().calls(move|method,p|match method {
        "open"=>{let sealed=URL_SAFE_NO_PAD.decode(p["sealedRecords"][0].as_str().unwrap()).unwrap();let r=rows.lock().unwrap()[sealed[0] as usize-1].clone();Ok(json!({"results":[{"status":"ready","recordId":r["recordId"],"orderKey":r["orderKey"],"author":r["author"],"purpose":r["purpose"],"signature":r["signature"],"canonical":r["canonical"]}]}))},
        "append"=>{let mut rows=rows.lock().unwrap();let n=rows.len()+1;let r=json!({"kind":"record","cursor":format!("{n:050x}"),"recordId":format!("{n:064x}"),"orderKey":format!("{n:082x}"),"author":"11".repeat(32),"purpose":p["purpose"],"signature":"signature","canonical":p["canonical"],"sealedRecord":URL_SAFE_NO_PAD.encode([n as u8])});rows.push(r.clone());
            if errors.lock().unwrap().reply_lost{return Err(BackendError::new("outcome_unknown",false,json!({})).with_outcome_uncertain(true))}
            Ok(json!({"recordId":r["recordId"],"orderKey":r["orderKey"],"author":r["author"],"signature":r["signature"],"sealedRecord":r["sealedRecord"],"durability":"committed"}))},
        other=>panic!("unexpected log {other}"),
    });
    let errors = faults.clone();
    let blobs = ScriptedCapability::new().calls(move |method, p| {
        if method == "put" {
            if errors.lock().unwrap().put {
                return Err(BackendError::new("storage_error", true, json!({})));
            }
            return Ok(json!({"blobId":"77".repeat(32),"sha256":p["sha256"],"size":p["size"]}));
        }
        if method == "release" && errors.lock().unwrap().release {
            return Err(BackendError::new("storage_error", true, json!({})));
        }
        assert!(matches!(method, "release" | "retain"));
        Ok(json!({}))
    });
    let errors = faults.clone();
    let principals=ScriptedCapability::new().calls(move|method,p|{if method=="current"{let f=errors.lock().unwrap();if f.names_fail{return Err(BackendError::new("unavailable",true,json!({})))}return Ok(json!({"workspaceId":"ab".repeat(16),"cursor":"0","principals":[{"principalId":"aa".repeat(32),"kind":"person","stewardPrincipalId":null,"keys":["11".repeat(32)],"name":if f.unnamed{Value::Null}else{json!("Dana")},"fingerprint":"111111111111"}]}));}Ok(json!({"authors":p["identities"].as_array().unwrap().iter().map(|i|json!({"identity":i,"status":"resolved","principalId":"aa".repeat(32),"kind":"person"})).collect::<Vec<_>>()}))});
    let mut h = HarnessBuilder::new(crate::router().into_backend())
        .data_directory(dir)
        .installation(&"11".repeat(32), "Person")
        .capability_minor("cloudless.content-views", ScriptedCapability::new(), 1)
        .capability_minor(
            "cloudless.synchronization.immutable-record-log",
            log.clone(),
            1,
        )
        .capability_minor("cloudless.principals", principals, 1)
        .capability_minor("cloudless.synchronization.blobs", blobs.clone(), 1)
        .start()
        .await;
    h.activate().await.unwrap();
    log.stream().opened().await;
    Fixture {
        h,
        log,
        blobs,
        records,
        faults,
    }
}
async fn qualify(f: &Fixture, gap_free: bool) {
    let records = f.records.lock().unwrap().clone();
    for r in &records {
        assert!(f.log.stream().send(r.clone()).await);
    }
    assert!(f.log.stream().send(json!({"kind":"replay_end","cursor":format!("{:050x}",records.len()),"gapFree":gap_free})).await);
}
async fn draft(f: &mut Fixture) -> Value {
    let command = |name: &str, payload: Value| json!({"contract":crate::CONTRACT,"major":1,"minor":3,"port":name,"actor":{"kind":"person","identity":"11".repeat(32)},"request":payload});
    let file =
        f.h.request(
            "cloudless.port.command.v1",
            command("file.write", json!({"text":"selected"})),
        )
        .await
        .unwrap()["$cloudlessPortValue"]
            .clone();
    f.h.request("cloudless.port.command.v1",command("draft.update",json!({"exhibitId":"site","title":"Selected","entry":"index.html","files":[{"path":"index.html","sha256":file["sha256"]}],"expectedRevision":0}))).await.unwrap();
    let history =
        f.h.request("draft.history", json!({"exhibitId":"site"}))
            .await
            .unwrap();
    json!({"exhibitId":"site","incarnation":history["incarnation"],"revision":1,"operationId":"aa".repeat(16)})
}
async fn until(f: &mut Fixture, state: &str, error: Option<&str>) -> Value {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let status =
                f.h.request(
                    "snapshot.publication.status",
                    json!({"operationId":"aa".repeat(16)}),
                )
                .await
                .unwrap();
            if status["state"] == state && error.is_none_or(|e| status["errorCode"] == e) {
                return status;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("durable publication reaches expected state")
}

#[tokio::test]
async fn uncertain_append_waits_for_complete_replacement_replay_and_recovers_one_operation() {
    let dir = tempfile::tempdir().unwrap();
    let records = Arc::new(Mutex::new(vec![]));
    let faults = Arc::new(Mutex::new(Faults {
        reply_lost: true,
        ..Faults::default()
    }));
    let mut f = start(dir.path(), records.clone(), faults.clone()).await;
    let request = draft(&mut f).await;
    f.h.request("snapshot.publish", request.clone())
        .await
        .unwrap();
    let captured = until(&mut f, "ready", None).await;
    assert_eq!(captured["state"], "ready");
    assert!(
        records.lock().unwrap().is_empty(),
        "no qualified replay means no append"
    );
    qualify(&f, true).await;
    until(&mut f, "admitted", Some("outcome_unknown")).await;
    assert_eq!(
        f.h.request(
            "snapshot.publication.cancel",
            json!({"operationId":"aa".repeat(16)})
        )
        .await
        .unwrap_err()
        .code(),
        "exhibits.publication_pending"
    );
    assert_eq!(f.h.request("draft.delete",json!({"exhibitId":"site","incarnation":request["incarnation"],"expectedRevision":1,"operationId":"bb".repeat(16)})).await.unwrap_err().code(),"exhibits.publication_pending");
    f.h.request("snapshot.publish", request.clone())
        .await
        .unwrap();
    assert_eq!(records.lock().unwrap().len(), 1);
    let canonical = records.lock().unwrap()[0]["canonical"].clone();
    f.h.dispose().await.unwrap();
    drop(f);
    let mut f = start(dir.path(), records.clone(), faults).await;
    assert!(
        f.h.request("snapshot.publication.pending", json!({"exhibitId":"site"}))
            .await
            .unwrap()["publication"]
            .is_object(),
        "restart needs no remembered UI operation ID"
    );
    qualify(&f, true).await;
    until(&mut f, "complete", None).await;
    assert_eq!(records.lock().unwrap().len(), 1);
    assert_eq!(records.lock().unwrap()[0]["canonical"], canonical);
    assert!(
        f.blobs
            .recorded_calls()
            .iter()
            .any(|c| c.method == "retain")
    );
    assert!(
        f.blobs
            .recorded_calls()
            .iter()
            .any(|c| c.method == "release")
    );
    assert!(
        f.h.request("snapshot.publication.pending", json!({"exhibitId":"site"}))
            .await
            .unwrap()["publication"]
            .is_null()
    );
    f.h.dispose().await.unwrap();
}

#[tokio::test]
async fn absent_admitted_intent_is_not_retried_after_an_incomplete_replay() {
    let dir = tempfile::tempdir().unwrap();
    let records = Arc::new(Mutex::new(vec![]));
    let faults = Arc::new(Mutex::new(Faults {
        reply_lost: true,
        ..Faults::default()
    }));
    let mut f = start(dir.path(), records.clone(), faults.clone()).await;
    let request = draft(&mut f).await;
    f.h.request("snapshot.publish", request).await.unwrap();
    qualify(&f, true).await;
    until(&mut f, "admitted", Some("outcome_unknown")).await;
    f.h.dispose().await.unwrap();
    drop(f);
    // Model an append never committed: unlike lost-reply success, no replay input exists.
    records.lock().unwrap().clear();
    faults.lock().unwrap().reply_lost = false;
    let mut f = start(dir.path(), records.clone(), faults).await;
    qualify(&f, false).await;
    let status =
        f.h.request(
            "snapshot.publication.status",
            json!({"operationId":"aa".repeat(16)}),
        )
        .await
        .unwrap();
    assert_eq!(status["state"], "admitted");
    assert!(records.lock().unwrap().is_empty());
    // A new qualified session is required; recover restarts the real SDK replay session.
    f.h.dispose().await.unwrap();
    drop(f);
    let mut f = start(
        dir.path(),
        records.clone(),
        Arc::new(Mutex::new(Faults::default())),
    )
    .await;
    qualify(&f, true).await;
    until(&mut f, "committed", None).await;
    let r = records.lock().unwrap()[0].clone();
    f.log.stream().send(r).await;
    until(&mut f, "complete", None).await;
    assert_eq!(records.lock().unwrap().len(), 1);
    f.h.dispose().await.unwrap();
}

#[tokio::test]
async fn actual_transaction_failures_at_import_canonical_admission_projection_and_handoff_recover()
{
    for trigger in [
        "CREATE TRIGGER fault BEFORE INSERT ON publication_blobs BEGIN SELECT RAISE(ABORT,'import receipt');END;",
        "CREATE TRIGGER fault BEFORE UPDATE OF canonical ON command_intents WHEN NEW.canonical IS NOT NULL BEGIN SELECT RAISE(ABORT,'canonical');END;",
        "CREATE TRIGGER fault BEFORE UPDATE OF state ON command_intents WHEN NEW.state='admitted' BEGIN SELECT RAISE(ABORT,'admission');END;",
        "CREATE TRIGGER fault BEFORE INSERT ON snapshot_owners BEGIN SELECT RAISE(ABORT,'projection');END;",
        "CREATE TRIGGER fault BEFORE UPDATE OF state ON command_intents WHEN NEW.state='complete' BEGIN SELECT RAISE(ABORT,'handoff');END;",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let records = Arc::new(Mutex::new(vec![]));
        let faults = Arc::new(Mutex::new(Faults::default()));
        let mut f = start(dir.path(), records.clone(), faults.clone()).await;
        let request = draft(&mut f).await;
        let db = rusqlite::Connection::open(dir.path().join("exhibits.sqlite3")).unwrap();
        db.execute_batch(trigger).unwrap();
        f.h.request("snapshot.publish", request.clone())
            .await
            .unwrap();
        qualify(&f, true).await;
        if trigger.contains("projection") || trigger.contains("handoff") {
            until(&mut f, "committed", None).await;
            let r = records.lock().unwrap()[0].clone();
            f.log.stream().send(r).await;
        }
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let failed: bool = if trigger.contains("projection") {
                    db.query_row("SELECT count(*)=1 FROM shared_records", [], |r| r.get(0))
                        .unwrap()
                        && db
                            .query_row("SELECT count(*)=0 FROM snapshot_index", [], |r| r.get(0))
                            .unwrap()
                } else {
                    db.query_row(
                        "SELECT error_code IS NOT NULL FROM command_intents",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap()
                };
                if failed {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_ne!(
            f.h.request(
                "snapshot.publication.status",
                json!({"operationId":"aa".repeat(16)})
            )
            .await
            .unwrap()["state"],
            "complete"
        );
        let original: Option<Vec<u8>> = db
            .query_row("SELECT canonical FROM command_intents", [], |r| r.get(0))
            .unwrap();
        f.h.dispose().await.unwrap();
        drop(f);
        db.execute_batch("DROP TRIGGER fault").unwrap();
        let mut f = start(dir.path(), records.clone(), faults).await;
        qualify(&f, true).await;
        if records.lock().unwrap().is_empty() {
            until(&mut f, "committed", None).await;
        }
        let r = records.lock().unwrap()[0].clone();
        f.log.stream().send(r.clone()).await;
        until(&mut f, "complete", None).await;
        assert_eq!(records.lock().unwrap().len(), 1, "{trigger}");
        if let Some(original) = original {
            assert_eq!(
                URL_SAFE_NO_PAD
                    .decode(r["canonical"].as_str().unwrap())
                    .unwrap(),
                original
            );
        }
        assert_eq!(
            db.query_row("SELECT count(*) FROM operation_files", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        f.h.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn pre_intent_failure_has_no_effect_and_cancellation_releases_only_pre_admission_work() {
    let dir = tempfile::tempdir().unwrap();
    let records = Arc::new(Mutex::new(vec![]));
    let faults = Arc::new(Mutex::new(Faults {
        put: true,
        ..Faults::default()
    }));
    let mut f = start(dir.path(), records.clone(), faults.clone()).await;
    let request = draft(&mut f).await;
    let db = rusqlite::Connection::open(dir.path().join("exhibits.sqlite3")).unwrap();
    db.execute_batch("CREATE TRIGGER fault BEFORE INSERT ON command_intents BEGIN SELECT RAISE(ABORT,'capture');END;").unwrap();
    assert!(
        f.h.request("snapshot.publish", request.clone())
            .await
            .is_err()
    );
    assert!(f.blobs.recorded_calls().is_empty());
    assert!(records.lock().unwrap().is_empty());
    assert_eq!(
        db.query_row("SELECT count(*) FROM operation_files", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    db.execute_batch("DROP TRIGGER fault").unwrap();
    f.h.request("snapshot.publish", request.clone())
        .await
        .unwrap();
    until(&mut f, "captured", Some("storage_error")).await;
    let cancel =
        f.h.request(
            "snapshot.publication.cancel",
            json!({"operationId":"aa".repeat(16)}),
        )
        .await
        .unwrap();
    assert_eq!(cancel["state"], "cancelled");
    f.faults.lock().unwrap().put = false;
    qualify(&f, true).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let count: i64 = db
                .query_row("SELECT count(*) FROM operation_files", [], |r| r.get(0))
                .unwrap();
            if count == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(records.lock().unwrap().is_empty());
    assert!(
        f.blobs
            .recorded_calls()
            .iter()
            .any(|c| c.method == "release")
    );
    assert_eq!(
        f.h.request("snapshot.publish", request).await.unwrap()["state"],
        "cancelled"
    );
    f.h.dispose().await.unwrap();
}

#[tokio::test]
async fn failed_owner_handoff_keeps_operation_until_snapshot_owner_is_confirmed() {
    let dir = tempfile::tempdir().unwrap();
    let records = Arc::new(Mutex::new(vec![]));
    let faults = Arc::new(Mutex::new(Faults {
        release: true,
        ..Faults::default()
    }));
    let mut f = start(dir.path(), records.clone(), faults.clone()).await;
    let request = draft(&mut f).await;
    f.h.request("snapshot.publish", request).await.unwrap();
    qualify(&f, true).await;
    until(&mut f, "committed", None).await;
    let r = records.lock().unwrap()[0].clone();
    f.log.stream().send(r).await;
    until(&mut f, "committed", Some("storage_error")).await;
    let calls = f.blobs.recorded_calls();
    let retain = calls.iter().position(|c| c.method == "retain").unwrap();
    let release = calls.iter().position(|c| c.method == "release").unwrap();
    assert!(retain < release);
    let db = rusqlite::Connection::open(dir.path().join("exhibits.sqlite3")).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM operation_files", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    f.h.dispose().await.unwrap();
    drop(f);
    faults.lock().unwrap().release = false;
    let mut f = start(dir.path(), records.clone(), faults).await;
    qualify(&f, true).await;
    until(&mut f, "complete", None).await;
    assert_eq!(records.lock().unwrap().len(), 1);
    f.h.dispose().await.unwrap();
}

#[tokio::test]
async fn person_ui_history_and_snapshots_carry_names_times_and_sharing_state_but_ports_do_not() {
    let dir = tempfile::tempdir().unwrap();
    let records = Arc::new(Mutex::new(vec![]));
    let mut f = start(dir.path(), records.clone(), Arc::default()).await;
    let request = draft(&mut f).await;
    f.h.request("snapshot.publish", request).await.unwrap();
    qualify(&f, true).await;
    until(&mut f, "committed", None).await;
    let appended = records.lock().unwrap()[0].clone();
    f.log.stream().send(appended).await;
    until(&mut f, "complete", None).await;
    let ui = cloudless_package_contract::ui_contract::compile_ui_contract(include_bytes!(
        "../../../ui-contract.json"
    ))
    .unwrap();
    let history =
        f.h.request("draft.history", json!({"exhibitId":"site"}))
            .await
            .unwrap();
    ui.validate_response("draft.history", &history).unwrap();
    assert_eq!(history["revisions"][0]["updatedBy"]["name"], "Dana");
    assert_eq!(history["revisions"][0]["shared"], "shared");
    let list_first = f.h.request("snapshot.list", json!({})).await.unwrap();
    assert_eq!(
        history["revisions"][0]["snapshotId"],
        list_first["snapshots"][0]["snapshotId"]
    );
    let list = f.h.request("snapshot.list", json!({})).await.unwrap();
    ui.validate_response("snapshot.list", &list).unwrap();
    assert_eq!(list["snapshots"][0]["authorName"], "Dana");
    // The shared record carries the revision's edit time; the Port responses below do not.
    assert_eq!(
        list["snapshots"][0]["editedAt"],
        history["revisions"][0]["updatedAt"]
    );
    let read =
        f.h.request(
            "snapshot.read",
            json!({"snapshotId":list["snapshots"][0]["snapshotId"]}),
        )
        .await
        .unwrap();
    ui.validate_response("snapshot.read", &read).unwrap();
    assert_eq!(read["editedAt"], history["revisions"][0]["updatedAt"]);
    let port = f
        .h
        .request(
            "cloudless.port.query.v1",
            json!({"contract":crate::CONTRACT,"major":1,"minor":3,"port":"draft.history","actor":{"kind":"person","identity":"11".repeat(32)},"request":{"exhibitId":"site"}}),
        )
        .await
        .unwrap();
    let revision = &port["$cloudlessPortValue"]["revisions"][0];
    assert!(
        revision["updatedBy"].get("name").is_none() && revision.get("shared").is_none(),
        "{port}"
    );
    // The Port Snapshot list and read carry neither UI-only field; ports.json would refuse them.
    let snapshot_id = list["snapshots"][0]["snapshotId"].clone();
    for (name, request) in [
        ("snapshot.list", json!({})),
        ("snapshot.read", json!({"snapshotId":snapshot_id})),
    ] {
        let port = f
            .h
            .request(
                "cloudless.port.query.v1",
                json!({"contract":crate::CONTRACT,"major":1,"minor":3,"port":name,"actor":{"kind":"person","identity":"11".repeat(32)},"request":request}),
            )
            .await
            .unwrap();
        let value = &port["$cloudlessPortValue"];
        let summary = if name == "snapshot.list" {
            &value["snapshots"][0]
        } else {
            value
        };
        assert_eq!(summary["snapshotId"], snapshot_id, "{port}");
        assert!(
            summary.get("authorName").is_none() && summary.get("editedAt").is_none(),
            "{name}: {port}"
        );
    }
    f.h.dispose().await.unwrap();
}

/// A current Member without a name, or any author after a failed lookup, is not a former member.
#[tokio::test]
async fn person_ui_names_fall_back_to_fingerprints_for_unnamed_members_and_failed_lookups() {
    for (unnamed, names_fail) in [(true, false), (false, true)] {
        let dir = tempfile::tempdir().unwrap();
        let records = Arc::new(Mutex::new(vec![]));
        let faults = Arc::new(Mutex::new(Faults {
            unnamed,
            names_fail,
            ..Faults::default()
        }));
        let mut f = start(dir.path(), records.clone(), faults).await;
        let request = draft(&mut f).await;
        f.h.request("snapshot.publish", request).await.unwrap();
        qualify(&f, true).await;
        until(&mut f, "committed", None).await;
        let appended = records.lock().unwrap()[0].clone();
        f.log.stream().send(appended).await;
        until(&mut f, "complete", None).await;
        let expected = if unnamed {
            "Person · 111111111111"
        } else {
            "111111111111"
        };
        let history =
            f.h.request("draft.history", json!({"exhibitId":"site"}))
                .await
                .unwrap();
        assert_eq!(history["revisions"][0]["updatedBy"]["name"], expected);
        let list = f.h.request("snapshot.list", json!({})).await.unwrap();
        assert_eq!(list["snapshots"][0]["authorName"], expected, "{list}");
        f.h.dispose().await.unwrap();
    }
}

fn agent() -> Value {
    json!({"kind":"agent","principal":"22".repeat(32),"identity":"33".repeat(32)})
}
/// Calls one Port as `actor`, checking request and answer against `ports.json` as the Host does.
async fn port(
    f: &mut Fixture,
    name: &str,
    actor: &Value,
    request: Value,
) -> Result<Value, BackendError> {
    let contracts = cloudless_package_contract::port_contract::compile_port_contracts(
        include_bytes!("../../../ports.json"),
    )
    .unwrap();
    let kind = &contracts.contracts[0]
        .ports
        .iter()
        .find(|p| p.name == name)
        .unwrap()
        .kind;
    let operation = match serde_json::to_value(kind).unwrap().as_str().unwrap() {
        "command" => "cloudless.port.command.v1",
        _ => "cloudless.port.query.v1",
    };
    contracts
        .validate(crate::CONTRACT, name, "request", &request)
        .unwrap_or_else(|_| panic!("{name} request must match ports.json"));
    let answer = f
        .h
        .request(operation, json!({"contract":crate::CONTRACT,"major":1,"minor":4,"port":name,"actor":actor,"request":request}))
        .await?;
    let value = answer["$cloudlessPortValue"].clone();
    contracts
        .validate(crate::CONTRACT, name, "response", &value)
        .unwrap_or_else(|_| panic!("{name} response must match ports.json: {value}"));
    Ok(value)
}
async fn port_until(f: &mut Fixture, state: &str) -> Value {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let status = port(
                f,
                "snapshot.publication.status",
                &agent(),
                json!({"operationId":"aa".repeat(16)}),
            )
            .await
            .unwrap();
            if status["state"] == state {
                return status;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Port publication reaches expected state")
}

// A bound Agent shares through snapshot.publish; the Snapshot is the Installation Person's,
// exact retries keep one operation, and the publication queries see it through to completion.
#[tokio::test]
async fn agent_publishes_through_the_port_as_the_installation_person() {
    let dir = tempfile::tempdir().unwrap();
    let records = Arc::new(Mutex::new(vec![]));
    let mut f = start(dir.path(), records.clone(), Arc::default()).await;
    let request = draft(&mut f).await;
    let mut changes = f.h.subscribe("snapshots.changed", json!({})).await.unwrap();
    assert_eq!(
        port(
            &mut f,
            "snapshot.publication.pending",
            &agent(),
            json!({"exhibitId":"site"})
        )
        .await
        .unwrap(),
        json!({"publication":null})
    );
    let captured = port(&mut f, "snapshot.publish", &agent(), request.clone())
        .await
        .unwrap();
    assert_eq!(captured["operationId"], "aa".repeat(16));
    assert_eq!(captured["state"], "captured");
    tokio::time::timeout(std::time::Duration::from_secs(5), changes.next_event())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let retry = port(&mut f, "snapshot.publish", &agent(), request.clone())
        .await
        .unwrap();
    assert_eq!(retry["operationId"], "aa".repeat(16));
    let mut changed = request.clone();
    changed["revision"] = json!(2);
    assert_eq!(
        port(&mut f, "snapshot.publish", &agent(), changed)
            .await
            .unwrap_err()
            .code(),
        "exhibits.operation_conflict"
    );
    let mut second = request.clone();
    second["operationId"] = json!("bb".repeat(16));
    assert_eq!(
        port(&mut f, "snapshot.publish", &agent(), second)
            .await
            .unwrap_err()
            .code(),
        "exhibits.publication_pending",
        "one unresolved share per Exhibit"
    );
    let mut stale = request.clone();
    stale["operationId"] = json!("cc".repeat(16));
    stale["incarnation"] = json!("dd".repeat(16));
    stale["exhibitId"] = json!("other");
    assert!(
        port(&mut f, "snapshot.publish", &agent(), stale)
            .await
            .is_err(),
        "an unknown Draft is refused"
    );
    let pending = port(
        &mut f,
        "snapshot.publication.pending",
        &agent(),
        json!({"exhibitId":"site"}),
    )
    .await
    .unwrap();
    assert_eq!(pending["publication"]["operationId"], "aa".repeat(16));
    assert_eq!(
        port(
            &mut f,
            "snapshot.publication.status",
            &agent(),
            json!({"operationId":"ee".repeat(16)})
        )
        .await
        .unwrap_err()
        .code(),
        "exhibits.not_found"
    );
    qualify(&f, true).await;
    port_until(&mut f, "committed").await;
    let appended = records.lock().unwrap()[0].clone();
    f.log.stream().send(appended).await;
    let complete = port_until(&mut f, "complete").await;
    let append = f
        .log
        .recorded_calls()
        .into_iter()
        .find(|c| c.method == "append")
        .unwrap();
    assert!(
        append.payload.get("principal").is_none(),
        "signed by the Installation Person, not the Agent: {:?}",
        append.payload
    );
    let list = port(&mut f, "snapshot.list", &agent(), json!({}))
        .await
        .unwrap();
    assert_eq!(list["snapshots"][0]["snapshotId"], complete["recordId"]);
    assert_eq!(list["snapshots"][0]["author"], "11".repeat(32));
    assert_eq!(
        port(
            &mut f,
            "snapshot.publication.pending",
            &agent(),
            json!({"exhibitId":"site"})
        )
        .await
        .unwrap(),
        json!({"publication":null})
    );
    assert_eq!(
        port(
            &mut f,
            "snapshot.publication.cancel",
            &agent(),
            json!({"operationId":"aa".repeat(16)})
        )
        .await
        .unwrap_err()
        .code(),
        "exhibits.publication_pending",
        "completed work cannot be cancelled"
    );
    f.h.dispose().await.unwrap();
}

// Cancel through the Port releases pre-admission work, repeats safely, and a later exact
// publish retry answers cancelled.
#[tokio::test]
async fn agent_cancels_pre_admission_publication_through_the_port() {
    let dir = tempfile::tempdir().unwrap();
    let records = Arc::new(Mutex::new(vec![]));
    let faults = Arc::new(Mutex::new(Faults {
        put: true,
        ..Faults::default()
    }));
    let mut f = start(dir.path(), records.clone(), faults).await;
    let request = draft(&mut f).await;
    port(&mut f, "snapshot.publish", &agent(), request.clone())
        .await
        .unwrap();
    until(&mut f, "captured", Some("storage_error")).await;
    let cancel = json!({"operationId":"aa".repeat(16)});
    for _ in 0..2 {
        assert_eq!(
            port(
                &mut f,
                "snapshot.publication.cancel",
                &agent(),
                cancel.clone()
            )
            .await
            .unwrap()["state"],
            "cancelled"
        );
    }
    assert_eq!(
        port(&mut f, "snapshot.publish", &agent(), request)
            .await
            .unwrap()["state"],
        "cancelled"
    );
    assert!(records.lock().unwrap().is_empty());
    assert_eq!(
        port(
            &mut f,
            "snapshot.publication.pending",
            &agent(),
            json!({"exhibitId":"site"})
        )
        .await
        .unwrap(),
        json!({"publication":null})
    );
    f.h.dispose().await.unwrap();
}
