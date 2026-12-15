//! Neutral Package exercises the actual grant adapter, not an Exhibits identity branch.
mod common;
use cloudless_package_host::{
    ContentViewToken, OpenUiMount, PackageHost, PackageHostCommand as Command,
    PackageHostOutcome as Outcome, PackageValue, ReadContent, UiMountId, UiRequest, UiRequestId,
};
use serde_json::{Value, json};
use sha2::Digest as _;
const BLOBS: &str = "cloudless.synchronization.blobs";
const VIEWS: &str = "cloudless.content-views";
const PACKAGE: &str = "team.cloudless.fixture";
struct Opened {
    fixture: common::Fixture,
    host: PackageHost,
    mount: UiMountId,
    data: std::path::PathBuf,
    next: std::cell::Cell<u64>,
}
impl Opened {
    async fn new(minor: u16) -> Self {
        let fixture = common::Fixture::node_with_capabilities(&[("fixture", PACKAGE)], &[
            json!({"identity":BLOBS,"major":1,"minMinor":minor,"maxMinor":minor}),
            json!({"identity":VIEWS,"major":1,"minMinor":minor,"maxMinor":minor}),
            json!({"identity":"cloudless.principals","major":1,"minMinor":minor,"maxMinor":minor}),
        ]).await;
        let host = PackageHost::open(fixture.config.clone(), fixture.core.clone())
            .await
            .unwrap();
        let key = host.snapshot().await.instances[0].key.clone();
        let Outcome::UiMountOpened { mount, .. } = host
            .execute(Command::OpenUiMount(OpenUiMount::main(key)))
            .await
            .unwrap()
        else {
            panic!("mount")
        };
        let data = fixture
            ._private
            .join("packages/data/v1")
            .join(fixture.core.public_identity().to_string())
            .join(fixture.core.list_workspaces().unwrap()[0].id().to_string())
            .join(common::digest(PACKAGE.as_bytes()));
        Self {
            fixture,
            host,
            mount,
            data,
            next: std::cell::Cell::new(0),
        }
    }
    fn workspace(&self) -> cloudless_core::WorkspaceId {
        self.fixture.core.list_workspaces().unwrap()[0].id()
    }
    async fn call(&self, family: &str, method: &str, args: Value) -> Value {
        self.ui(
            "fixture.capability",
            json!({"capability":family,"method":method,"arguments":args}),
        )
        .await
    }
    async fn ui(&self, operation: &str, payload: Value) -> Value {
        let id = self.next.get();
        self.next.set(id + 1);
        let result = self
            .host
            .execute(Command::UiRequest(UiRequest {
                mount: self.mount.clone(),
                request: UiRequestId::new(format!("blob-{id}")).unwrap(),
                operation: operation.into(),
                payload: serde_json::from_value::<PackageValue>(payload).unwrap(),
            }))
            .await
            .unwrap();
        let Outcome::UiResponse { payload } = result else {
            panic!("response")
        };
        let value = serde_json::to_value(payload).unwrap();
        value.get("result").cloned().unwrap_or(value)
    }
    async fn events_at_least(&self, count: usize) -> Value {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let result = self.ui("fixture.capability_stream_events", json!({})).await;
                if result["events"]
                    .as_array()
                    .is_some_and(|v| v.len() >= count)
                {
                    return result;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("blob invalidation event")
    }
    async fn put(&self, owner: &str, bytes: &[u8]) -> Value {
        std::fs::write(self.data.join("input"), bytes).unwrap();
        self.call(
            BLOBS,
            "put",
            json!({"owner":owner,"path":"input","sha256":common::digest(bytes),"size":bytes.len()}),
        )
        .await
    }
    async fn read(
        &self,
        token: &Value,
    ) -> Result<Vec<u8>, cloudless_package_host::PackageErrorCode> {
        match self
            .host
            .execute(Command::ReadContent(ReadContent {
                token: ContentViewToken::new(token.as_str().unwrap()).unwrap(),
                path: "index.html".into(),
            }))
            .await
        {
            Ok(Outcome::Content { bytes, .. }) => Ok(bytes),
            Err(e) => Err(e.code),
            other => panic!("{other:?}"),
        }
    }
}

#[tokio::test]
async fn neutral_blob_roundtrip_owner_preference_and_verified_view() {
    use base64::Engine;
    let opened = Opened::new(1).await;
    opened
        .fixture
        .core
        .append_record(opened.workspace(), PACKAGE, "test", b"initialize key")
        .unwrap();
    let bytes = b"<h1>Neutral</h1>";
    let blob = opened.put("one", bytes).await;
    assert!(blob.get("blobId").is_some(), "{blob}");
    assert_eq!(
        opened
            .call(BLOBS, "prefer_fetch", json!({"owner":"one"}))
            .await,
        json!({})
    );
    assert_eq!(
        opened
            .call(BLOBS, "prefer_fetch", json!({"owner":"one"}))
            .await,
        json!({})
    );
    assert_eq!(
        opened
            .call(
                BLOBS,
                "retain",
                json!({"owner":"sibling","blobs":[blob.clone()],"fetch":true})
            )
            .await,
        json!({})
    );
    let status = opened
        .call(BLOBS, "status", json!({"blobs":[blob.clone()]}))
        .await;
    assert_eq!(status["blobs"][0]["state"], "present");
    let read = opened
        .call(
            BLOBS,
            "read",
            json!({"blob":blob,"offset":0,"maxBytes":524288}),
        )
        .await;
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(read["data"].as_str().unwrap())
            .unwrap(),
        bytes
    );
    let file = json!({"path":"index.html","blobId":blob["blobId"],"sha256":blob["sha256"],"size":blob["size"]});
    let view = opened
        .call(
            VIEWS,
            "open_blobs",
            json!({"entry":"index.html","files":[file]}),
        )
        .await;
    assert!(view["view"].is_string(), "{view}");
    assert_eq!(opened.read(&view["view"]).await.unwrap(), bytes);
    assert_eq!(
        opened.call(BLOBS, "release", json!({"owner":"one"})).await,
        json!({})
    );
    assert!(
        opened
            .call(BLOBS, "prefer_fetch", json!({"owner":"one"}))
            .await["error"]
            .is_string()
    );
    assert_eq!(opened.read(&view["view"]).await.unwrap(), bytes);
    assert_eq!(
        opened
            .call(VIEWS, "close", json!({"view":view["view"]}))
            .await,
        json!({"closed":true})
    );
    assert!(opened.read(&view["view"]).await.is_err());
    assert_eq!(
        opened
            .call(BLOBS, "release", json!({"owner":"sibling"}))
            .await,
        json!({})
    );
    opened.fixture.core.shutdown().await.unwrap();
}

