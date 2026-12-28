//! Source-current two-Installation publication, explicit fetch, authority and lifecycle.
#![cfg(unix)]
#[allow(dead_code)]
mod support;
use cloudless_package_host::{
    ContentViewToken, OpenUiMount, PackageHost, PackageHostCommand, PackageHostOutcome,
    PackageIdentity, PackageInstanceKey, PackageValue, ReadContent, UiMountId, WorkspaceId,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    str::FromStr,
    time::Duration,
};
use support::harness::{
    self, Addressing, ConversationClient, open_core, open_host, shutdown, workspace_root,
};
use support::tempfile;
const EXHIBITS: &str = "team.cloudless.exhibits";
const CONSUMER: &str = "team.cloudless.exhibits-fixture-consumer";
fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn write_executable(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

/// Stages the test-only Consumer from its manifest template, the way the packaged smoke does.
fn stage_consumer(application: &Path) {
    let source = workspace_root().join("tests/system/exhibits-consumer");
    let root = application.join(CONSUMER);
    let mut manifest: Value =
        serde_json::from_slice(&fs::read(source.join("cloudless.package.json")).unwrap()).unwrap();
    manifest["consumedPorts"][0]["minMinor"] = json!(3);
    manifest["consumedPorts"][0]["maxMinor"] = json!(3);
    let ports = manifest["consumedPorts"][0]["ports"]
        .as_array_mut()
        .unwrap();
    for (name, kind) in [
        ("draft.history", "query"),
        ("draft.restore", "command"),
        ("snapshot.list", "query"),
        ("snapshot.read", "query"),
        ("snapshot.status", "query"),
        ("snapshot.archive", "command"),
        ("snapshot.continue", "command"),
        ("snapshot.remove", "command"),
        ("snapshot.restore", "command"),
    ] {
        ports.push(json!({"name":name,"kind":kind}));
    }
    let backend = fs::read(env!("CARGO_BIN_EXE_exhibits-port-consumer-under-test")).unwrap();
    manifest["backends"][0]["target"] = json!(cloudless_package_host::NATIVE_BACKEND_TARGET);
    write_executable(
        &root.join(manifest["backends"][0]["path"].as_str().unwrap()),
        &backend,
    );
    manifest["backends"][0]["size"] = json!(backend.len());
    manifest["backends"][0]["sha256"] = json!(digest(&backend));
    let ui = fs::read(source.join("ui/index.js")).unwrap();
    fs::create_dir_all(root.join("ui")).unwrap();
    fs::write(root.join("ui/index.js"), &ui).unwrap();
    manifest["ui"]["entrypoint"]["size"] = json!(ui.len());
    manifest["ui"]["entrypoint"]["sha256"] = json!(digest(&ui));
    let contract = fs::read(source.join("ui-contract.json")).unwrap();
    fs::write(root.join("ui-contract.json"), &contract).unwrap();
    manifest["ui"]["contract"]["sha256"] = json!(digest(&contract));
    fs::write(
        root.join("cloudless.package.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
}

fn stage_application(root: &Path) -> PathBuf {
    let application = root.join("application");
    harness::stage_exhibits(&application);
    stage_consumer(&application);
    fs::write(
        application.join("application-packages.v1.json"),
        serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "packages": [{"directory": EXHIBITS}, {"directory": CONSUMER}]
        }))
        .unwrap(),
    )
    .unwrap();
    application
}

fn key(identity: &str, workspace: &str) -> PackageInstanceKey {
    PackageInstanceKey::new(
        PackageIdentity::from_str(identity).unwrap(),
        WorkspaceId::new(workspace.to_owned()).unwrap(),
    )
}

/// Opens a UI mount and returns it with whether the Host lets it nest content frames.
async fn mount(host: &PackageHost, key: &PackageInstanceKey) -> (UiMountId, bool) {
    match host
        .execute(PackageHostCommand::OpenUiMount(OpenUiMount::main(
            key.clone(),
        )))
        .await
        .unwrap()
    {
        PackageHostOutcome::UiMountOpened { mount, loader, .. } => (mount, loader.nested_content),
        outcome => panic!("unexpected mount outcome: {outcome:?}"),
    }
}

fn json_of(value: &PackageValue) -> Value {
    serde_json::to_value(value).unwrap()
}

