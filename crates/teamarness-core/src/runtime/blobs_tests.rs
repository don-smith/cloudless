use super::*;
use crate::synchronization::blobs::Boundary;
use crate::{BlobError, BlobState};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn directory() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "teamarness-runtime-blob-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}

// Verifies: TEAM.SYS.PKG-R25
#[tokio::test]
async fn release_during_import_does_not_resurrect_the_replaced_owner() {
    let dir = directory();
    let core = Arc::new(
        CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
            .await
            .unwrap(),
    );
    let workspace = core.create_workspace("Released").unwrap().id();
    core.append_record(workspace, "dev.test.blobs", "test", b"key authority")
        .unwrap();
    fs::write(dir.join("source"), b"late").unwrap();
    let source = File::open(dir.join("source")).unwrap();
    let (entered, resume) = core.blobs.pause_for_test(Boundary::StageSync);
    let worker = Arc::clone(&core);
    let import = tokio::spawn(async move {
        worker
            .put_blob(
                workspace,
                "dev.test.blobs",
                "operation",
                source,
                Sha256::digest(b"late").into(),
                4,
            )
            .await
    });
    tokio::task::spawn_blocking(move || entered.recv().unwrap())
        .await
        .unwrap();
    core.release_blobs(workspace, "dev.test.blobs", "operation")
        .await
        .unwrap();
    resume.send(()).unwrap();
    assert_eq!(import.await.unwrap(), Err(BlobError::Closed));
    assert_eq!(fs::read_dir(dir.join("blobs")).unwrap().count(), 0);
    core.shutdown().await.unwrap();
    drop(core);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.PKG-R25
#[tokio::test]
async fn erased_workspace_fences_an_admitted_import_before_late_publication() {
    let dir = directory();
    let core = Arc::new(
        CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
            .await
            .unwrap(),
    );
    let workspace = core.create_workspace("Gone").unwrap().id();
    core.append_record(workspace, "dev.test.blobs", "test", b"key authority")
        .unwrap();
    fs::write(dir.join("source"), b"late").unwrap();
    let source = File::open(dir.join("source")).unwrap();
    let (entered, resume) = core.blobs.pause_for_test(Boundary::StageSync);
    let worker = Arc::clone(&core);
    let import = tokio::spawn(async move {
        worker
            .put_blob(
                workspace,
                "dev.test.blobs",
                "operation",
                source,
                Sha256::digest(b"late").into(),
                4,
            )
            .await
    });
    tokio::task::spawn_blocking(move || entered.recv().unwrap())
        .await
        .unwrap();
    // Staging holds no runtime lock. Erase commits while the importer is paused.
    core.delete_workspace(workspace).unwrap();
    resume.send(()).unwrap();
    assert!(import.await.unwrap().is_err());
    {
        let state = core.state.lock().unwrap();
        for table in [
            "blob_scopes",
            "blob_owners",
            "blob_files",
            "blob_owner_versions",
        ] {
            assert_eq!(
                state
                    .connection
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
    }
    assert_eq!(fs::read_dir(dir.join("blobs")).unwrap().count(), 0);
    core.shutdown().await.unwrap();
    drop(core);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.PKG-R25
#[tokio::test]
async fn cancelled_import_waiter_cannot_release_shutdowns_blocking_write_fence() {
    let dir = directory();
    let core = Arc::new(
        CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
            .await
            .unwrap(),
    );
    let workspace = core.create_workspace("Kept").unwrap().id();
    core.append_record(workspace, "dev.test.blobs", "test", b"key authority")
        .unwrap();
    fs::write(dir.join("source"), b"keep").unwrap();
    let source = File::open(dir.join("source")).unwrap();
    let (entered, resume) = core.blobs.pause_for_test(Boundary::StageSync);
    let worker = Arc::clone(&core);
    let import = tokio::spawn(async move {
        worker
            .put_blob(
                workspace,
                "dev.test.blobs",
                "operation",
                source,
                Sha256::digest(b"keep").into(),
                4,
            )
            .await
    });
    tokio::task::spawn_blocking(move || entered.recv().unwrap())
        .await
        .unwrap();
    import.abort();
    assert!(import.await.unwrap_err().is_cancelled());
    let worker = Arc::clone(&core);
    let shutdown = tokio::spawn(async move { worker.shutdown().await.unwrap() });
    assert!(!shutdown.is_finished());
    resume.send(()).unwrap();
    shutdown.await.unwrap();
    assert_eq!(
        core.release_blobs(workspace, "dev.test.blobs", "operation")
            .await,
        Err(BlobError::Closed)
    );
    drop(core);
    let core = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(&dir))
        .await
        .unwrap();
    let descriptor = {
        let state = core.state.lock().unwrap();
        state
            .connection
            .query_row("SELECT id,sha256,size FROM blob_files", [], |r| {
                Ok(crate::BlobDescriptor {
                    id: crate::BlobId(r.get::<_, Vec<u8>>(0)?.try_into().unwrap()),
                    sha256: r.get::<_, Vec<u8>>(1)?.try_into().unwrap(),
                    size: r.get(2)?,
                })
            })
            .unwrap()
    };
    assert_eq!(
        core.blob_status(workspace, "dev.test.blobs", vec![descriptor])
            .await
            .unwrap()[0]
            .state,
        BlobState::Present
    );
    assert_eq!(
        core.read_blob(workspace, "dev.test.blobs", descriptor, 0, 4)
            .await
            .unwrap(),
        b"keep"
    );
    core.shutdown().await.unwrap();
    drop(core);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R09
#[tokio::test]
async fn blob_record_and_key_sessions_share_actual_limits_without_blocking_membership() {
    use crate::synchronization::{LogSessionError, Refusal};
    let root = directory();
    let a = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("a")))
        .await
        .unwrap();
    let b = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("b")))
        .await
        .unwrap();
    a.sync_worker.pause_for_test(true);
    b.sync_worker.pause_for_test(true);
    a.remember_peer_address_for_test(b.transport.endpoint_address());
    b.remember_peer_address_for_test(a.transport.endpoint_address());
    let ws = a.create_workspace("Shared limits").unwrap().id();
    b.join_workspace(&a.create_workspace_invitation(ws).await.unwrap())
        .await
        .unwrap();
    assert!(Arc::ptr_eq(&a.blob_services.admission, &a.log_sync));
    assert_eq!(a.blob_services.limits.inbound_sessions, 8);
    assert_eq!(a.blob_services.limits.inbound_sessions_per_peer, 2);
    assert_eq!(crate::membership_sync::MAX_MEMBERSHIP_HANDLERS, 8);
    let mut inbound = Vec::new();
    for seed in 1..=4 {
        let peer =
            PublicIdentity::from_bytes(*SecretKey::from_bytes(&[seed; 32]).public().as_bytes())
                .unwrap();
        inbound.push(a.log_sync.take_slot(peer).unwrap());
        inbound.push(a.blob_services.admission.take_slot(peer).unwrap());
        assert!(a.log_sync.take_slot(peer).is_err());
    }
    assert_eq!(a.log_sync.active_for_test(), 8);
    assert!(
        a.blob_services
            .admission
            .take_slot(b.public_identity)
            .is_err()
    );
    let mut outbound = Vec::new();
    for _ in 0..4 {
        outbound.push(
            a.network
                .run_outbound((), |_, permit| async move { Ok(permit) })
                .await
                .unwrap(),
        );
    }
    let blob = crate::BlobDescriptor {
        id: "ab".repeat(32).parse().unwrap(),
        sha256: [1; 32],
        size: 1,
    };
    a.retain_blobs(ws, "dev.test.limits", "demand", vec![blob], true)
        .await
        .unwrap();
    assert_eq!(
        a.fetch_blob_session_for_tests(ws, "dev.test.limits", b.public_identity)
            .await,
        Err(BlobError::Capacity)
    );
    let records = crate::synchronization::client::send_log_sync(
        &a.network,
        &a.sync_services,
        b.transport.endpoint_address(),
        Arc::clone(&a.sync_services.receiver),
        ws,
        "dev.test.limits".into(),
        b.public_identity,
    )
    .await;
    assert_eq!(
        records,
        Err(LogSessionError::Refused(Refusal::Unavailable)),
        "record/key and blob clients contend for the same four real permits"
    );
    assert!(
        b.membership_session_for_test(a.transport.endpoint_address(), ws, a.public_identity)
            .await
            .is_ok(),
        "full primary ingress leaves the existing membership pool available"
    );
    assert!(
        a.membership_session_for_test(b.transport.endpoint_address(), ws, b.public_identity)
            .await
            .is_ok(),
        "full primary outbound leaves the existing extra budget available"
    );
    drop(inbound);
    drop(outbound);
    // This test has no key/authority bypass: held slots refuse before the normal
    // network gate. Successful transfer is covered by real membership tests.
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    drop((a, b));
    fs::remove_dir_all(root).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09. A membership dial that never connects must not
// leave a stopped sole holder indefinitely blocking the completed blob search.
#[tokio::test]
async fn membership_dial_timeout_does_not_starve_blob_search_after_the_only_peer_stops() {
    let root = directory();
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
    let w = a.create_workspace("Stopped peer demand").unwrap().id();
    b.join_workspace(&a.create_workspace_invitation(w).await.unwrap())
        .await
        .unwrap();
    let package = "dev.test.dead-holder";
    a.append_record(w, package, "seed", b"scope authority")
        .unwrap();
    let blob = crate::BlobDescriptor {
        id: "42".repeat(32).parse().unwrap(),
        sha256: [0; 32],
        size: 1,
    };
    b.shutdown().await.unwrap();
    drop(b);
    a.retain_blobs(w, package, "demand", vec![blob], true)
        .await
        .unwrap();
    a.pause_sync_scheduler_for_tests(false);
    let result = tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            let mut changed = a.subscribe_blob_status(w, package).unwrap();
            if a.blob_status(w, package, vec![blob]).await.unwrap()[0].state
                == BlobState::Unavailable
            {
                return;
            }
            changed.changed().await.unwrap();
        }
    })
    .await;
    let status = a.blob_status(w, package, vec![blob]).await.unwrap()[0];
    a.shutdown().await.unwrap();
    drop(a);
    fs::remove_dir_all(root).unwrap();
    assert!(
        result.is_ok(),
        "a real completed membership dial failure must let durable blob search report no holder, rather than stall forever: {status:?}"
    );
}
