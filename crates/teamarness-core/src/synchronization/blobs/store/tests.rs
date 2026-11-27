use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn fixture() -> (PathBuf, Arc<BlobStore>) {
    let dir = std::env::temp_dir().join(format!(
        "teamarness-blob-fault-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut stored = crate::storage::open(&dir, 0).unwrap();
    let workspace =
        crate::workspace::create(&mut stored.connection, &stored.secret_key, "Blobs", 0).unwrap();
    stored
        .connection
        .execute(
            "INSERT INTO blob_scopes(scope,workspace_id,package) VALUES(?1,?2,?3)",
            params![
                [3u8; 32].as_slice(),
                workspace.id().as_bytes().as_slice(),
                "dev.test.blobs"
            ],
        )
        .unwrap();
    drop(stored);
    let store = BlobStore::open(&dir).unwrap();
    (dir, store)
}
fn input(dir: &Path, bytes: &[u8]) -> File {
    let path = dir.join("source");
    fs::write(&path, bytes).unwrap();
    File::open(path).unwrap()
}
fn key() -> ContentKey {
    ContentKey::from_column(vec![42; 32]).unwrap()
}
fn put(
    store: &Arc<BlobStore>,
    dir: &Path,
    owner: &str,
    bytes: &[u8],
) -> Result<BlobDescriptor, BlobError> {
    store.put(
        key(),
        [3; 32],
        owner.into(),
        input(dir, bytes),
        Sha256::digest(bytes).into(),
        bytes.len() as u64,
    )
}

#[test]
fn failed_database_commit_and_interrupted_files_recover_without_partial_presence() {
    let (dir, store) = fixture();
    let kept = put(&store, &dir, "kept", b"keep").unwrap();
    {
        let db = store.files.lock().unwrap();
        db.execute_batch("CREATE TABLE blob_test_parent(id INTEGER PRIMARY KEY); CREATE TABLE blob_test_child(id INTEGER REFERENCES blob_test_parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER blob_test_bad_commit AFTER INSERT ON blob_files BEGIN INSERT INTO blob_test_child VALUES(99); END;").unwrap();
    }
    assert_eq!(
        put(&store, &dir, "failed", b"failed"),
        Err(BlobError::Storage)
    );
    assert_eq!(
        store.admission.lock().unwrap().stranded,
        format::encoded_size(6).unwrap()
    );
    drop(store);
    // Simulate process death leaving a partial temporary file rather than an
    // ordinary error return, whose RAII cleanup would already remove it.
    let partial = dir.join("blobs").join(format!("{}.tmp", BlobId([55; 32])));
    fs::write(&partial, b"TBLOB partial").unwrap();
    let store = BlobStore::open(&dir).unwrap();
    assert_eq!(fs::read_dir(dir.join("blobs")).unwrap().count(), 1);
    assert_eq!(store.read(&key(), [3; 32], kept, 0, 4).unwrap(), b"keep");
    assert_eq!(
        store
            .files
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM blob_owners", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

#[cfg(unix)]
#[test]
fn failed_temporary_unlink_keeps_its_capacity_charged_until_recovery() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, store) = fixture();
    let path = store.root.join(format!("{}.tmp", BlobId([56; 32])));
    let reservation = store.reserve(TEMP_CAP).unwrap();
    fs::write(&path, b"partial").unwrap();
    let staging = Staging {
        path: path.clone(),
        store: Arc::clone(&store),
        reservation: TEMP_CAP,
        committed: false,
        commit_admitted: false,
    };
    fs::set_permissions(&store.root, fs::Permissions::from_mode(0o500)).unwrap();
    drop(staging);
    drop(reservation);
    assert!(path.exists());
    assert_eq!(store.reserve(1).err(), Some(BlobError::Capacity));
    fs::set_permissions(&store.root, fs::Permissions::from_mode(0o700)).unwrap();
    drop(store);
    let store = BlobStore::open(&dir).unwrap();
    assert!(!path.exists());
    assert!(store.reserve(TEMP_CAP).is_ok());
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn promotion_and_collection_recover_at_every_io_database_boundary() {
    for boundary in [
        Boundary::StageWrite,
        Boundary::StageSync,
        Boundary::Rename,
        Boundary::DirectorySync,
        Boundary::Commit,
    ] {
        let (dir, store) = fixture();
        let kept = put(&store, &dir, "kept", b"keep").unwrap();
        *store.fault.lock().unwrap() = Some(boundary);
        assert_eq!(put(&store, &dir, "new", b"new"), Err(BlobError::Storage));
        drop(store);
        let store = BlobStore::open(&dir).unwrap();
        assert_eq!(store.read(&key(), [3; 32], kept, 0, 4).unwrap(), b"keep");
        let conn = store.files.lock().unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM blob_files", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, if boundary == Boundary::Commit { 2 } else { 1 });
        drop(conn);
        drop(store);
        fs::remove_dir_all(dir).unwrap();
    }
    for boundary in [Boundary::Unlink, Boundary::CleanupSync] {
        let (dir, store) = fixture();
        let blob = put(&store, &dir, "one", b"gone").unwrap();
        *store.fault.lock().unwrap() = Some(boundary);
        assert_eq!(
            store.retain([3; 32], "one", &[], false),
            Err(BlobError::Storage)
        );
        drop(store);
        let store = BlobStore::open(&dir).unwrap();
        assert_eq!(
            store.status(Some(&key()), [3; 32], &[blob]).unwrap()[0].state,
            BlobState::Absent
        );
        assert_eq!(fs::read_dir(dir.join("blobs")).unwrap().count(), 0);
        drop(store);
        fs::remove_dir_all(dir).unwrap();
    }
}
#[test]
fn temporary_reservations_and_shutdown_keep_owned_work_until_it_drains() {
    let (dir, store) = fixture();
    let kept = put(&store, &dir, "kept", b"keep").unwrap();
    let a = store.reserve(TEMP_CAP).unwrap();
    assert_eq!(store.reserve(1).err(), Some(BlobError::Capacity));
    drop(a);
    let reservations: Vec<_> = (0..4).map(|_| store.reserve(146).unwrap()).collect();
    assert_eq!(
        put(&store, &dir, "extra", b"extra"),
        Err(BlobError::Capacity)
    );
    assert_eq!(store.read(&key(), [3; 32], kept, 0, 4).unwrap(), b"keep");
    drop(reservations);
    let lease = store.begin_work().unwrap();
    let background = Arc::clone(&store);
    let (entered, rx) = std::sync::mpsc::channel();
    let (finished, done) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || {
        entered.send(()).unwrap();
        background.shutdown().unwrap();
        finished.send(()).unwrap();
    });
    rx.recv().unwrap();
    assert!(done.try_recv().is_err());
    drop(lease);
    done.recv().unwrap();
    thread.join().unwrap();
    assert_eq!(store.begin_work().err(), Some(BlobError::Closed));
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn stale_reuse_and_changed_files_never_report_present_and_can_be_reimported() {
    let (dir, store) = fixture();
    let first = put(&store, &dir, "one", b"same").unwrap();
    fs::write(store.file_path([3; 32], first.id), b"broken").unwrap();
    assert_eq!(
        store.status(Some(&key()), [3; 32], &[first]).unwrap()[0].state,
        BlobState::Failed
    );
    let second = put(&store, &dir, "two", b"same").unwrap();
    assert_ne!(first.id, second.id);
    fs::remove_file(store.file_path([3; 32], second.id)).unwrap();
    assert_eq!(
        store.status(Some(&key()), [3; 32], &[second]).unwrap()[0].state,
        BlobState::Failed
    );
    let third = put(&store, &dir, "three", b"same").unwrap();
    assert_ne!(third.id, second.id);
    assert_eq!(store.read(&key(), [3; 32], third, 0, 4).unwrap(), b"same");
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn owner_replacement_is_atomic_and_read_leases_exclude_collection() {
    let (dir, store) = fixture();
    let first = put(&store, &dir, "one", b"first").unwrap();
    let second = put(&store, &dir, "two", b"second").unwrap();
    store.retain([3; 32], "one", &[second], true).unwrap();
    assert!(store.read(&key(), [3; 32], first, 0, 1).is_err());
    let mut forged = second;
    forged.size += 1;
    assert_eq!(
        store.retain([3; 32], "one", &[forged], false),
        Err(BlobError::InvalidInput)
    );
    // The failed replacement rolled back, preserving the previous desired set.
    store.retain([3; 32], "two", &[], false).unwrap();
    assert_eq!(
        store.read(&key(), [3; 32], second, 0, 6).unwrap(),
        b"second"
    );
    let (reading, resume) = store.pause_for_test(Boundary::Read);
    let reader_store = Arc::clone(&store);
    let reader =
        std::thread::spawn(move || reader_store.read(&key(), [3; 32], second, 0, 6).unwrap());
    reading.recv().unwrap();
    let other = Arc::clone(&store);
    let (done, rx) = std::sync::mpsc::channel();
    let collector = std::thread::spawn(move || {
        other.retain([3; 32], "one", &[], false).unwrap();
        done.send(()).unwrap();
    });
    assert!(rx.try_recv().is_err());
    assert!(store.file_path([3; 32], second.id).exists());
    resume.send(()).unwrap();
    assert_eq!(reader.join().unwrap(), b"second");
    rx.recv().unwrap();
    collector.join().unwrap();
    assert!(!store.file_path([3; 32], second.id).exists());
    store.retain([3; 32], "one", &[], false).unwrap();
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}
