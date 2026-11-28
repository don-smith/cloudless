#![cfg(feature = "test-hooks")]
//! Real membership, key origin and relay-free Endpoint transfer; no test-auth bypass.
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};
use teamarness_core::{BlobDescriptor, BlobState, CoreRuntime, CoreRuntimeConfig, WorkspaceId};
static NEXT: AtomicU64 = AtomicU64::new(0);
const PACKAGE: &str = "dev.test.blob-transfer";
fn directory() -> PathBuf {
    std::env::temp_dir().join(format!(
        "teamarness-blob-transfer-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}
async fn pair(root: &std::path::Path) -> (CoreRuntime, CoreRuntime, WorkspaceId) {
    let a = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("a")))
        .await
        .unwrap();
    let b = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("b")))
        .await
        .unwrap();
    a.pause_sync_scheduler_for_tests(true);
    b.pause_sync_scheduler_for_tests(true);
    a.remember_loopback_peer_for_tests(&b);
    b.remember_loopback_peer_for_tests(&a);
    let ws = a.create_workspace("Transfer").unwrap().id();
    let invitation = a.create_workspace_invitation(ws).await.unwrap();
    b.join_workspace(&invitation).await.unwrap();
    a.append_record(ws, PACKAGE, "seed", b"scope authority")
        .unwrap();
    let _subscription = b.subscribe_records(ws, PACKAGE, None).unwrap();
    (a, b, ws)
}
async fn wait_state(
    core: &CoreRuntime,
    ws: WorkspaceId,
    blob: BlobDescriptor,
    expected: BlobState,
) {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let status = core.blob_status(ws, PACKAGE, vec![blob]).await.unwrap()[0];
            if status.state == expected {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("blob reaches the requested durable state");
}
// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn authorized_transfer_uses_real_membership_keys_and_owner_demand() {
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    let bytes = b"protected scoped bytes";
    fs::write(root.join("input"), bytes).unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
        .await
        .unwrap();
    a.pause_sync_scheduler_for_tests(false);
    b.pause_sync_scheduler_for_tests(false);
    wait_state(&b, ws, blob, BlobState::Present).await;
    assert_eq!(
        b.read_blob(ws, PACKAGE, blob, 0, bytes.len())
            .await
            .unwrap(),
        bytes
    );
    assert!(
        b.read_blob(ws, "dev.test.other", blob, 0, bytes.len())
            .await
            .is_err()
    );
    b.release_blobs(ws, PACKAGE, "destination").await.unwrap();
    assert!(
        b.read_blob(ws, PACKAGE, blob, 0, bytes.len())
            .await
            .is_err()
    );
    assert_eq!(
        a.read_blob(ws, PACKAGE, blob, 0, bytes.len())
            .await
            .unwrap(),
        bytes
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}
// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn no_holder_is_unavailable_but_demand_survives_restart() {
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    let blob = BlobDescriptor {
        id: "ab".repeat(32).parse().unwrap(),
        sha256: [2; 32],
        size: 42,
    };
    b.retain_blobs(ws, PACKAGE, "one", vec![blob], true)
        .await
        .unwrap();
    b.retain_blobs(ws, PACKAGE, "two", vec![blob], true)
        .await
        .unwrap();
    b.release_blobs(ws, PACKAGE, "one").await.unwrap();
    a.pause_sync_scheduler_for_tests(false);
    b.pause_sync_scheduler_for_tests(false);
    wait_state(&b, ws, blob, BlobState::Unavailable).await;
    b.shutdown().await.unwrap();
    drop(b);
    let b = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("b")))
        .await
        .unwrap();
    let status = b.blob_status(ws, PACKAGE, vec![blob]).await.unwrap()[0];
    assert!(matches!(
        status.state,
        BlobState::Unavailable | BlobState::Queued | BlobState::Fetching
    ));
    let db = rusqlite::Connection::open(root.join("b/core.sqlite3")).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_owners WHERE fetch=1", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap(),
        1
    );
    drop(db);
    b.release_blobs(ws, PACKAGE, "two").await.unwrap();
    assert_eq!(
        b.blob_status(ws, PACKAGE, vec![blob]).await.unwrap()[0].state,
        BlobState::Absent
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}