#[tokio::test]
async fn minor_zero_refuses_new_operations_but_keeps_original_blob_calls() {
    let opened = Opened::new(0).await;
    assert!(
        opened
            .call(BLOBS, "prefer_fetch", json!({"owner":"missing"}))
            .await["error"]
            .is_string()
    );
    assert_eq!(
        opened
            .call(
                BLOBS,
                "retain",
                json!({"owner":"empty","blobs":[],"fetch":false})
            )
            .await,
        json!({})
    );
    assert!(
        opened
            .call(
                VIEWS,
                "open_blobs",
                json!({"entry":"index.html","files":[]})
            )
            .await["error"]
            .is_string()
    );
    assert!(
        opened
            .call(
                "cloudless.principals",
                "resolve_author",
                json!({"identities":[]})
            )
            .await["error"]
            .is_string()
    );
    opened.fixture.core.shutdown().await.unwrap();
}

#[tokio::test]
async fn blob_subscriptions_respect_credit_coalesce_and_requery_after_reconnect() {
    let opened = Opened::new(1).await;
    assert_eq!(
        opened
            .ui(
                "fixture.capability_stream_open",
                json!({"capability":"org.ungranted.capability"})
            )
            .await,
        json!({"error":"capability_not_granted"})
    );
    for payload in [
        json!({}),
        json!({"capability":"invalid/identity"}),
        json!({"capability":BLOBS,"grant":"forged"}),
    ] {
        let refused = opened
            .host
            .execute(Command::UiRequest(UiRequest {
                mount: opened.mount.clone(),
                request: UiRequestId::new("invalid-stream-open").unwrap(),
                operation: "fixture.capability_stream_open".into(),
                payload: serde_json::from_value::<PackageValue>(payload).unwrap(),
            }))
            .await
            .unwrap_err();
        assert_eq!(
            refused.code,
            cloudless_package_host::PackageErrorCode::UiContractViolation
        );
    }
    opened
        .ui(
            "fixture.capability_stream_open",
            json!({"capability":BLOBS}),
        )
        .await;
    opened.events_at_least(1).await;
    let blob = json!({"blobId":"a".repeat(64),"sha256":"b".repeat(64),"size":1});
    for index in 1..32 {
        assert_eq!(
            opened
                .call(
                    BLOBS,
                    "retain",
                    json!({"owner":format!("owner-{index}"),"blobs":[blob.clone()],"fetch":false})
                )
                .await,
            json!({})
        );
        opened.events_at_least(index + 1).await;
    }
    for index in 32..65 {
        assert_eq!(
            opened
                .call(
                    BLOBS,
                    "retain",
                    json!({"owner":format!("owner-{index}"),"blobs":[blob.clone()],"fetch":false})
                )
                .await,
            json!({})
        );
    }
    assert_eq!(
        opened
            .ui("fixture.capability_stream_events", json!({}))
            .await["events"]
            .as_array()
            .unwrap()
            .len(),
        32
    );
    opened
        .ui("fixture.capability_stream_credit", json!({"amount":32}))
        .await;
    let events = opened.events_at_least(33).await;
    assert!(
        events["events"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| *e == json!({"kind":"changed"}))
    );
    opened
        .ui("fixture.capability_stream_close", json!({}))
        .await;
    opened
        .ui(
            "fixture.capability_stream_open",
            json!({"capability":BLOBS}),
        )
        .await;
    opened.events_at_least(34).await;
    let result = opened.call(BLOBS, "status", json!({"blobs":[blob]})).await;
    assert_eq!(result["blobs"][0]["state"], "waiting_for_key");
    opened.fixture.core.shutdown().await.unwrap();
}

