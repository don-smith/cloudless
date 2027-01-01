use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn fixture() -> (PathBuf, Arc<BlobStore>) {
    let dir = std::env::temp_dir().join(format!(
        "cloudless-blob-fault-{}-{}",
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
        &mut admit_workspace,
    )
}

// Verifies: TEAM.SYS.TRANS-R09. A deferred reader upgrading to a writer
// bypasses SQLite's busy handler. Reserve the write before reading attempts.
#[test]
fn large_folder_peer_reconcile_can_wait_for_the_runtime_writer() {
    static BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let (dir, store) = fixture();
    store
        .retain(
            [3; 32],
            "fetch",
            &[descriptor(1, 10)],
            true,
            &mut admit_workspace,
        )
        .unwrap();
    let other = Connection::open(dir.join(crate::storage::DATABASE_FILE_NAME)).unwrap();
    let ws: Vec<u8> = other
        .query_row("SELECT workspace_id FROM blob_scopes", [], |r| r.get(0))
        .unwrap();
    let ws = crate::WorkspaceId::from_bytes(ws.try_into().unwrap());
    store
        .files
        .lock()
        .unwrap()
        .busy_handler(Some(|_| {
            BUSY.store(true, Ordering::SeqCst);
            false // Observe contention deterministically, without waiting in a test.
        }))
        .unwrap();
    other
        .execute_batch("BEGIN IMMEDIATE; UPDATE blob_wakes SET generation=generation+1")
        .unwrap();
    assert_eq!(
        store.reconcile_peer_pass(ws, None, &[peer(9)]),
        Err(BlobError::Storage)
    );
    other.execute_batch("COMMIT").unwrap();
    assert!(
        BUSY.load(Ordering::SeqCst),
        "read-to-write upgrade bypassed busy handler"
    );
    store.reconcile_peer_pass(ws, None, &[peer(9)]).unwrap();
    drop(other);
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09 (large active v29 queue, including an attempted row).
#[test]
fn large_folder_upgrade_preserves_demand_and_selects_without_sorting() {
    let (dir, store) = fixture();
    let scope = [3u8; 32];
    let peer = peer(9);
    let first = descriptor(0, 128);
    store
        .retain(scope, "source", &[first], true, &mut admit_workspace)
        .unwrap();
    let token: Vec<u8> = {
        let db = store.files.lock().unwrap();
        db.execute_batch("DROP INDEX blob_owners_by_blob; DROP INDEX blob_foreground_owners;
            DROP INDEX blob_download_order; DROP INDEX blob_reserved_bytes; PRAGMA user_version=29;").unwrap();
        db.execute(
            "INSERT INTO blob_attempts(scope,id,peer,generation) VALUES(?1,?2,?3,1)",
            params![
                scope.as_slice(),
                first.id.0.as_slice(),
                peer.as_bytes().as_slice()
            ],
        )
        .unwrap();
        db.execute(
            "WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<9669)
            INSERT INTO blob_owners(scope,owner,id,sha256,size,fetch)
            SELECT ?1,printf('owner-%d',n),randomblob(32),zeroblob(32),128,1 FROM ids",
            [scope.as_slice()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO blob_downloads(scope,id,token,size)
            SELECT scope,id,randomblob(16),size FROM blob_owners WHERE owner!='source'",
            [],
        )
        .unwrap();
        db.query_row(
            "SELECT token FROM blob_downloads WHERE id=?1",
            [first.id.0.as_slice()],
            |r| r.get(0),
        )
        .unwrap()
    };
    drop(store);
    let stored = crate::storage::open(&dir, 0).unwrap();
    let db = &stored.connection;
    let queued: usize = db
        .query_row("SELECT COUNT(*) FROM blob_downloads", [], |r| r.get(0))
        .unwrap();
    assert_eq!(queued, 9670);
    let original: Vec<u8> = db
        .query_row(
            "SELECT token FROM blob_downloads WHERE id=?1",
            [first.id.0.as_slice()],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(token, original);
    let mut query = db.prepare(BlobStore::BACKGROUND_DOWNLOAD).unwrap();
    let next: Vec<u8> = query
        .query_row(
            params![scope.as_slice(), peer.as_bytes().as_slice(), 1],
            |r| r.get(0),
        )
        .unwrap();
    assert_ne!(next, first.id.0);
    let steps = query.get_status(rusqlite::StatementStatus::VmStep);
    assert!(
        steps < 200,
        "selecting one queued blob took {steps} SQLite instructions"
    );
    drop(query);
    drop(stored);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09. A batch must not fan out to every historical
// owner in the same scope. Check actual SQLite work, not machine-specific time.
#[test]
fn large_folder_retention_only_reconciles_the_changed_owner() {
    let (dir, store) = fixture();
    let scope = [3u8; 32];
    let pending = descriptor(40, 128);
    store
        .retain(scope, "previous", &[pending], true, &mut admit_workspace)
        .unwrap();
    {
        let db = store.files.lock().unwrap();
        db.execute(
            "WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<9670)
            INSERT INTO blob_owners(scope,owner,id,sha256,size,fetch)
            SELECT ?1,printf('owner-%d',n),randomblob(32),zeroblob(32),128,0 FROM ids",
            [scope.as_slice()],
        )
        .unwrap();
        let mut query = db
            .prepare(
                "SELECT EXISTS(SELECT 1 FROM blob_owners WHERE scope=?1 AND id=?2 AND fetch=1)",
            )
            .unwrap();
        let found: bool = query
            .query_row(params![scope.as_slice(), [0u8; 32].as_slice()], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(!found);
        let steps = query.get_status(rusqlite::StatementStatus::VmStep);
        assert!(
            steps < 100,
            "single blob lookup took {steps} SQLite instructions"
        );
        db.execute_batch(
            "CREATE TEMP TRIGGER no_requeue BEFORE INSERT ON blob_downloads
            WHEN EXISTS (SELECT 1 FROM blob_owners WHERE owner='previous' AND id=NEW.id)
            BEGIN SELECT RAISE(ABORT, 'requeued unrelated blob'); END;",
        )
        .unwrap();
    }
    let next = descriptor(42, 40);
    store
        .retain(scope, "new", &[next], true, &mut admit_workspace)
        .unwrap();
    store
        .retain(scope, "new", &[], false, &mut admit_workspace)
        .unwrap();
    let db = store.files.lock().unwrap();
    let left: Vec<u8> = db
        .query_row("SELECT id FROM blob_downloads", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, pending.id.0);
    drop(db);
    drop(store);
    fs::remove_dir_all(dir).unwrap();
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
    fs::write(&partial, b"CBLOB partial").unwrap();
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
            store.retain([3; 32], "one", &[], false, &mut admit_workspace),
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
    store
        .retain([3; 32], "one", &[second], true, &mut admit_workspace)
        .unwrap();
    assert!(store.read(&key(), [3; 32], first, 0, 1).is_err());
    let mut forged = second;
    forged.size += 1;
    assert_eq!(
        store.retain([3; 32], "one", &[forged], false, &mut admit_workspace),
        Err(BlobError::InvalidInput)
    );
    // The failed replacement rolled back, preserving the previous desired set.
    store
        .retain([3; 32], "two", &[], false, &mut admit_workspace)
        .unwrap();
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
        other
            .retain([3; 32], "one", &[], false, &mut admit_workspace)
            .unwrap();
        done.send(()).unwrap();
    });
    assert!(rx.try_recv().is_err());
    assert!(store.file_path([3; 32], second.id).exists());
    resume.send(()).unwrap();
    assert_eq!(reader.join().unwrap(), b"second");
    rx.recv().unwrap();
    collector.join().unwrap();
    assert!(!store.file_path([3; 32], second.id).exists());
    store
        .retain([3; 32], "one", &[], false, &mut admit_workspace)
        .unwrap();
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09
#[test]
fn download_promotion_io_failure_can_retry_without_losing_the_durable_range() {
    let (dir, store) = fixture();
    let bytes = b"retry verified encoded bytes";
    let encoded = format::seal(&key(), [3; 32], [4; 16], bytes).unwrap();
    let blob = BlobDescriptor {
        id: BlobId(*blake3::hash(&encoded).as_bytes()),
        sha256: Sha256::digest(bytes).into(),
        size: bytes.len() as u64,
    };
    store
        .retain([3; 32], "fetch", &[blob], true, &mut admit_workspace)
        .unwrap();
    let peer = crate::PublicIdentity::from_bytes(
        *iroh_base::SecretKey::from_bytes(&[9; 32])
            .public()
            .as_bytes(),
    )
    .unwrap();
    let (d, lease) = store.next_download([3; 32], peer, 1).unwrap().unwrap();
    store
        .receive_frame(d, 0, &encoded, &mut admit_workspace)
        .unwrap();
    *store.fault.lock().unwrap() = Some(Boundary::Rename);
    assert!(matches!(
        store.promote_download(&key(), d, |publish| publish()),
        Err(BlobError::Storage)
    ));
    store
        .promote_download(&key(), d, |publish| publish())
        .expect("promotion failure preserves the retryable complete range");
    assert_eq!(
        store.read(&key(), [3; 32], blob, 0, bytes.len()).unwrap(),
        bytes
    );
    drop(lease);
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

fn descriptor(seed: u8, size: u64) -> BlobDescriptor {
    BlobDescriptor {
        id: BlobId([seed; 32]),
        sha256: [seed; 32],
        size,
    }
}
fn peer(seed: u8) -> crate::PublicIdentity {
    crate::PublicIdentity::from_bytes(
        *iroh_base::SecretKey::from_bytes(&[seed; 32])
            .public()
            .as_bytes(),
    )
    .unwrap()
}

// Verifies: TEAM.SYS.TRANS-R09
#[test]
fn foreground_is_owner_scoped_coalesced_durable_and_alternates_with_background() {
    let (dir, store) = fixture();
    let shared = descriptor(10, 1);
    let foreground = descriptor(11, 1);
    let background = descriptor(12, 1);
    store
        .retain(
            [3; 32],
            "background",
            &[shared, background],
            true,
            &mut admit_workspace,
        )
        .unwrap();
    store
        .retain(
            [3; 32],
            "foreground",
            &[shared, foreground],
            false,
            &mut admit_workspace,
        )
        .unwrap();
    store
        .foreground([3; 32], "foreground", &mut admit_workspace)
        .unwrap();
    let generation = store
        .files
        .lock()
        .unwrap()
        .query_row("SELECT generation FROM blob_wakes", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap();
    store
        .foreground([3; 32], "foreground", &mut admit_workspace)
        .unwrap();
    assert_eq!(
        store
            .files
            .lock()
            .unwrap()
            .query_row("SELECT generation FROM blob_wakes", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        generation,
        "duplicate preference coalesces instead of restarting a pass"
    );
    let (first, lease) = store
        .next_download([3; 32], peer(9), generation)
        .unwrap()
        .unwrap();
    assert!([shared, foreground].contains(&first.blob));
    store
        .finish_attempt(
            first,
            peer(9),
            generation,
            &[peer(9)],
            Some(BlobError::NotPresent),
        )
        .unwrap();
    drop(lease);
    drop(store);
    let store = BlobStore::open(&dir).unwrap();
    let (second, lease) = store
        .next_download([3; 32], peer(9), generation)
        .unwrap()
        .unwrap();
    assert_eq!(
        second.blob, background,
        "background advances immediately after one foreground selection across restart"
    );
    drop(lease);
    // Replacement of one owner cannot demote the shared descriptor needed by another.
    store
        .retain(
            [3; 32],
            "background",
            &[shared, background],
            true,
            &mut admit_workspace,
        )
        .unwrap();
    assert_eq!(
        store
            .files
            .lock()
            .unwrap()
            .query_row(
                "SELECT MAX(foreground) FROM blob_owners WHERE id=?1",
                [shared.id.0.as_slice()],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        1
    );
    store
        .retain([3; 32], "foreground", &[], false, &mut admit_workspace)
        .unwrap();
    assert!(!store.download_current(first).unwrap() || first.blob == shared);
    assert_eq!(
        store
            .files
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM blob_downloads", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        2
    );
    store
        .retain([3; 32], "background", &[], false, &mut admit_workspace)
        .unwrap();
    assert!(!store.download_current(first).unwrap());
    assert_eq!(
        store.foreground([3; 32], "foreground", &mut admit_workspace),
        Err(BlobError::NotPresent)
    );
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09
#[test]
fn download_owner_replacement_fences_late_frames_and_other_owners_keep_demand() {
    let (dir, store) = fixture();
    let blob = descriptor(14, 1);
    store
        .retain([3; 32], "one", &[blob], true, &mut admit_workspace)
        .unwrap();
    store
        .retain([3; 32], "two", &[blob], true, &mut admit_workspace)
        .unwrap();
    let (d, lease) = store.next_download([3; 32], peer(9), 1).unwrap().unwrap();
    assert!(
        matches!(
            store.next_download([3; 32], peer(8), 1),
            Err(BlobError::Capacity)
        ),
        "one owned receiver per descriptor even across peers"
    );
    store
        .retain([3; 32], "one", &[], false, &mut admit_workspace)
        .unwrap();
    assert!(store.download_current(d).unwrap());
    store
        .receive_frame(d, 0, b"p", &mut admit_workspace)
        .unwrap();
    store
        .retain([3; 32], "two", &[], false, &mut admit_workspace)
        .unwrap();
    assert!(!store.download_current(d).unwrap());
    assert_eq!(
        store.receive_frame(d, 1, b"q", &mut admit_workspace),
        Err(BlobError::Closed)
    );
    drop(lease);
    store
        .retain([3; 32], "one", &[blob], true, &mut admit_workspace)
        .unwrap();
    let (new, lease) = store.next_download([3; 32], peer(9), 2).unwrap().unwrap();
    assert_ne!(new.token, d.token);
    assert_eq!(
        store.receive_frame(d, 0, b"p", &mut admit_workspace),
        Err(BlobError::Closed)
    );
    drop(lease);
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R09
#[test]
fn partial_reservations_survive_restart_share_the_import_cap_and_never_collect_retained_files() {
    let (dir, store) = fixture();
    let kept = put(&store, &dir, "kept", b"keep").unwrap();
    let blobs = (20..36)
        .map(|seed| descriptor(seed, MAX_PLAIN))
        .collect::<Vec<_>>();
    store
        .retain([3; 32], "fetch", &blobs, true, &mut admit_workspace)
        .unwrap();
    for _ in 0..15 {
        let (d, lease) = store.next_download([3; 32], peer(9), 1).unwrap().unwrap();
        store
            .receive_frame(d, 0, b"p", &mut admit_workspace)
            .unwrap();
        drop(lease);
    }
    let (d, lease) = store.next_download([3; 32], peer(9), 1).unwrap().unwrap();
    assert_eq!(
        store.receive_frame(d, 0, b"p", &mut admit_workspace),
        Err(BlobError::Capacity)
    );
    drop(lease);
    assert_eq!(
        store
            .reserve(format::encoded_size(MAX_PLAIN).unwrap())
            .err(),
        Some(BlobError::Capacity)
    );
    drop(store);
    let store = BlobStore::open(&dir).unwrap();
    assert_eq!(
        store
            .reserve(format::encoded_size(MAX_PLAIN).unwrap())
            .err(),
        Some(BlobError::Capacity)
    );
    assert_eq!(store.read(&key(), [3; 32], kept, 0, 4).unwrap(), b"keep");
    store
        .retain([3; 32], "fetch", &[], false, &mut admit_workspace)
        .unwrap();
    assert!(
        store
            .reserve(format::encoded_size(MAX_PLAIN).unwrap())
            .is_ok()
    );
    assert_eq!(store.read(&key(), [3; 32], kept, 0, 4).unwrap(), b"keep");
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09
#[test]
fn download_recovers_every_write_promotion_boundary_and_real_commit_failure() {
    for boundary in [
        Boundary::StageWrite,
        Boundary::StageSync,
        Boundary::Rename,
        Boundary::DirectorySync,
        Boundary::Commit,
    ] {
        let (dir, store) = fixture();
        let bytes = b"recover download";
        let encoded = format::seal(&key(), [3; 32], [4; 16], bytes).unwrap();
        let blob = BlobDescriptor {
            id: BlobId(*blake3::hash(&encoded).as_bytes()),
            sha256: Sha256::digest(bytes).into(),
            size: bytes.len() as u64,
        };
        store
            .retain([3; 32], "fetch", &[blob], true, &mut admit_workspace)
            .unwrap();
        let (d, lease) = store.next_download([3; 32], peer(9), 1).unwrap().unwrap();
        *store.fault.lock().unwrap() = Some(boundary);
        let result = store
            .receive_frame(d, 0, &encoded, &mut admit_workspace)
            .and_then(|()| store.promote_download(&key(), d, |publish| publish()));
        assert_eq!(result, Err(BlobError::Storage));
        drop(lease);
        drop(store);
        let store = BlobStore::open(&dir).unwrap();
        if boundary == Boundary::Commit {
            assert_eq!(
                store.read(&key(), [3; 32], blob, 0, bytes.len()).unwrap(),
                bytes
            );
        } else {
            assert_ne!(
                store.status(Some(&key()), [3; 32], &[blob]).unwrap()[0].state,
                BlobState::Present
            );
            let (d, lease) = store.next_download([3; 32], peer(9), 2).unwrap().unwrap();
            if d.offset == 0 {
                store
                    .receive_frame(d, 0, &encoded, &mut admit_workspace)
                    .unwrap();
            }
            store
                .promote_download(&key(), d, |publish| publish())
                .unwrap();
            drop(lease);
            assert_eq!(
                store.read(&key(), [3; 32], blob, 0, bytes.len()).unwrap(),
                bytes
            );
        }
        drop(store);
        fs::remove_dir_all(dir).unwrap();
    }
    let (dir, store) = fixture();
    let encoded = format::seal(&key(), [3; 32], [4; 16], b"commit").unwrap();
    let blob = BlobDescriptor {
        id: BlobId(*blake3::hash(&encoded).as_bytes()),
        sha256: Sha256::digest(b"commit").into(),
        size: 6,
    };
    store
        .retain([3; 32], "fetch", &[blob], true, &mut admit_workspace)
        .unwrap();
    let (d, lease) = store.next_download([3; 32], peer(9), 1).unwrap().unwrap();
    store
        .receive_frame(d, 0, &encoded, &mut admit_workspace)
        .unwrap();
    store.files.lock().unwrap().execute_batch("CREATE TABLE download_parent(id INTEGER PRIMARY KEY);CREATE TABLE download_child(id INTEGER REFERENCES download_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TRIGGER download_bad_commit AFTER INSERT ON blob_files BEGIN INSERT INTO download_child VALUES(1);END;").unwrap();
    assert_eq!(
        store.promote_download(&key(), d, |publish| publish()),
        Err(BlobError::Storage)
    );
    assert_ne!(
        store.status(Some(&key()), [3; 32], &[blob]).unwrap()[0].state,
        BlobState::Present
    );
    store
        .files
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER download_bad_commit;")
        .unwrap();
    store
        .promote_download(&key(), d, |publish| publish())
        .unwrap();
    drop(lease);
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.TRANS-R09
#[test]
fn pass_accounting_excludes_observed_unreachable_peers_but_keeps_reachable_alternates_and_failures()
{
    let (dir, store) = fixture();
    let blob = descriptor(41, 1);
    store
        .retain([3; 32], "demand", &[blob], true, &mut admit_workspace)
        .unwrap();
    let ws: Vec<u8> = store
        .files
        .lock()
        .unwrap()
        .query_row("SELECT workspace_id FROM blob_scopes", [], |r| r.get(0))
        .unwrap();
    let ws = crate::WorkspaceId::from_bytes(ws.try_into().unwrap());
    let (d, lease) = store.next_download([3; 32], peer(9), 1).unwrap().unwrap();
    store
        .finish_attempt(
            d,
            peer(9),
            1,
            &[peer(9), peer(8)],
            Some(BlobError::NotPresent),
        )
        .unwrap();
    drop(lease);
    store
        .reconcile_peer_pass(ws, None, &[peer(9), peer(8)])
        .unwrap();
    assert_eq!(
        store.status(Some(&key()), [3; 32], &[blob]).unwrap()[0].state,
        BlobState::Queued
    );
    store.reconcile_peer_pass(ws, None, &[peer(9)]).unwrap();
    assert_eq!(
        store.status(Some(&key()), [3; 32], &[blob]).unwrap()[0].state,
        BlobState::Unavailable
    );
    store
        .reconcile_peer_pass(ws, None, &[peer(9), peer(8)])
        .unwrap();
    assert_eq!(
        store.status(Some(&key()), [3; 32], &[blob]).unwrap()[0].state,
        BlobState::Queued
    );
    store
        .finish_attempt(d, peer(8), 1, &[peer(9), peer(8)], Some(BlobError::Storage))
        .unwrap();
    store.reconcile_peer_pass(ws, None, &[]).unwrap();
    let status = store.status(Some(&key()), [3; 32], &[blob]).unwrap()[0];
    assert_eq!(
        (status.state, status.reason),
        (BlobState::Failed, BlobReason::Storage)
    );
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

// Verifies: TEAM.SYS.PKG-R25, TEAM.SYS.TRANS-R09 (exact-scope promotion).
#[test]
fn person_scope_blob_promotion_refuses_other_scope_envelope_even_with_equal_key() {
    let (dir, store) = fixture();
    let payload = b"same expected plaintext";
    let encoded = format::seal(&key(), [4; 32], [1; 16], payload).unwrap();
    let blob = BlobDescriptor {
        id: BlobId(*blake3::hash(&encoded).as_bytes()),
        sha256: Sha256::digest(payload).into(),
        size: payload.len() as u64,
    };
    store
        .retain([3; 32], "reader", &[blob], true, &mut admit_workspace)
        .unwrap();
    let (download, lease) = store.next_download([3; 32], peer(9), 1).unwrap().unwrap();
    store
        .receive_frame(download, 0, &encoded, &mut admit_workspace)
        .unwrap();
    assert_eq!(
        store.promote_download(&key(), download, |_| panic!(
            "mismatched scope reached final admission"
        )),
        Err(BlobError::Integrity)
    );
    assert_eq!(
        store.read(&key(), [3; 32], blob, 0, 1),
        Err(BlobError::NotPresent)
    );
    assert!(!store.file_path([3; 32], blob.id).exists());
    // Windows refuses to delete a database that is still open.
    drop((lease, store));
    fs::remove_dir_all(dir).unwrap();
}