async fn keys_then_pause(a: &CoreRuntime, b: &CoreRuntime, ws: WorkspaceId) {
    a.pause_sync_scheduler_for_tests(false);
    b.pause_sync_scheduler_for_tests(false);
    let probe = BlobDescriptor {
        id: "cd".repeat(32).parse().unwrap(),
        sha256: [0; 32],
        size: 1,
    };
    tokio::time::timeout(Duration::from_secs(20), async {
        while b.blob_status(ws, PACKAGE, vec![probe]).await.unwrap()[0].state
            == BlobState::WaitingForKey
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("real origin-bearing key grant arrives");
    a.pause_sync_scheduler_for_tests(true);
    b.pause_sync_scheduler_for_tests(true);
    tokio::time::timeout(Duration::from_secs(10), async {
        while !a.sync_idle_for_tests() || !b.sync_idle_for_tests() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("admitted record/key sessions drain");
}
fn hex_bytes(value: impl ToString) -> Vec<u8> {
    value
        .to_string()
        .as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u8::from_str_radix(std::str::from_utf8(c).unwrap(), 16).unwrap())
        .collect()
}
fn hello(
    root: &std::path::Path,
    a: &CoreRuntime,
    ws: WorkspaceId,
    blob: BlobDescriptor,
    package: &str,
    offset: u64,
) -> Vec<u8> {
    let db = rusqlite::Connection::open(root.join("a/core.sqlite3")).unwrap();
    let key: Vec<u8> = db
        .query_row(
            "SELECT content_key_id FROM sync_scopes WHERE package_identity=?1",
            [PACKAGE],
            |r| r.get(0),
        )
        .unwrap();
    let mut bytes = vec![1];
    bytes.extend_from_slice(&hex_bytes(ws));
    bytes.extend_from_slice(&(package.len() as u16).to_be_bytes());
    bytes.extend_from_slice(package.as_bytes());
    bytes.extend_from_slice(&hex_bytes(blob.id));
    bytes.extend_from_slice(&blob.sha256);
    bytes.extend_from_slice(&blob.size.to_be_bytes());
    bytes.extend_from_slice(&offset.to_be_bytes());
    bytes.extend_from_slice(&hex_bytes(a.membership_snapshot(ws).unwrap().version()));
    bytes.extend_from_slice(&key);
    bytes
}
// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R09
#[tokio::test]
async fn wrong_member_scope_key_and_quarantine_disclose_no_possession_including_agent_peers() {
    use teamarness_core::test_authoring::{TestAction, sign_operation};
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    fs::write(root.join("input"), b"secret").unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(b"secret").into(),
            6,
        )
        .await
        .unwrap();
    let rogue = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("rogue")))
        .await
        .unwrap();
    rogue.pause_sync_scheduler_for_tests(true);
    let missing = BlobDescriptor {
        id: "ef".repeat(32).parse().unwrap(),
        ..blob
    };
    for descriptor in [blob, missing] {
        assert_eq!(
            rogue
                .probe_blob_for_tests(&a, hello(&root, &a, ws, descriptor, PACKAGE, 0))
                .await
                .unwrap(),
            [0]
        );
        assert_eq!(
            b.probe_blob_for_tests(
                &a,
                hello(&root, &a, ws, descriptor, "dev.test.wrong-scope", 0)
            )
            .await
            .unwrap(),
            [0]
        );
        let mut request = hello(&root, &a, ws, descriptor, PACKAGE, 0);
        *request.last_mut().unwrap() ^= 1;
        assert_eq!(b.probe_blob_for_tests(&a, request).await.unwrap(), [0]);
    }
    let group = a.person_group_for_tests(ws, a.public_identity()).unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let agent = sign_operation(
        &a.installation_secret_for_tests(),
        ws,
        now,
        TestAction::AddAgentKey {
            group,
            agent_secret: rogue.installation_secret_for_tests(),
        },
        &a.membership_heads_for_tests(ws),
    );
    a.apply_membership_operation_for_tests(&agent).unwrap();
    assert!(
        a.membership_snapshot(ws)
            .unwrap()
            .members()
            .iter()
            .any(|m| m.identity() == rogue.public_identity())
    );
    assert!(
        !a.installation_members_for_tests(ws)
            .contains(&rogue.public_identity())
    );
    assert_eq!(
        rogue
            .probe_blob_for_tests(&a, hello(&root, &a, ws, blob, PACKAGE, 0))
            .await
            .unwrap(),
        [0]
    );
    // Membership disagreement is refused before possession, even for a known Installation.
    assert_eq!(
        b.probe_blob_for_tests(&a, {
            let mut h = hello(&root, &a, ws, blob, PACKAGE, 0);
            let at = h.len() - 64;
            h[at] ^= 1;
            h
        })
        .await
        .unwrap(),
        [0]
    );
    a.quarantine_scope_for_tests(ws, PACKAGE);
    for descriptor in [blob, missing] {
        assert_eq!(
            b.probe_blob_for_tests(&a, hello(&root, &a, ws, descriptor, PACKAGE, 0))
                .await
                .unwrap(),
            [0]
        );
    }
    rogue.shutdown().await.unwrap();
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((rogue, a, b));
    fs::remove_dir_all(root).unwrap();
}
// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn largest_blob_resumes_encoded_offsets_after_runtime_restart_and_verifies_all_bytes() {
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    let bytes = vec![37; 16 * 1024 * 1024];
    fs::write(root.join("input"), &bytes).unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(&bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
        .await
        .unwrap();
    assert!(
        b.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await
            .unwrap()
    );
    let db = rusqlite::Connection::open(root.join("b/core.sqlite3")).unwrap();
    assert_eq!(
        db.query_row("SELECT offset FROM blob_downloads", [], |r| r
            .get::<_, u64>(0))
            .unwrap(),
        8 * 1024 * 1024
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_files", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    drop(db);
    b.shutdown().await.unwrap();
    drop(b);
    let b = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("b")))
        .await
        .unwrap();
    b.pause_sync_scheduler_for_tests(true);
    b.remember_loopback_peer_for_tests(&a);
    a.remember_loopback_peer_for_tests(&b);
    assert!(
        b.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await
            .unwrap()
    );
    let db = rusqlite::Connection::open(root.join("b/core.sqlite3")).unwrap();
    assert_eq!(
        db.query_row("SELECT offset FROM blob_downloads", [], |r| r
            .get::<_, u64>(0))
            .unwrap(),
        16 * 1024 * 1024
    );
    drop(db);
    assert!(
        b.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await
            .unwrap()
    );
    assert!(
        !b.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await
            .unwrap()
    );
    let mut received = Vec::new();
    while received.len() < bytes.len() {
        received.extend(
            b.read_blob(ws, PACKAGE, blob, received.len() as u64, 512 * 1024)
                .await
                .unwrap(),
        );
    }
    assert_eq!(received, bytes);
    let encoded = fs::read(
        root.join("b/blobs").join(
            fs::read_dir(root.join("b/blobs"))
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name(),
        ),
    )
    .unwrap();
    assert_eq!(encoded.len(), 16_789_602);
    assert_eq!(
        blake3::hash(&encoded).to_hex().as_str(),
        blob.id.to_string()
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}
// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn disk_failure_is_failed_not_unavailable_and_explicit_retry_recovers() {
    use teamarness_core::{BlobError, BlobReason};
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    fs::write(root.join("input"), b"recover").unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(b"recover").into(),
            7,
        )
        .await
        .unwrap();
    b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
        .await
        .unwrap();
    b.fail_next_blob_write_for_tests();
    assert_eq!(
        b.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await,
        Err(BlobError::Storage)
    );
    let status = b.blob_status(ws, PACKAGE, vec![blob]).await.unwrap()[0];
    assert_eq!(
        (status.state, status.reason),
        (BlobState::Failed, BlobReason::Storage)
    );
    b.prefer_blob_fetch(ws, PACKAGE, "destination")
        .await
        .unwrap();
    assert!(
        b.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await
            .unwrap()
    );
    assert_eq!(
        b.read_blob(ws, PACKAGE, blob, 0, 7).await.unwrap(),
        b"recover"
    );
    b.release_blobs(ws, PACKAGE, "destination").await.unwrap();
    assert_eq!(
        b.prefer_blob_fetch(ws, PACKAGE, "destination").await,
        Err(BlobError::NotPresent)
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}
// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R09
#[tokio::test]
async fn locally_observed_mid_transfer_revocation_refuses_late_promotion() {
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    let b = std::sync::Arc::new(b);
    fs::write(root.join("input"), b"revoked").unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(b"revoked").into(),
            7,
        )
        .await
        .unwrap();
    b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
        .await
        .unwrap();
    let (entered, resume) = b.pause_blob_receive_for_tests();
    let worker = std::sync::Arc::clone(&b);
    let peer = a.public_identity();
    let fetch =
        tokio::spawn(async move { worker.fetch_blob_session_for_tests(ws, PACKAGE, peer).await });
    tokio::task::spawn_blocking(move || entered.recv().unwrap())
        .await
        .unwrap();
    a.revoke_member(ws, b.public_identity()).unwrap();
    for operation in a.export_membership_operations_for_tests(ws) {
        b.apply_membership_operation_for_tests(&operation).unwrap();
    }
    resume.send(()).unwrap();
    assert!(fetch.await.unwrap().is_err());
    let db = rusqlite::Connection::open(root.join("b/core.sqlite3")).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_files", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    drop(db);
    assert!(b.read_blob(ws, PACKAGE, blob, 0, 7).await.is_err());
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R09
#[tokio::test]
async fn malformed_offset_frame_truncation_extension_corruption_and_dishonest_sizes_never_promote()
{
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    let bytes = b"adversarial authenticated holder";
    fs::write(root.join("input"), bytes).unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    for mode in [
        "offset",
        "frame_size",
        "fragmented",
        "size",
        "truncated",
        "extended",
        "corrupt",
    ] {
        b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
            .await
            .unwrap();
        let result = b
            .adversarial_blob_response_for_tests(&a, ws, PACKAGE, mode)
            .await;
        assert!(result.is_err(), "{mode}: {result:?}");
        assert_ne!(
            b.blob_status(ws, PACKAGE, vec![blob]).await.unwrap()[0].state,
            BlobState::Present,
            "{mode}"
        );
        assert!(
            b.read_blob(ws, PACKAGE, blob, 0, bytes.len())
                .await
                .is_err(),
            "{mode}"
        );
        b.release_blobs(ws, PACKAGE, "destination").await.unwrap();
    }
    // The same authenticated fixture and production receiver accept honest bytes.
    b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
        .await
        .unwrap();
    assert!(
        b.adversarial_blob_response_for_tests(&a, ws, PACKAGE, "valid")
            .await
            .unwrap()
    );
    assert_eq!(
        b.read_blob(ws, PACKAGE, blob, 0, bytes.len())
            .await
            .unwrap(),
        bytes
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn last_owner_release_cancels_a_silent_transfer_without_resurrection() {
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    fs::write(root.join("input"), b"retained").unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(b"retained").into(),
            8,
        )
        .await
        .unwrap();
    let (a, b) = (std::sync::Arc::new(a), std::sync::Arc::new(b));
    for owner in ["one", "two"] {
        b.retain_blobs(ws, PACKAGE, owner, vec![blob], true)
            .await
            .unwrap();
    }
    let (source, receiver) = (a.clone(), b.clone());
    let fetch = tokio::spawn(async move {
        receiver
            .adversarial_blob_response_for_tests(&source, ws, PACKAGE, "silent")
            .await
    });
    wait_state(&b, ws, blob, BlobState::Fetching).await;
    b.release_blobs(ws, PACKAGE, "one").await.unwrap();
    assert!(
        !fetch.is_finished(),
        "another owner keeps the same pending demand"
    );
    assert_eq!(
        b.blob_status(ws, PACKAGE, vec![blob]).await.unwrap()[0].state,
        BlobState::Fetching
    );
    b.release_blobs(ws, PACKAGE, "two").await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(5), fetch)
            .await
            .expect("last release cancels without waiting for the session deadline")
            .unwrap()
            .is_err()
    );
    assert_eq!(
        b.blob_status(ws, PACKAGE, vec![blob]).await.unwrap()[0].state,
        BlobState::Absent
    );
    assert_eq!(
        a.read_blob(ws, PACKAGE, blob, 0, 8).await.unwrap(),
        b"retained"
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn unavailable_demand_completes_on_a_later_holder_connection() {
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    let c = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("c")))
        .await
        .unwrap();
    c.pause_sync_scheduler_for_tests(true);
    a.remember_loopback_peer_for_tests(&c);
    c.remember_loopback_peer_for_tests(&a);
    c.join_workspace(&a.create_workspace_invitation(ws).await.unwrap())
        .await
        .unwrap();
    for operation in a.export_membership_operations_for_tests(ws) {
        b.apply_membership_operation_for_tests(&operation).unwrap();
    }
    let _subscription = c.subscribe_records(ws, PACKAGE, None).unwrap();
    keys_then_pause(&a, &c, ws).await;
    let bytes = b"later holder";
    fs::write(root.join("input"), bytes).unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    c.retain_blobs(ws, PACKAGE, "holder", vec![blob], true)
        .await
        .unwrap();
    assert!(
        c.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await
            .unwrap()
    );
    c.shutdown().await.unwrap();
    drop(c);
    a.release_blobs(ws, PACKAGE, "source").await.unwrap();
    b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
        .await
        .unwrap();
    a.pause_sync_scheduler_for_tests(false);
    b.pause_sync_scheduler_for_tests(false);
    wait_state(&b, ws, blob, BlobState::Unavailable).await;
    let c = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("c")))
        .await
        .unwrap();
    c.remember_loopback_peer_for_tests(&a);
    a.remember_loopback_peer_for_tests(&c);
    c.remember_loopback_peer_for_tests(&b);
    b.remember_loopback_peer_for_tests(&c);
    wait_state(&b, ws, blob, BlobState::Present).await;
    assert_eq!(
        b.read_blob(ws, PACKAGE, blob, 0, bytes.len())
            .await
            .unwrap(),
        bytes
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    c.shutdown().await.unwrap();
    drop((a, b, c));
    fs::remove_dir_all(root).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn a_missing_peer_does_not_finish_the_search_before_a_reachable_alternate_holder() {
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    let c = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("c")))
        .await
        .unwrap();
    c.pause_sync_scheduler_for_tests(true);
    a.remember_loopback_peer_for_tests(&c);
    c.remember_loopback_peer_for_tests(&a);
    c.join_workspace(&a.create_workspace_invitation(ws).await.unwrap())
        .await
        .unwrap();
    for operation in a.export_membership_operations_for_tests(ws) {
        b.apply_membership_operation_for_tests(&operation).unwrap();
    }
    let _subscription = c.subscribe_records(ws, PACKAGE, None).unwrap();
    keys_then_pause(&a, &c, ws).await;
    b.remember_loopback_peer_for_tests(&c);
    c.remember_loopback_peer_for_tests(&b);
    let bytes = b"alternate holder";
    fs::write(root.join("input"), bytes).unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    c.retain_blobs(ws, PACKAGE, "holder", vec![blob], true)
        .await
        .unwrap();
    c.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
        .await
        .unwrap();
    a.release_blobs(ws, PACKAGE, "source").await.unwrap();
    b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
        .await
        .unwrap();
    assert!(
        b.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await
            .unwrap()
    );
    assert_eq!(
        b.blob_status(ws, PACKAGE, vec![blob]).await.unwrap()[0].state,
        BlobState::Queued,
        "one missing answer cannot declare a connected alternate unavailable"
    );
    assert!(
        b.fetch_blob_session_for_tests(ws, PACKAGE, c.public_identity())
            .await
            .unwrap()
    );
    assert_eq!(
        b.read_blob(ws, PACKAGE, blob, 0, bytes.len())
            .await
            .unwrap(),
        bytes
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    c.shutdown().await.unwrap();
    drop((a, b, c));
    fs::remove_dir_all(root).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09
#[tokio::test]
async fn cancelled_receive_waiter_does_not_surrender_the_blocking_shutdown_fence() {
    let root = directory();
    let (a, b, ws) = pair(&root).await;
    keys_then_pause(&a, &b, ws).await;
    fs::write(root.join("input"), b"owned write").unwrap();
    let blob = a
        .put_blob(
            ws,
            PACKAGE,
            "source",
            File::open(root.join("input")).unwrap(),
            Sha256::digest(b"owned write").into(),
            11,
        )
        .await
        .unwrap();
    let b = std::sync::Arc::new(b);
    b.retain_blobs(ws, PACKAGE, "destination", vec![blob], true)
        .await
        .unwrap();
    let (entered, resume) = b.pause_blob_receive_for_tests();
    let worker = b.clone();
    let peer = a.public_identity();
    let fetch =
        tokio::spawn(async move { worker.fetch_blob_session_for_tests(ws, PACKAGE, peer).await });
    tokio::task::spawn_blocking(move || entered.recv().unwrap())
        .await
        .unwrap();
    fetch.abort();
    let _cancelled = fetch.await;
    let worker = b.clone();
    let shutdown = tokio::spawn(async move { worker.shutdown().await });
    assert!(!shutdown.is_finished());
    assert!(
        !b.sync_idle_for_tests(),
        "cancelled waiter leaves its blocking callback and capacity owned"
    );
    resume.send(()).unwrap();
    shutdown.await.unwrap().unwrap();
    drop(b);
    let b = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("b")))
        .await
        .unwrap();
    b.pause_sync_scheduler_for_tests(true);
    b.remember_loopback_peer_for_tests(&a);
    a.remember_loopback_peer_for_tests(&b);
    assert!(
        b.fetch_blob_session_for_tests(ws, PACKAGE, a.public_identity())
            .await
            .unwrap()
    );
    assert_eq!(
        b.read_blob(ws, PACKAGE, blob, 0, 11).await.unwrap(),
        b"owned write"
    );
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}