#[tokio::test]
async fn passive_operations_never_create_owners_or_fetch_absent_content() {
    let opened = Opened::new(1).await;
    opened.fixture.core.pause_sync_scheduler_for_tests(true);
    opened
        .fixture
        .core
        .append_record(opened.workspace(), PACKAGE, "test", b"key")
        .unwrap();
    let blob = json!({"blobId":"a".repeat(64),"sha256":"b".repeat(64),"size":1});
    let file =
        json!({"path":"index.html","blobId":blob["blobId"],"sha256":blob["sha256"],"size":1});
    for _ in 0..2 {
        assert_eq!(
            opened
                .call(BLOBS, "status", json!({"blobs":[blob.clone()]}))
                .await["blobs"][0]["state"],
            "absent"
        );
        assert!(
            opened
                .call(BLOBS, "read", json!({"blob":blob,"offset":0,"maxBytes":1}))
                .await["error"]
                .is_string()
        );
        assert!(
            opened
                .call(
                    VIEWS,
                    "open_blobs",
                    json!({"entry":"index.html","files":[file.clone()]})
                )
                .await["error"]
                .is_string()
        );
        assert!(
            opened
                .call(BLOBS, "prefer_fetch", json!({"owner":"missing"}))
                .await["error"]
                .is_string()
        );
    }
    assert_eq!(
        opened
            .call(
                BLOBS,
                "retain",
                json!({"owner":"background","blobs":[blob.clone()],"fetch":false})
            )
            .await,
        json!({})
    );
    assert_eq!(
        opened
            .call(BLOBS, "status", json!({"blobs":[blob.clone()]}))
            .await["blobs"][0]["state"],
        "absent"
    );
    assert_eq!(
        opened
            .call(BLOBS, "prefer_fetch", json!({"owner":"background"}))
            .await,
        json!({})
    );
    assert!(matches!(
        opened
            .call(BLOBS, "status", json!({"blobs":[blob.clone()]}))
            .await["blobs"][0]["state"]
            .as_str(),
        Some("queued" | "unavailable")
    ));
    assert_eq!(
        opened
            .call(BLOBS, "release", json!({"owner":"background"}))
            .await,
        json!({})
    );
    assert!(
        opened
            .call(BLOBS, "prefer_fetch", json!({"owner":"background"}))
            .await["error"]
            .is_string()
    );
    assert_eq!(
        opened.call(BLOBS, "status", json!({"blobs":[blob]})).await["blobs"][0]["state"],
        "absent"
    );
    opened.fixture.core.shutdown().await.unwrap();
}

