use cloudless_core::{BlobDescriptor, BlobReason, BlobState, CoreRuntime, CoreRuntimeConfig};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn directory() -> PathBuf {
    std::env::temp_dir().join(format!(
        "cloudless-blob-storage-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}

// Verifies: TEAM.SYS.PKG-R25
#[tokio::test]
async fn keyless_retention_survives_restart_and_workspace_erasure_is_scoped() {
    let dir = directory();
    let core = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
        .await
        .unwrap();
    // The blob downloader runs on the scheduler, which would try a queued
    // download at once, so the test holds it still.
    core.pause_sync_scheduler_for_tests(true);
    let gone = core.create_workspace("Gone").unwrap().id();
    let kept = core.create_workspace("Kept").unwrap().id();
    let descriptor = BlobDescriptor {
        id: "01".repeat(32).parse().unwrap(),
        sha256: [3; 32],
        size: 1,
    };
    core.retain_blobs(gone, "dev.test.keyless", "same", vec![descriptor], true)
        .await
        .unwrap();
    core.retain_blobs(kept, "dev.test.keyless", "same", vec![descriptor], true)
        .await
        .unwrap();
    core.retain_blobs(gone, "dev.test.keyless", "same", vec![descriptor], true)
        .await
        .unwrap();
    assert_eq!(
        core.blob_status(gone, "dev.test.keyless", vec![descriptor])
            .await
            .unwrap()[0]
            .state,
        BlobState::WaitingForKey
    );
    core.shutdown().await.unwrap();
    drop(core);
    let core = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
        .await
        .unwrap();
    // The blob downloader runs on the scheduler, which would try a queued
    // download at once, so the test holds it still.
    core.pause_sync_scheduler_for_tests(true);
    let db = rusqlite::Connection::open(dir.join("core.sqlite3")).unwrap();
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
        db.query_row("SELECT COUNT(*) FROM blob_owners", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        2
    );
    core.delete_workspace(gone).unwrap();
    assert!(
        core.blob_status(gone, "dev.test.keyless", vec![descriptor])
            .await
            .is_err()
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_owners", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_scopes", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    // With no other Member, every reload settles a queued download as having
    // no peer, paused or not. A Member that is never reachable keeps the
    // download queued until the resumed scheduler has tried it.
    let unreachable = core.admit_unreachable_member_for_tests(kept);
    core.append_record(
        kept,
        "dev.test.keyless",
        "test",
        b"existing key initialization",
    )
    .unwrap();
    assert_eq!(
        core.blob_status(kept, "dev.test.keyless", vec![descriptor])
            .await
            .unwrap()[0]
            .state,
        BlobState::Queued
    );
    // Once the scheduler has tried the only Member and failed, the queued
    // download is unavailable for want of a peer.
    let mut changes = core
        .subscribe_blob_status(kept, "dev.test.keyless")
        .unwrap();
    core.pause_sync_scheduler_for_tests(false);
    let unavailable = tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            let status = core
                .blob_status(kept, "dev.test.keyless", vec![descriptor])
                .await
                .unwrap()[0];
            if status.state != BlobState::Queued {
                return status;
            }
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("the queued download is reconciled");
    assert_eq!(
        (unavailable.state, unavailable.reason),
        (BlobState::Unavailable, BlobReason::NoPeer)
    );
    fs::write(dir.join("input"), b"owned").unwrap();
    let present = core
        .put_blob(
            kept,
            "dev.test.keyless",
            "file",
            File::open(dir.join("input")).unwrap(),
            Sha256::digest(b"owned").into(),
            5,
        )
        .await
        .unwrap();
    // Only a Workspace with no other Member may be erased.
    core.revoke_member(kept, unreachable).unwrap();
    core.delete_workspace(kept).unwrap();
    assert!(
        core.read_blob(kept, "dev.test.keyless", present, 0, 5)
            .await
            .is_err()
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_files", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blob_cleanup", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    drop(db);
    core.shutdown().await.unwrap();
    drop(core);
    let core = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
        .await
        .unwrap();
    // The blob downloader runs on the scheduler, which would try a queued
    // download at once, so the test holds it still.
    core.pause_sync_scheduler_for_tests(true);
    assert_eq!(fs::read_dir(dir.join("blobs")).unwrap().count(), 0);
    core.shutdown().await.unwrap();
    drop(core);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.PKG-R25
#[tokio::test]
async fn wrong_scope_descriptors_and_oversized_calls_are_refused() {
    use cloudless_core::BlobError;
    let dir = directory();
    let core = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
        .await
        .unwrap();
    let ws = core.create_workspace("Bounds").unwrap().id();
    let input = dir.join("input");
    fs::write(&input, b"safe").unwrap();
    let hash = Sha256::digest(b"safe").into();
    assert_eq!(
        core.put_blob(
            ws,
            "dev.test.blobs",
            "owner",
            File::open(&input).unwrap(),
            hash,
            4
        )
        .await,
        Err(BlobError::WaitingForKey)
    );
    core.append_record(ws, "dev.test.blobs", "test", b"initialize key")
        .unwrap();
    let blob = core
        .put_blob(
            ws,
            "dev.test.blobs",
            "owner",
            File::open(&input).unwrap(),
            hash,
            4,
        )
        .await
        .unwrap();
    core.append_record(ws, "dev.test.other", "test", b"other key")
        .unwrap();
    assert_eq!(
        core.read_blob(ws, "dev.test.other", blob, 0, 4).await,
        Err(BlobError::NotPresent)
    );
    for (offset, max) in [(5, 1), (0, 0), (0, 524289)] {
        assert_eq!(
            core.read_blob(ws, "dev.test.blobs", blob, offset, max)
                .await,
            Err(BlobError::InvalidInput)
        );
    }
    let mut changed = blob;
    changed.sha256[0] ^= 1;
    assert_eq!(
        core.retain_blobs(ws, "dev.test.blobs", "forged", vec![changed], false)
            .await,
        Err(BlobError::InvalidInput)
    );
    assert_eq!(
        core.blob_status(ws, "dev.test.blobs", vec![blob; 257])
            .await,
        Err(BlobError::InvalidInput)
    );
    assert_eq!(
        core.retain_blobs(ws, "dev.test.blobs", "many", vec![blob; 1001], false)
            .await,
        Err(BlobError::InvalidInput)
    );
    assert_eq!(
        core.retain_blobs(ws, "dev.test.blobs", &"é".repeat(65), vec![blob], false)
            .await,
        Err(BlobError::InvalidInput)
    );
    assert_eq!(
        core.put_blob(
            ws,
            "dev.test.blobs",
            "owner",
            File::open(&input).unwrap(),
            [0; 32],
            4
        )
        .await,
        Err(BlobError::Integrity)
    );
    assert_eq!(
        core.put_blob(
            ws,
            "dev.test.blobs",
            "owner",
            File::open(&input).unwrap(),
            hash,
            16777217
        )
        .await,
        Err(BlobError::InvalidInput)
    );
    assert_eq!(
        core.read_blob(ws, "dev.test.blobs", blob, 0, 4)
            .await
            .unwrap(),
        b"safe"
    );
    core.shutdown().await.unwrap();
    drop(core);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.PKG-R25
#[tokio::test]
async fn retained_blobs_round_trip_reuse_and_survive_restart() {
    let dir = directory();
    let core = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
        .await
        .unwrap();
    let ws = core.create_workspace("Blobs").unwrap().id();
    core.append_record(
        ws,
        "dev.test.blobs",
        "test",
        b"initialize existing authority",
    )
    .unwrap();
    let bytes = vec![71; 16 * 1024 * 1024];
    let source = dir.join("input");
    fs::write(&source, &bytes).unwrap();
    let hash: [u8; 32] = Sha256::digest(&bytes).into();
    let descriptor = core
        .put_blob(
            ws,
            "dev.test.blobs",
            "one",
            File::open(&source).unwrap(),
            hash,
            bytes.len() as u64,
        )
        .await
        .unwrap();
    assert_eq!(
        core.put_blob(
            ws,
            "dev.test.blobs",
            "two",
            File::open(&source).unwrap(),
            hash,
            bytes.len() as u64
        )
        .await
        .unwrap(),
        descriptor
    );
    core.release_blobs(ws, "dev.test.blobs", "one")
        .await
        .unwrap();
    core.shutdown().await.unwrap();
    drop(core);
    let core = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
        .await
        .unwrap();
    let mut actual = Vec::new();
    while actual.len() < bytes.len() {
        actual.extend(
            core.read_blob(
                ws,
                "dev.test.blobs",
                descriptor,
                actual.len() as u64,
                512 * 1024,
            )
            .await
            .unwrap(),
        );
    }
    assert_eq!(actual, bytes);
    assert_eq!(
        core.blob_status(ws, "dev.test.blobs", vec![descriptor])
            .await
            .unwrap()[0]
            .state,
        BlobState::Present
    );
    core.release_blobs(ws, "dev.test.blobs", "two")
        .await
        .unwrap();
    assert!(
        core.read_blob(ws, "dev.test.blobs", descriptor, 0, 1)
            .await
            .is_err()
    );
    fs::write(&source, []).unwrap();
    let empty = core
        .put_blob(
            ws,
            "dev.test.blobs",
            "empty",
            File::open(&source).unwrap(),
            Sha256::digest([]).into(),
            0,
        )
        .await
        .unwrap();
    assert!(
        core.read_blob(ws, "dev.test.blobs", empty, 0, 1)
            .await
            .unwrap()
            .is_empty()
    );
    let _: BlobDescriptor = empty;
    core.shutdown().await.unwrap();
    drop(core);
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn status_subscription_invalidates_without_creating_demand_or_a_content_key() {
    let root = directory();
    let core = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&root))
        .await
        .unwrap();
    let workspace = core.create_workspace("Invalidation").unwrap().id();
    let mut changes = core
        .subscribe_blob_status(workspace, "neutral.changes")
        .unwrap();
    let blob = BlobDescriptor {
        id: "a".repeat(64).parse().unwrap(),
        sha256: [1; 32],
        size: 1,
    };
    assert_eq!(
        core.blob_status(workspace, "neutral.changes", vec![blob])
            .await
            .unwrap()[0]
            .state,
        BlobState::WaitingForKey
    );
    core.retain_blobs(workspace, "neutral.changes", "owner", vec![blob], false)
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), changes.changed())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        core.blob_status(workspace, "neutral.changes", vec![blob])
            .await
            .unwrap()[0]
            .state,
        BlobState::WaitingForKey
    );
    core.append_record(workspace, "neutral.changes", "test", b"key")
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), changes.changed())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        core.blob_status(workspace, "neutral.changes", vec![blob])
            .await
            .unwrap()[0]
            .state,
        BlobState::Absent
    );
    core.prefer_blob_fetch(workspace, "neutral.changes", "owner")
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), changes.changed())
        .await
        .unwrap()
        .unwrap();
    core.release_blobs(workspace, "neutral.changes", "owner")
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), changes.changed())
        .await
        .unwrap()
        .unwrap();
    core.shutdown().await.unwrap();
    std::fs::remove_dir_all(root).unwrap();
}