fn object(value: Value) -> PackageValue {
    serde_json::from_value(value).unwrap()
}

async fn ui(client: &ConversationClient<'_>, operation: &str, payload: Value) -> Value {
    let id = operation.replace('.', "-");
    json_of(&client.request(&id, operation, object(payload)).await)
}

async fn read_content(host: &PackageHost, token: &str, path: &str) -> (Vec<u8>, String) {
    match host
        .execute(PackageHostCommand::ReadContent(ReadContent {
            token: ContentViewToken::new(token).unwrap(),
            path: path.to_owned(),
        }))
        .await
        .unwrap()
    {
        PackageHostOutcome::Content { bytes, media_type } => (bytes, media_type),
        outcome => panic!("unexpected content outcome: {outcome:?}"),
    }
}

async fn port(c: &ConversationClient<'_>, name: &str, kind: &str, payload: Value) -> Value {
    ui(
        c,
        "port.call",
        json!({"operation":name,"kind":kind,"payload":payload}),
    )
    .await
}
async fn good(c: &ConversationClient<'_>, name: &str, kind: &str, payload: Value) -> Value {
    let r = port(c, name, kind, payload).await;
    assert_eq!(r["ok"], true, "{name}: {r}");
    r["value"].clone()
}
async fn wait_snapshot(c: &ConversationClient<'_>, id: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let page = ui(c, "snapshot.list", json!({"showArchived":true})).await;
            if let Some(s) = page["snapshots"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["snapshotId"] == id)
            {
                return s.clone();
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("shared projection converges")
}
async fn share(c: &ConversationClient<'_>, exhibit: &str, revision: u64, op: u128) -> String {
    let history = ui(c, "draft.history", json!({"exhibitId":exhibit})).await;
    let r=ui(c,"snapshot.publish",json!({"exhibitId":exhibit,"incarnation":history["incarnation"],"revision":revision,"operationId":format!("{op:032x}")})).await;
    assert!(r["state"].is_string());
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let status = ui(
                c,
                "snapshot.publication.status",
                json!({"operationId":format!("{op:032x}")}),
            )
            .await;
            if status["state"] == "complete" {
                return status["recordId"].as_str().unwrap().to_owned();
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("publication resolves after durable owner handoff")
}
async fn opened(c: &ConversationClient<'_>, id: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let r = ui(c, "snapshot.open", json!({"snapshotId":id})).await;
            if r["url"].is_string() {
                return r;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("explicit retained-owner open obtains verified content")
}
fn token(open: &Value) -> &str {
    open["url"]
        .as_str()
        .unwrap()
        .strip_prefix("cloudless-content://localhost/")
        .unwrap()
        .split_once('/')
        .unwrap()
        .0
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn selected_revision_is_private_until_person_ui_share_then_immutable_and_continuable() {
    let root = tempfile::tempdir().unwrap();
    let application = stage_application(root.path());
    let a = open_core(Addressing::Loopback, &root.path().join("a")).await;
    let workspace = a.create_workspace("Sharing lifecycle").unwrap().id();
    let b = open_core(Addressing::Loopback, &root.path().join("b")).await;
    b.join_workspace(&harness::create_invitation(&a, workspace).await)
        .await
        .unwrap();
    harness::introduce(Addressing::Loopback, &[&a, &b]);
    let ha = open_host(&application, root.path().join("ha"), a.clone()).await;
    let hb = open_host(&application, root.path().join("hb"), b.clone()).await;
    let (am, _) = mount(&ha, &key(EXHIBITS, &workspace.to_string())).await;
    let (bm, _) = mount(&hb, &key(EXHIBITS, &workspace.to_string())).await;
    let (cm, _) = mount(&ha, &key(CONSUMER, &workspace.to_string())).await;
    let (dm, _) = mount(&hb, &key(CONSUMER, &workspace.to_string())).await;
    let ca = ConversationClient {
        host: &ha,
        mount: &am,
    };
    let cb = ConversationClient {
        host: &hb,
        mount: &bm,
    };
    let consumer = ConversationClient {
        host: &ha,
        mount: &cm,
    };
    let peer = ConversationClient {
        host: &hb,
        mount: &dm,
    };
    ui(
        &consumer,
        "fixture.publish",
        json!({"fixture":"revision-1","exhibitId":"site"}),
    )
    .await;
    ui(
        &consumer,
        "fixture.publish",
        json!({"fixture":"revision-2","exhibitId":"site"}),
    )
    .await;
    let h = ui(&ca, "draft.history", json!({"exhibitId":"site"})).await;
    ui(&ca,"draft.restore",json!({"exhibitId":"site","incarnation":h["incarnation"],"sourceRevision":1,"expectedRevision":2,"operationId":format!("{:032x}",10)})).await;
    assert!(
        ui(&cb, "snapshot.list", json!({})).await["snapshots"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        ui(&cb, "exhibit.list", json!({})).await["exhibits"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        records(&a, workspace).is_empty(),
        "all Draft/revision writes are private"
    );
    let id = share(&ca, "site", 1, 11).await;
    let same = share(&ca, "site", 1, 11).await;
    assert_eq!(id, same);
    wait_snapshot(&cb, &id).await;
    let remote = opened(&cb, &id).await;
    let fixture = cloudless_system_tests::exhibit_fixtures::fixture("revision-1").unwrap();
    for (path, bytes) in &fixture {
        assert_eq!(read_content(&hb, token(&remote), path).await.0, *bytes);
    }
    ui(
        &consumer,
        "fixture.publish",
        json!({"fixture":"revision-2","exhibitId":"site"}),
    )
    .await;
    assert_eq!(
        read_content(&hb, token(&remote), "index.html").await.0,
        *fixture.iter().find(|(p, _)| *p == "index.html").unwrap().1
    );
    // This 1.3 consumer declares no publication Port, so none is granted, regardless of UI authority.
    let denied = port(&consumer, "snapshot.publish", "command", json!({})).await;
    assert_eq!(denied["ok"], false);
    assert_eq!(denied["code"], "ungranted_port");
    for (n, archived) in [(12, true), (13, false), (14, true)] {
        let request =
            json!({"snapshotId":id,"archived":archived,"operationId":format!("{n:032x}")});
        let first = good(&consumer, "snapshot.archive", "command", request.clone()).await;
        good(&consumer, "snapshot.archive", "command", request).await;
        assert!(first["operationId"].is_string());
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if wait_snapshot(&cb, &id).await["archived"] == archived {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }
    assert_eq!(
        records(&a, workspace)
            .iter()
            .filter(|r| r.purpose() == "exhibit.snapshot.archive")
            .count(),
        3,
        "real Core dedup keeps retries, not deliberate repeat actions"
    );
    assert!(
        ui(&cb, "snapshot.list", json!({})).await["snapshots"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let cont = json!({"snapshotId":id,"exhibitId":"private-copy","expectedRevision":0,"operationId":format!("{:032x}",15)});
    assert_eq!(
        good(&peer, "snapshot.continue", "command", cont.clone()).await["revision"],
        1
    );
    assert_eq!(
        good(&peer, "snapshot.continue", "command", cont).await["revision"],
        1
    );
    let copied = ui(&cb, "exhibit.open", json!({"exhibitId":"private-copy"})).await;
    assert_eq!(
        read_content(&hb, token(&copied), "index.html").await.0,
        read_content(&hb, token(&remote), "index.html").await.0
    );
    good(
        &peer,
        "snapshot.remove",
        "command",
        json!({"snapshotId":id,"operationId":format!("{:032x}",16)}),
    )
    .await;
    assert!(
        hb.execute(PackageHostCommand::ReadContent(ReadContent {
            token: ContentViewToken::new(token(&remote)).unwrap(),
            path: "index.html".into()
        }))
        .await
        .is_err(),
        "remove closes only Snapshot views"
    );
    assert!(
        !read_content(&hb, token(&copied), "index.html")
            .await
            .0
            .is_empty(),
        "local plaintext survives ciphertext removal"
    );
    let denied=port(&peer,"snapshot.continue","command",json!({"snapshotId":id,"exhibitId":"removed-copy","expectedRevision":0,"operationId":format!("{:032x}",17)})).await;
    assert_eq!(denied["code"], "exhibits.locally_removed");
    good(
        &peer,
        "snapshot.restore",
        "command",
        json!({"snapshotId":id,"operationId":format!("{:032x}",18)}),
    )
    .await;
    let restored = opened(&cb, &id).await;
    assert!(
        !read_content(&hb, token(&restored), "index.html")
            .await
            .0
            .is_empty()
    );
    // Bound Agent authority is independent of publication: enable, revise/restore/continue/archive.
    let agent = a.add_agent(workspace, "Archivist").unwrap();
    ui(&consumer, "agent.bind", json!({})).await;
    ui(&consumer, "ports.enable", json!({})).await;
    let changed = ui(
        &consumer,
        "fixture.publish",
        json!({"fixture":"revision-1","exhibitId":"agent-private"}),
    )
    .await;
    assert_eq!(changed["revision"], 1);
    good(&consumer,"snapshot.continue","command",json!({"snapshotId":id,"exhibitId":"agent-copy","expectedRevision":0,"operationId":format!("{:032x}",19)})).await;
    good(
        &consumer,
        "snapshot.archive",
        "command",
        json!({"snapshotId":id,"archived":false,"operationId":format!("{:032x}",20)}),
    )
    .await;
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if wait_snapshot(&ca, &id).await["archived"] == false {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let agent_history = good(
        &consumer,
        "draft.history",
        "query",
        json!({"exhibitId":"agent-private"}),
    )
    .await;
    assert_eq!(good(&consumer,"draft.restore","command",json!({"exhibitId":"agent-private","incarnation":agent_history["incarnation"],"sourceRevision":1,"expectedRevision":1,"operationId":format!("{:032x}",21)})).await["revision"],2);
    let agent_key = a.principal(workspace, agent).unwrap().unwrap().keys()[0];
    assert_eq!(
        good(
            &consumer,
            "exhibit.read",
            "query",
            json!({"exhibitId":"agent-private"})
        )
        .await["updatedBy"]["identity"],
        agent_key.to_string()
    );
    assert!(
        records(&a, workspace)
            .iter()
            .any(|r| r.purpose() == "exhibit.snapshot.archive" && r.author() == agent_key)
    );
    assert_eq!(
        port(&consumer, "snapshot.publish", "command", json!({})).await["ok"],
        false
    );
    shutdown(hb).await;
    shutdown(ha).await;
    b.shutdown().await.unwrap();
    a.shutdown().await.unwrap();
}

fn records(
    core: &cloudless_core::CoreRuntime,
    workspace: cloudless_core::WorkspaceId,
) -> Vec<cloudless_core::RecordEvent> {
    core.subscribe_records(workspace, EXHIBITS, None)
        .unwrap()
        .next_page(256)
        .unwrap()
        .events
}

async fn wait_status(
    c: &ConversationClient<'_>,
    core: &cloudless_core::CoreRuntime,
    w: cloudless_core::WorkspaceId,
    id: &str,
    state: &str,
) -> Value {
    let began = std::time::Instant::now();
    let mut last = Value::Null;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let mut changed = core.subscribe_blob_status(w, EXHIBITS).unwrap();
            let status = ui(c, "snapshot.status", json!({"snapshotId":id})).await;
            last = status["states"].clone();
            if status["states"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["state"] == state)
            {
                return status;
            }
            changed.changed().await.unwrap();
        }
    })
    .await
    .unwrap_or_else(|e| {
        panic!(
            "explicit demand expected={state} elapsed={:?} last={last}: {e}",
            began.elapsed()
        )
    })
}
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn large_projection_is_passive_removed_demand_stays_released_and_later_holder_recovers() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let root = tempfile::tempdir().unwrap();
    let application = stage_application(root.path());
    let a = open_core(Addressing::Loopback, &root.path().join("a")).await;
    let workspace = a.create_workspace("Explicit content demand").unwrap().id();
    let b = open_core(Addressing::Loopback, &root.path().join("b")).await;
    b.join_workspace(&harness::create_invitation(&a, workspace).await)
        .await
        .unwrap();
    harness::introduce(Addressing::Loopback, &[&a, &b]);
    let ha = open_host(&application, root.path().join("ha"), a.clone()).await;
    let hb = open_host(&application, root.path().join("hb"), b.clone()).await;
    let (am, _) = mount(&ha, &key(EXHIBITS, &workspace.to_string())).await;
    let (bm, _) = mount(&hb, &key(EXHIBITS, &workspace.to_string())).await;
    let (cm, _) = mount(&ha, &key(CONSUMER, &workspace.to_string())).await;
    let (dm, _) = mount(&hb, &key(CONSUMER, &workspace.to_string())).await;
    let ca = ConversationClient {
        host: &ha,
        mount: &am,
    };
    let cb = ConversationClient {
        host: &hb,
        mount: &bm,
    };
    let consumer = ConversationClient {
        host: &ha,
        mount: &cm,
    };
    let peer = ConversationClient {
        host: &hb,
        mount: &dm,
    };
    let bytes = vec![0x5a; 8 * 1024 * 1024 + 1];
    let sha = digest(&bytes);
    let chunks = bytes.len().div_ceil(131072);
    for (n, data) in bytes.chunks(131072).enumerate() {
        good(&consumer,"file.put","command",json!({"sha256":sha,"size":bytes.len(),"chunkIndex":n,"chunkCount":chunks,"data":STANDARD.encode(data)})).await;
    }
    good(&consumer,"draft.update","command",json!({"exhibitId":"large","title":"Large","entry":"index.html","files":[{"path":"index.html","sha256":sha}],"expectedRevision":0})).await;
    let id = share(&ca, "large", 1, 100).await;
    wait_snapshot(&cb, &id).await;
    let manifest = ui(&cb, "snapshot.read", json!({"snapshotId":id})).await;
    let blob = manifest["files"][0]["blobId"].as_str().unwrap();
    let passive = ui(&cb, "snapshot.status", json!({"snapshotId":id})).await;
    assert_eq!(
        passive["states"][0]["state"], "absent",
        "over-8-MiB projection/read/status creates no background/foreground fetch"
    );
    let view = opened(&cb, &id).await;
    assert_eq!(read_content(&hb, token(&view), "index.html").await.0, bytes);
    // The only holder goes offline, but retains durable bytes for a later return.
    shutdown(ha).await;
    a.shutdown().await.unwrap();
    drop(a);
    good(
        &peer,
        "snapshot.remove",
        "command",
        json!({"snapshotId":id,"operationId":format!("{:032x}",101)}),
    )
    .await;
    assert_eq!(
        ui(&cb, "snapshot.status", json!({"snapshotId":id})).await["states"][0]["state"],
        "absent"
    );
    let descriptor = cloudless_core::BlobDescriptor {
        id: blob.parse().unwrap(),
        sha256: Sha256::digest(&bytes).into(),
        size: bytes.len() as u64,
    };
    assert!(
        b.prefer_blob_fetch(workspace, EXHIBITS, &format!("snapshot:{id}"))
            .await
            .is_err(),
        "late preference cannot recreate a released owner"
    );
    assert_eq!(
        b.blob_status(workspace, EXHIBITS, vec![descriptor])
            .await
            .unwrap()[0]
            .state,
        cloudless_core::BlobState::Absent
    );
    let immediate = good(
        &peer,
        "snapshot.restore",
        "command",
        json!({"snapshotId":id,"operationId":format!("{:032x}",102)}),
    )
    .await;
    assert_eq!(immediate["ready"], false);
    assert!(
        matches!(
            immediate["states"][0]["state"].as_str(),
            Some("queued" | "fetching" | "unavailable")
        ),
        "Restore during failure detection honestly remains pending, or reports a completed no-holder pass: {immediate}"
    );
    let unavailable = wait_status(&cb, &b, workspace, &id, "unavailable").await;
    assert_eq!(unavailable["ready"], false);
    assert_eq!(unavailable["states"][0]["reason"], "no_peer");
    let a = open_core(Addressing::Loopback, &root.path().join("a")).await;
    harness::introduce(Addressing::Loopback, &[&a, &b]);
    let ha = open_host(&application, root.path().join("ha"), a.clone()).await;
    wait_status(&cb, &b, workspace, &id, "present").await;
    let view = opened(&cb, &id).await;
    assert_eq!(read_content(&hb, token(&view), "index.html").await.0, bytes);
    let envelope = fs::read_dir(root.path().join("b/blobs"))
        .unwrap()
        .map(|p| p.unwrap().path())
        .find(|p| p.file_name().unwrap().to_string_lossy().ends_with(blob))
        .unwrap();
    let mut sealed = fs::read(&envelope).unwrap();
    sealed[100] ^= 1;
    fs::write(envelope, sealed).unwrap();
    let failed = ui(&cb, "snapshot.status", json!({"snapshotId":id})).await;
    assert_eq!(failed["states"][0]["state"], "failed");
    assert_eq!(failed["states"][0]["reason"], "integrity");
    assert_eq!(failed["ready"], false);
    shutdown(ha).await;
    shutdown(hb).await;
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn concurrent_children_and_first_roots_preserve_every_result_and_rename_starts_new_root() {
    let root = tempfile::tempdir().unwrap();
    let application = stage_application(root.path());
    let a = open_core(Addressing::Loopback, &root.path().join("a")).await;
    let w = a.create_workspace("Concurrent history").unwrap().id();
    let b = open_core(Addressing::Loopback, &root.path().join("b")).await;
    b.join_workspace(&harness::create_invitation(&a, w).await)
        .await
        .unwrap();
    harness::introduce(Addressing::Loopback, &[&a, &b]);
    let ha = open_host(&application, root.path().join("ha"), a.clone()).await;
    let hb = open_host(&application, root.path().join("hb"), b.clone()).await;
    let (am, _) = mount(&ha, &key(EXHIBITS, &w.to_string())).await;
    let (bm, _) = mount(&hb, &key(EXHIBITS, &w.to_string())).await;
    let (cm, _) = mount(&ha, &key(CONSUMER, &w.to_string())).await;
    let (dm, _) = mount(&hb, &key(CONSUMER, &w.to_string())).await;
    let ca = ConversationClient {
        host: &ha,
        mount: &am,
    };
    let cb = ConversationClient {
        host: &hb,
        mount: &bm,
    };
    let consumer = ConversationClient {
        host: &ha,
        mount: &cm,
    };
    let peer = ConversationClient {
        host: &hb,
        mount: &dm,
    };
    ui(
        &consumer,
        "fixture.publish",
        json!({"fixture":"revision-1","exhibitId":"site"}),
    )
    .await;
    let base = share(&ca, "site", 1, 200).await;
    wait_snapshot(&cb, &base).await;
    opened(&cb, &base).await;
    let h = ui(&ca, "draft.history", json!({"exhibitId":"site"})).await;
    good(&consumer,"snapshot.continue","command",json!({"snapshotId":base,"exhibitId":"site","incarnation":h["incarnation"],"expectedRevision":1,"operationId":format!("{:032x}",201)})).await;
    good(&peer,"snapshot.continue","command",json!({"snapshotId":base,"exhibitId":"site","expectedRevision":0,"operationId":format!("{:032x}",202)})).await;
    let (one, two) = tokio::join!(share(&ca, "site", 2, 203), share(&cb, "site", 1, 204));
    assert_ne!(one, two);
    for c in [&ca, &cb] {
        for id in [&base, &one, &two] {
            wait_snapshot(c, id).await;
        }
        let page = ui(c, "snapshot.list", json!({"exhibitId":"site"})).await;
        let rows = page["snapshots"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert!(
            rows.iter()
                .all(|r| r["rootId"] == base && r["conflict"] == false)
        );
        assert_eq!(
            rows.iter().filter(|r| r["defaultVisible"] == true).count(),
            1
        );
    }
    assert_eq!(
        wait_snapshot(&ca, &one).await["defaultVisible"],
        wait_snapshot(&cb, &one).await["defaultVisible"]
    );
    for c in [&consumer, &peer] {
        ui(
            c,
            "fixture.publish",
            json!({"fixture":"revision-1","exhibitId":"conflict"}),
        )
        .await;
    }
    let (first, second) = tokio::join!(
        share(&ca, "conflict", 1, 205),
        share(&cb, "conflict", 1, 206)
    );
    wait_snapshot(&ca, &second).await;
    wait_snapshot(&cb, &first).await;
    for id in [&first, &second] {
        assert_eq!(wait_snapshot(&ca, id).await["conflict"], true);
    }
    good(
        &consumer,
        "snapshot.archive",
        "command",
        json!({"snapshotId":first,"archived":true,"operationId":format!("{:032x}",207)}),
    )
    .await;
    good(&peer,"snapshot.continue","command",json!({"snapshotId":first,"exhibitId":"renamed","expectedRevision":0,"operationId":format!("{:032x}",208)})).await;
    let renamed = share(&cb, "renamed", 1, 209).await;
    let s = wait_snapshot(&ca, &renamed).await;
    assert_eq!(s["rootId"], renamed);
    assert_eq!(s["conflict"], false);
    let old = ui(&cb, "snapshot.read", json!({"snapshotId":first})).await;
    let renamed_manifest = ui(&cb, "snapshot.read", json!({"snapshotId":renamed})).await;
    assert_eq!(
        old["files"], renamed_manifest["files"],
        "continuation reuses genuinely fetched verified Core blobs under the new Snapshot owner"
    );
    assert_eq!(wait_snapshot(&ca, &first).await["conflict"], true);
    let h = ui(&cb, "draft.history", json!({"exhibitId":"conflict"})).await;
    good(&peer,"snapshot.continue","command",json!({"snapshotId":second,"exhibitId":"conflict","incarnation":h["incarnation"],"expectedRevision":1,"operationId":format!("{:032x}",210)})).await;
    assert!(cb.request_fails("conflicted-share","snapshot.publish",object(json!({"exhibitId":"conflict","incarnation":h["incarnation"],"revision":2,"operationId":format!("{:032x}",211)}))).await,"conflicted continuation must be renamed, not silently choose a root");
    shutdown(hb).await;
    shutdown(ha).await;
    b.shutdown().await.unwrap();
    a.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn real_backend_replacement_recovers_a_durable_capture_during_an_inflight_core_import() {
    let root = tempfile::tempdir().unwrap();
    let application = stage_application(root.path());
    let core = open_core(Addressing::Loopback, &root.path().join("core")).await;
    let w = core.create_workspace("Recover publication").unwrap().id();
    let host = open_host(&application, root.path().join("host"), core.clone()).await;
    let (mount_id, _) = mount(&host, &key(EXHIBITS, &w.to_string())).await;
    let (consumer_mount, _) = mount(&host, &key(CONSUMER, &w.to_string())).await;
    let client = ConversationClient {
        host: &host,
        mount: &mount_id,
    };
    let consumer = ConversationClient {
        host: &host,
        mount: &consumer_mount,
    };
    ui(
        &consumer,
        "fixture.publish",
        json!({"fixture":"revision-1","exhibitId":"site"}),
    )
    .await;
    let h = ui(&client, "draft.history", json!({"exhibitId":"site"})).await;
    let (entered, resume) = core.pause_blob_receive_for_tests();
    let request = json!({"exhibitId":"site","incarnation":h["incarnation"],"revision":1,"operationId":format!("{:032x}",300)});
    ui(&client, "snapshot.publish", request.clone()).await;
    tokio::task::spawn_blocking(move || {
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("real Host import reaches actual Core filesystem work")
    })
    .await
    .unwrap();
    assert!(records(&core, w).is_empty());
    let retiring = tokio::spawn(shutdown(host.clone()));
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if serde_json::to_value(host.snapshot().await.state).unwrap() == "shutting_down" {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Host retirement begins while its admitted import is paused");
    assert!(
        records(&core, w).is_empty(),
        "retirement precedes append admission"
    );
    // Release the owned blocking import; replacement activation starts only after retirement.
    resume.send(()).unwrap();
    retiring.await.unwrap();
    let host = open_host(&application, root.path().join("host"), core.clone()).await;
    let (mount_id, _) = mount(&host, &key(EXHIBITS, &w.to_string())).await;
    let client = ConversationClient {
        host: &host,
        mount: &mount_id,
    };
    let id = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let status = ui(
                &client,
                "snapshot.publication.status",
                json!({"operationId":format!("{:032x}",300)}),
            )
            .await;
            if status["state"] == "complete" {
                break status["recordId"].as_str().unwrap().to_owned();
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("replacement replays and finishes one persisted operation");
    assert_eq!(
        ui(&client, "snapshot.publish", request).await["recordId"],
        id
    );
    assert_eq!(records(&core, w).len(), 1);
    let view = opened(&client, &id).await;
    assert!(
        !read_content(&host, token(&view), "index.html")
            .await
            .0
            .is_empty()
    );
    shutdown(host).await;
    core.shutdown().await.unwrap();
}