#[tokio::test]
async fn safe_import_and_strict_wire_shapes_refuse_symlinks_traversal_and_forged_selectors() {
    use std::os::unix::fs::symlink;
    let opened = Opened::new(1).await;
    opened
        .fixture
        .core
        .append_record(opened.workspace(), PACKAGE, "test", b"key")
        .unwrap();
    std::fs::write(opened.data.join("regular"), b"ok").unwrap();
    symlink(opened.data.join("regular"), opened.data.join("link")).unwrap();
    symlink(&opened.data, opened.data.join("dir-link")).unwrap();
    std::fs::create_dir(opened.data.join("directory")).unwrap();
    for path in [
        "../regular",
        "/etc/passwd",
        "link",
        "dir-link/regular",
        "directory",
        "x\\regular",
        "regular/../regular",
    ] {
        let result = opened
            .call(
                BLOBS,
                "put",
                json!({"owner":"o","path":path,"sha256":common::digest(b"ok"),"size":2}),
            )
            .await;
        assert!(result["error"].is_string(), "{path}: {result}");
    }
    for selector in ["workspace", "package", "actor", "generation", "priority"] {
        let mut request = json!({"owner":"o"});
        request[selector] = json!("forged");
        assert!(opened.call(BLOBS, "prefer_fetch", request).await["error"].is_string());
    }
    for owner in ["".to_owned(), "é".repeat(65), "bad\0owner".to_owned()] {
        assert!(opened.call(BLOBS, "release", json!({"owner":owner})).await["error"].is_string());
    }
    assert!(opened.call(BLOBS,"read",json!({"blob":{"blobId":"a".repeat(64),"sha256":"b".repeat(64),"size":0},"offset":0,"maxBytes":524289})).await["error"].is_string());
    assert!(opened.call(BLOBS,"status",json!({"blobs":vec![json!({"blobId":"a".repeat(64),"sha256":"b".repeat(64),"size":0});257]})).await["error"].is_string());
    opened.fixture.core.shutdown().await.unwrap();
}

#[tokio::test]
async fn grants_isolate_foreign_content_owners_and_historical_author_queries() {
    let opened = Opened::new(1).await;
    let workspace = opened.workspace();
    let core = &opened.fixture.core;
    core.append_record(workspace, PACKAGE, "test", b"key")
        .unwrap();
    core.append_record(workspace, "neutral.foreign", "test", b"foreign key")
        .unwrap();
    std::fs::write(opened.data.join("foreign"), b"foreign").unwrap();
    let foreign = core
        .put_blob(
            workspace,
            "neutral.foreign",
            "foreign-owner",
            std::fs::File::open(opened.data.join("foreign")).unwrap(),
            sha2::Sha256::digest(b"foreign").into(),
            7,
        )
        .await
        .unwrap();
    let blob =
        json!({"blobId":foreign.id.to_string(),"sha256":common::digest(b"foreign"),"size":7});
    assert_eq!(
        opened
            .call(BLOBS, "status", json!({"blobs":[blob.clone()]}))
            .await["blobs"][0]["state"],
        "absent"
    );
    assert!(
        opened
            .call(BLOBS, "prefer_fetch", json!({"owner":"foreign-owner"}))
            .await["error"]
            .is_string()
    );
    assert!(
        opened
            .call(BLOBS, "read", json!({"blob":blob,"offset":0,"maxBytes":7}))
            .await["error"]
            .is_string()
    );
    assert!(opened.call(VIEWS,"open_blobs",json!({"entry":"index.html","files":[{"path":"index.html","blobId":foreign.id.to_string(),"sha256":common::digest(b"foreign"),"size":7}]})).await["error"].is_string());
    let agent = core.add_agent(workspace, "Historical").unwrap();
    let key = core.principal(workspace, agent).unwrap().unwrap().keys()[0].to_string();
    core.remove_agent(workspace, agent).unwrap();
    let authors = opened
        .call(
            "cloudless.principals",
            "resolve_author",
            json!({"identities":[key.clone(),core.public_identity().to_string()]}),
        )
        .await;
    assert_eq!(
        authors["authors"][0],
        json!({"identity":key,"status":"resolved","principalId":agent.to_string(),"kind":"agent"})
    );
    assert_eq!(authors["authors"][1]["kind"], "person");
    assert_eq!(
        opened
            .call("cloudless.principals", "lookup", json!({"identity":key}))
            .await,
        json!({"principal":null})
    );
    assert!(
        opened
            .call(
                "cloudless.principals",
                "resolve_author",
                json!({"identities":vec![key;257]})
            )
            .await["error"]
            .is_string()
    );
    core.shutdown().await.unwrap();
}

#[tokio::test]
async fn file_and_blob_views_share_capacity_refuse_tamper_and_end_with_generation() {
    let opened = Opened::new(1).await;
    opened
        .fixture
        .core
        .append_record(opened.workspace(), PACKAGE, "test", b"key")
        .unwrap();
    let blob = opened.put("view", b"view").await;
    let file =
        json!({"path":"index.html","blobId":blob["blobId"],"sha256":blob["sha256"],"size":4});
    let first = opened
        .call(
            VIEWS,
            "open_blobs",
            json!({"entry":"index.html","files":[file.clone()]}),
        )
        .await;
    std::fs::write(opened.data.join("file"), b"file").unwrap();
    for _ in 0..31 {
        let view=opened.call(VIEWS,"open",json!({"entry":"index.html","files":[{"path":"index.html","sha256":common::digest(b"file"),"size":4,"source":{"kind":"file","path":"file"}}]})).await;
        assert!(view["view"].is_string(), "{view}");
    }
    assert_eq!(opened.read(&first["view"]).await.unwrap(), b"view");
    let last = opened
        .call(
            VIEWS,
            "open_blobs",
            json!({"entry":"index.html","files":[file]}),
        )
        .await;
    assert!(
        opened.read(&first["view"]).await.is_err(),
        "mixed-source 33rd view evicts first"
    );
    let envelope = std::fs::read_dir(opened.fixture._root.path().join("core/blobs"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .ends_with(blob["blobId"].as_str().unwrap())
        })
        .unwrap();
    let mut bytes = std::fs::read(&envelope).unwrap();
    bytes[100] ^= 1;
    std::fs::write(envelope, bytes).unwrap();
    assert!(
        opened.read(&last["view"]).await.is_err(),
        "actual file is authenticated again"
    );
    let fresh_blob = opened.put("fresh", b"fresh").await;
    let fresh=opened.call(VIEWS,"open_blobs",json!({"entry":"index.html","files":[{"path":"index.html","blobId":fresh_blob["blobId"],"sha256":fresh_blob["sha256"],"size":5}]})).await;
    assert_eq!(opened.read(&fresh["view"]).await.unwrap(), b"fresh");
    let key = opened.host.snapshot().await.instances[0].key.clone();
    opened
        .host
        .execute(Command::Dispose(cloudless_package_host::DisposePackage {
            instance: key,
        }))
        .await
        .unwrap();
    assert!(opened.read(&last["view"]).await.is_err());
    assert!(opened.read(&fresh["view"]).await.is_err());
    opened.fixture.core.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn neutral_package_fetches_real_peer_bytes_through_retained_owner_and_explicit_preference() {
    use cloudless_core::{CoreRuntime, CoreRuntimeConfig};
    let opened = Opened::new(1).await;
    let core = &opened.fixture.core;
    let workspace = opened.workspace();
    core.append_record(workspace, PACKAGE, "test", b"key")
        .unwrap();
    let directory = tempfile::tempdir().unwrap();
    let holder = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(directory.path()))
        .await
        .unwrap();
    let invitation = core.create_workspace_invitation(workspace).await.unwrap();
    holder.join_workspace(&invitation).await.unwrap();
    holder.remember_loopback_peer_for_tests(core);
    core.remember_loopback_peer_for_tests(&holder);
    let _records = holder.subscribe_records(workspace, PACKAGE, None).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        let probe = cloudless_core::BlobDescriptor {
            id: "a".repeat(64).parse().unwrap(),
            sha256: [0; 32],
            size: 0,
        };
        loop {
            let mut changes = holder.subscribe_blob_status(workspace, PACKAGE).unwrap();
            if holder
                .blob_status(workspace, PACKAGE, vec![probe])
                .await
                .unwrap()[0]
                .state
                != cloudless_core::BlobState::WaitingForKey
            {
                break;
            }
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("holder gets existing Content Key");
    let bytes = b"<h1>Peer bytes</h1>";
    std::fs::write(directory.path().join("input"), bytes).unwrap();
    let descriptor = holder
        .put_blob(
            workspace,
            PACKAGE,
            "holder",
            std::fs::File::open(directory.path().join("input")).unwrap(),
            sha2::Sha256::digest(bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    let blob = json!({"blobId":descriptor.id.to_string(),"sha256":common::digest(bytes),"size":bytes.len()});
    assert_eq!(
        opened
            .call(
                BLOBS,
                "retain",
                json!({"owner":"explicit","blobs":[blob.clone()],"fetch":false})
            )
            .await,
        json!({})
    );
    assert_eq!(
        opened
            .call(BLOBS, "status", json!({"blobs":[blob.clone()]}))
            .await["blobs"][0]["state"],
        "absent"
    );
    assert_eq!(
        opened
            .call(BLOBS, "prefer_fetch", json!({"owner":"explicit"}))
            .await,
        json!({})
    );
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        loop {
            let mut changes = core.subscribe_blob_status(workspace, PACKAGE).unwrap();
            let status = opened
                .call(BLOBS, "status", json!({"blobs":[blob.clone()]}))
                .await;
            if status["blobs"][0]["state"] == "present" {
                break;
            }
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("neutral fetch completes");
    let response = opened
        .call(
            BLOBS,
            "read",
            json!({"blob":blob,"offset":0,"maxBytes":524288}),
        )
        .await;
    use base64::Engine as _;
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(response["data"].as_str().unwrap())
            .unwrap(),
        bytes
    );
    holder.shutdown().await.unwrap();
    core.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn actual_replacement_waits_for_import_abandoned_by_crashed_process() {
    let opened = Opened::new(1).await;
    let core = &opened.fixture.core;
    core.append_record(opened.workspace(), PACKAGE, "test", b"key")
        .unwrap();
    std::fs::write(opened.data.join("input"), b"abandoned").unwrap();
    let (entered, resume) = core.pause_blob_receive_for_tests();
    let host = opened.host.clone();
    let mount = opened.mount.clone();
    let importing = tokio::spawn(async move {
        host.execute(Command::UiRequest(UiRequest {
            mount, request: UiRequestId::new("abandoned-import").unwrap(), operation: "fixture.capability".into(),
            payload: serde_json::from_value(json!({"capability":BLOBS,"method":"put","arguments":{"owner":"operation","path":"input","sha256":common::digest(b"abandoned"),"size":9}})).unwrap(),
        })).await
    });
    tokio::task::spawn_blocking(move || {
        entered
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap()
    })
    .await
    .unwrap();
    let host = opened.host.clone();
    let mount = opened.mount.clone();
    let crashing = tokio::spawn(async move {
        host.execute(Command::UiRequest(UiRequest {
            mount,
            request: UiRequestId::new("crash-importer").unwrap(),
            operation: "fixture.abort".into(),
            payload: serde_json::from_value(json!({})).unwrap(),
        }))
        .await
    });
    common::eventually(
        std::time::Duration::from_secs(5),
        "crashed importer leaves Active",
        || async {
            opened.host.snapshot().await.instances[0].lifecycle
                != cloudless_package_host::LifecycleState::Active
        },
    )
    .await;
    // negative-wait: actual Host replacement must not reach a new process
    // generation while the old generation still owns a Core filesystem write; no
    // event marks "not yet replaced", so a fixed window is inherent.
    let overtook = tokio::time::timeout(std::time::Duration::from_millis(100), async {
        loop {
            if opened.host.snapshot().await.instances[0].process_generation == Some(2) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .is_ok();
    resume.send(()).unwrap();
    assert!(
        !overtook,
        "Host replaced a generation with live abandoned Core work"
    );
    common::eventually(
        std::time::Duration::from_secs(15),
        "blob importer replacement",
        || async { opened.host.snapshot().await.instances[0].process_generation == Some(2) },
    )
    .await;
    assert!(importing.await.unwrap().is_err());
    assert!(crashing.await.unwrap().is_err());
    core.prefer_blob_fetch(opened.workspace(), PACKAGE, "operation")
        .await
        .unwrap();
    core.release_blobs(opened.workspace(), PACKAGE, "operation")
        .await
        .unwrap();
    core.shutdown().await.unwrap();
}

// Regression: a blob Content View read once held a blocking worker while waiting for Core's own
// blocking read, so concurrent reads that filled the pool waited on each other forever. This
// drives the real `ReadContent` path with more concurrent reads than blocking workers. Two
// workers is the smallest pool in which setup's blob `put` can run: that capability call
// nests one Core blocking task, bounded Host-wide by `CoreCallLimiter`.
#[test]
fn concurrent_blob_content_reads_outnumbering_blocking_workers_complete() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(2)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let opened = Opened::new(1).await;
        opened
            .fixture
            .core
            .append_record(opened.workspace(), PACKAGE, "test", b"initialize key")
            .unwrap();
        let bytes = b"<h1>Concurrent</h1>";
        let blob = opened.put("one", bytes).await;
        let file = json!({"path":"index.html","blobId":blob["blobId"],"sha256":blob["sha256"],"size":blob["size"]});
        let view = opened
            .call(VIEWS, "open_blobs", json!({"entry":"index.html","files":[file]}))
            .await;
        assert!(view["view"].is_string(), "{view}");
        let token = &view["view"];
        let reads = async {
            tokio::join!(
                opened.read(token),
                opened.read(token),
                opened.read(token),
                opened.read(token),
            )
        };
        let (a, b, c, d) = tokio::time::timeout(std::time::Duration::from_secs(30), reads)
            .await
            .expect("blob content reads must not deadlock the blocking pool");
        for read in [a, b, c, d] {
            assert_eq!(read.unwrap(), bytes);
        }
        opened.fixture.core.shutdown().await.unwrap();
    });
}
