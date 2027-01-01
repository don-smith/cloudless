use super::*;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
};
use zeroize::Zeroizing;

mod transfer;

const TEMP_CAP: u64 = 256 * 1024 * 1024;
const IMPORT_CAP: usize = 4;
#[derive(Default)]
struct Admission {
    closed: bool,
    active: usize,
    imports: usize,
    temporary: u64,
    stranded: u64,
    partials: u64,
    receiving: std::collections::BTreeSet<([u8; 32], BlobId)>,
}
/// Filesystem leases and SQLite changes share this lock, not RuntimeState's
/// lock. A read holds a lease through authentication and range copying; a
/// collector cannot unlink the file until that lease ends.
pub(crate) struct BlobStore {
    root: PathBuf,
    files: Mutex<Connection>,
    admission: Mutex<Admission>,
    drained: Condvar,
    heads: Mutex<Option<crate::synchronization::record_subscription::SharedRecordHeads>>,
    pub(crate) changed: tokio::sync::Notify,
    #[cfg(any(test, feature = "test-hooks"))]
    fault: Mutex<Option<Boundary>>,
    #[cfg(any(test, feature = "test-hooks"))]
    pause: Mutex<Option<Pause>>,
}
#[cfg(any(test, feature = "test-hooks"))]
struct Pause {
    boundary: Boundary,
    entered: std::sync::mpsc::Sender<()>,
    resume: std::sync::mpsc::Receiver<()>,
}
pub(crate) struct Reservation {
    store: Arc<BlobStore>,
    bytes: u64,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        let mut state = self
            .store
            .admission
            .lock()
            .expect("blob admission not poisoned");
        state.active -= 1;
        if self.bytes != 0 {
            state.imports -= 1;
        }
        state.temporary -= self.bytes;
        self.store.drained.notify_all();
    }
}
struct Staging {
    path: PathBuf,
    store: Arc<BlobStore>,
    reservation: u64,
    committed: bool,
    commit_admitted: bool,
}
impl Drop for Staging {
    fn drop(&mut self) {
        if self.commit_admitted {
            if !self.committed {
                let mut admission = self
                    .store
                    .admission
                    .lock()
                    .expect("blob admission not poisoned");
                admission.stranded = admission.stranded.saturating_add(self.reservation);
            }
            return;
        }
        if let Err(error) = fs::remove_file(&self.path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            crate::diag::record("blobs::staging_cleanup", &error);
            // Failed unlink still occupies temporary capacity until recovery.
            let mut admission = self
                .store
                .admission
                .lock()
                .expect("blob admission not poisoned");
            admission.stranded = admission.stranded.saturating_add(self.reservation);
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Boundary {
    StageWrite,
    StageSync,
    Rename,
    DirectorySync,
    Commit,
    Unlink,
    CleanupSync,
    Read,
}
impl BlobStore {
    pub(crate) fn open(directory: &Path) -> Result<Arc<Self>, BlobError> {
        let root = directory.join("blobs");
        if let Ok(meta) = fs::symlink_metadata(&root)
            && (meta.file_type().is_symlink() || !meta.is_dir())
        {
            return Err(BlobError::Storage);
        }
        fs::create_dir_all(&root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        }
        let connection = Connection::open(directory.join(crate::storage::DATABASE_FILE_NAME))?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "secure_delete", "ON")?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        let store = Arc::new(Self {
            root,
            files: Mutex::new(connection),
            admission: Mutex::new(Admission::default()),
            drained: Condvar::new(),
            heads: Mutex::new(None),
            changed: tokio::sync::Notify::new(),
            #[cfg(any(test, feature = "test-hooks"))]
            fault: Mutex::new(None),
            #[cfg(any(test, feature = "test-hooks"))]
            pause: Mutex::new(None),
        });
        store.recover()?;
        Ok(store)
    }
    pub(crate) fn set_status_heads(
        &self,
        heads: crate::synchronization::record_subscription::SharedRecordHeads,
    ) {
        *self.heads.lock().expect("blob status heads") = Some(heads);
    }
    fn status_changed(&self, scope: [u8; 32]) {
        if let Some(heads) = self.heads.lock().expect("blob status heads").as_ref()
            && let Some(head) =
                crate::synchronization::record_subscription::lookup_head(heads, scope)
        {
            head.bump_revision();
        }
    }
    fn checkpoint(&self, boundary: Boundary) -> Result<(), BlobError> {
        #[cfg(any(test, feature = "test-hooks"))]
        {
            let pause = {
                let mut pending = self.pause.lock().unwrap();
                if pending.as_ref().is_some_and(|p| p.boundary == boundary) {
                    pending.take()
                } else {
                    None
                }
            };
            if let Some(pause) = pause {
                pause.entered.send(()).unwrap();
                let _ = pause.resume.recv();
            }
            let mut fault = self.fault.lock().unwrap();
            if *fault == Some(boundary) {
                *fault = None;
                return Err(std::io::Error::from(std::io::ErrorKind::StorageFull).into());
            }
        }
        let _ = boundary;
        Ok(())
    }
    #[cfg(any(test, feature = "test-hooks"))]
    pub(crate) fn pause_for_test(
        &self,
        boundary: Boundary,
    ) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (entered, observed) = std::sync::mpsc::channel();
        let (resume, receiver) = std::sync::mpsc::channel();
        *self.pause.lock().unwrap() = Some(Pause {
            boundary,
            entered,
            resume: receiver,
        });
        (observed, resume)
    }
    #[cfg(any(test, feature = "test-hooks"))]
    pub(crate) fn fail_write_for_test(&self) {
        *self.fault.lock().unwrap() = Some(Boundary::StageWrite);
    }
    fn reserve(self: &Arc<Self>, bytes: u64) -> Result<Reservation, BlobError> {
        let mut state = self.admission.lock().map_err(|_| BlobError::Closed)?;
        if state.closed {
            return Err(BlobError::Closed);
        }
        if (bytes != 0 && state.imports >= IMPORT_CAP)
            || bytes
                > TEMP_CAP.saturating_sub(
                    state
                        .temporary
                        .saturating_add(state.stranded)
                        .saturating_add(state.partials),
                )
        {
            return Err(BlobError::Capacity);
        }
        state.active += 1;
        if bytes != 0 {
            state.imports += 1;
        }
        state.temporary += bytes;
        Ok(Reservation {
            store: Arc::clone(self),
            bytes,
        })
    }
    pub(crate) fn begin_work(self: &Arc<Self>) -> Result<Reservation, BlobError> {
        self.reserve(0)
    }
    pub(crate) fn shutdown(&self) -> Result<(), BlobError> {
        let mut state = self.admission.lock().map_err(|_| BlobError::Closed)?;
        state.closed = true;
        while state.active != 0 {
            state = self.drained.wait(state).map_err(|_| BlobError::Closed)?;
        }
        Ok(())
    }
    fn file_path(&self, scope: [u8; 32], id: BlobId) -> PathBuf {
        self.root.join(format!("{}-{id}", BlobId(scope)))
    }
    fn load(
        &self,
        key: &ContentKey,
        scope: [u8; 32],
        blob: BlobDescriptor,
    ) -> Result<Zeroizing<Vec<u8>>, BlobError> {
        self.authenticate_file(&mut self.open_file(scope, blob.id)?, key, scope, blob)
    }
    fn open_file(&self, scope: [u8; 32], id: BlobId) -> Result<File, BlobError> {
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(crate::storage::FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let file = options.open(self.file_path(scope, id)).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                BlobError::NotPresent
            } else {
                BlobError::Storage
            }
        })?;
        if !file.metadata()?.is_file() {
            return Err(BlobError::Integrity);
        }
        Ok(file)
    }
    fn authenticate_file(
        &self,
        file: &mut File,
        key: &ContentKey,
        scope: [u8; 32],
        blob: BlobDescriptor,
    ) -> Result<Zeroizing<Vec<u8>>, BlobError> {
        self.checkpoint(Boundary::Read)?;
        let expected = format::encoded_size(blob.size)?;
        let mut encoded = Vec::with_capacity(expected as usize);
        file.take(expected + 1).read_to_end(&mut encoded)?;
        format::open(key, scope, blob, &encoded)
    }
    fn owner_version(conn: &Connection, scope: [u8; 32], owner: &str) -> Result<i64, BlobError> {
        Ok(conn
            .query_row(
                "SELECT version FROM blob_owner_versions WHERE scope=?1 AND owner=?2",
                params![scope.as_slice(), owner],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0))
    }
    fn compatible(conn: &Connection, scope: [u8; 32], b: BlobDescriptor) -> Result<(), BlobError> {
        let incompatible: bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM blob_owners WHERE scope=?1 AND id=?2 AND (sha256!=?3 OR size!=?4) UNION ALL SELECT 1 FROM blob_files WHERE scope=?1 AND id=?2 AND (sha256!=?3 OR size!=?4))",params![scope.as_slice(),b.id.0.as_slice(),b.sha256.as_slice(),b.size],|r|r.get(0))?;
        if incompatible {
            Err(BlobError::InvalidInput)
        } else {
            Ok(())
        }
    }
    fn attach(
        conn: &Connection,
        scope: [u8; 32],
        owner: &str,
        blob: BlobDescriptor,
        fetch: bool,
    ) -> Result<(), BlobError> {
        Self::compatible(conn, scope, blob)?;
        conn.execute("INSERT INTO blob_owners(scope,owner,id,sha256,size,fetch) VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(scope,owner,id) DO UPDATE SET fetch=excluded.fetch",params![scope.as_slice(),owner,blob.id.0.as_slice(),blob.sha256.as_slice(),blob.size,fetch])?;
        Ok(())
    }
    #[expect(
        clippy::too_many_arguments,
        reason = "file import pairs content expectations with the final scope admission"
    )]
    pub(crate) fn put(
        self: &Arc<Self>,
        key: ContentKey,
        scope: [u8; 32],
        owner: String,
        mut source: File,
        sha256: [u8; 32],
        size: u64,
        admit: &mut BlobAdmission<'_>,
    ) -> Result<BlobDescriptor, BlobError> {
        validate_owner(&owner)?;
        let encoded_size = format::encoded_size(size)?;
        // Admission belongs to the blocking closure. Dropping its async waiter
        // cannot give this reservation or shutdown fence back prematurely.
        let _reservation = self.reserve(encoded_size)?;
        let version = {
            let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
            Self::owner_version(&conn, scope, &owner)?
        };
        if !source.metadata()?.is_file() || source.metadata()?.len() != size {
            return Err(BlobError::InvalidInput);
        }
        let mut plain = Zeroizing::new(Vec::with_capacity(size as usize));
        (&mut source).take(size + 1).read_to_end(&mut plain)?;
        if plain.len() as u64 != size
            || <[u8; 32]>::from(Sha256::digest(plain.as_slice())) != sha256
        {
            return Err(BlobError::Integrity);
        }
        let reuse = format::reuse(&key, scope, &plain);
        // A hit is authenticated again from the actual file, never just the
        // index. Failed candidates stay failed and cannot be returned as hits.
        {
            let mut conn = self.files.lock().map_err(|_| BlobError::Storage)?;
            if Self::owner_version(&conn, scope, &owner)? != version {
                return Err(BlobError::Closed);
            }
            let mut after: Option<Vec<u8>> = None;
            loop {
                let candidate=conn.query_row("SELECT id FROM blob_files WHERE scope=?1 AND reuse=?2 AND (?3 IS NULL OR id>?3) ORDER BY id LIMIT 1",params![scope.as_slice(),reuse.as_slice(),after],|r|r.get::<_,Vec<u8>>(0)).optional()?;
                let Some(id) = candidate else { break };
                after = Some(id.clone());
                let b = BlobDescriptor {
                    id: BlobId(id.try_into().map_err(|_| BlobError::Integrity)?),
                    sha256,
                    size,
                };
                if self.load(&key, scope, b).is_ok() {
                    admit(&mut || {
                        let tx = conn
                            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                        Self::attach(&tx, scope, &owner, b, false)?;
                        tx.commit()?;
                        Ok(())
                    })?;
                    return Ok(b);
                }
            }
        }
        let mut prefix = [0; 16];
        getrandom::fill(&mut prefix).map_err(|_| BlobError::Storage)?;
        let encoded = format::seal(&key, scope, prefix, &plain)?;
        let blob = BlobDescriptor {
            id: BlobId(*blake3::hash(&encoded).as_bytes()),
            sha256,
            size,
        };
        // Verify the exact generated envelope before any publication.
        let _verified = format::open(&key, scope, blob, &encoded)?;
        let staging_path = self
            .root
            .join(format!("{}.tmp", BlobId(*blake3::hash(&prefix).as_bytes())));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&staging_path)?;
        let mut staging = Staging {
            path: staging_path,
            store: Arc::clone(self),
            reservation: encoded_size,
            committed: false,
            commit_admitted: false,
        };
        self.checkpoint(Boundary::StageWrite)?;
        file.write_all(&encoded)?;
        file.sync_all()?;
        self.checkpoint(Boundary::StageSync)?;
        let mut conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        if Self::owner_version(&conn, scope, &owner)? != version {
            return Err(BlobError::Closed);
        }
        let final_path = self.file_path(scope, blob.id);
        fs::rename(&staging.path, &final_path)?;
        staging.path = final_path;
        self.checkpoint(Boundary::Rename)?;
        crate::storage::sync_directory(&self.root)?;
        self.checkpoint(Boundary::DirectorySync)?;
        admit(&mut || {
            let tx = conn.transaction()?;
            tx.execute(
                "INSERT INTO blob_files(scope,id,sha256,size,reuse) VALUES(?1,?2,?3,?4,?5)",
                params![
                    scope.as_slice(),
                    blob.id.0.as_slice(),
                    sha256.as_slice(),
                    size,
                    reuse.as_slice()
                ],
            )?;
            Self::attach(&tx, scope, &owner, blob, false)?;
            // After commit admission an I/O error may have an uncertain outcome.
            // Preserve the envelope until restart reconciliation, never unlink a
            // file a committed owner might already reference.
            staging.commit_admitted = true;
            tx.commit()?;
            staging.committed = true;
            Ok(())
        })?;
        self.status_changed(scope);
        self.checkpoint(Boundary::Commit)?;
        Ok(blob)
    }
    pub(crate) fn retain(
        &self,
        scope: [u8; 32],
        owner: &str,
        blobs: &[BlobDescriptor],
        fetch: bool,
        admit: &mut BlobAdmission<'_>,
    ) -> Result<(), BlobError> {
        validate_owner(owner)?;
        validate_descriptors(blobs, 1000)?;
        let mut removed = false;
        let mut conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        admit(&mut || {
            let tx = conn.transaction()?;
            tx.execute(
                "INSERT INTO blob_owner_versions(scope,owner,version) VALUES(?1,?2,1)
                 ON CONFLICT(scope,owner) DO UPDATE SET version=version+1",
                params![scope.as_slice(), owner],
            )?;
            let previous = tx
                .prepare("DELETE FROM blob_owners WHERE scope=?1 AND owner=?2 RETURNING id")?
                .query_map(params![scope.as_slice(), owner], |row| row.get(0))?
                .collect::<rusqlite::Result<Vec<Vec<u8>>>>()?;
            removed = !previous.is_empty();
            for blob in blobs {
                Self::attach(&tx, scope, owner, *blob, fetch)?;
            }
            Self::reconcile_demand(&tx, scope, owner, &previous)?;
            tx.commit()?;
            Ok(())
        })?;
        self.changed.notify_waiters();
        self.status_changed(scope);
        // Adding a new owner cannot orphan a file or cancel a partial.
        // Explicit releases also retry cleanup after a failed unlink.
        if removed || blobs.is_empty() {
            self.cleanup_partials(&conn)?;
            self.collect_locked(&conn)?;
        }
        Ok(())
    }
    pub(crate) fn read(
        &self,
        key: &ContentKey,
        scope: [u8; 32],
        blob: BlobDescriptor,
        offset: u64,
        max: usize,
    ) -> Result<Vec<u8>, BlobError> {
        if offset > blob.size || max == 0 || max > MAX_READ {
            return Err(BlobError::InvalidInput);
        }
        validate_descriptors(&[blob], 1)?;
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        if !Self::indexed(&conn, scope, blob)? {
            return Err(BlobError::NotPresent);
        }
        let plain = self.load(key, scope, blob)?;
        Ok(plain[offset as usize..(offset as usize + max).min(plain.len())].to_vec())
    }
    fn indexed(
        conn: &Connection,
        scope: [u8; 32],
        blob: BlobDescriptor,
    ) -> Result<bool, BlobError> {
        Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM blob_files WHERE scope=?1 AND id=?2 AND sha256=?3 AND size=?4)",params![scope.as_slice(),blob.id.0.as_slice(),blob.sha256.as_slice(),blob.size],|r|r.get(0))?)
    }
    pub(crate) fn status(
        &self,
        key: Option<&ContentKey>,
        scope: [u8; 32],
        blobs: &[BlobDescriptor],
    ) -> Result<Vec<BlobStatus>, BlobError> {
        validate_descriptors(blobs, 256)?;
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        blobs.iter().map(|blob|{
            let (state,reason)=if let Some(key)=key {
                if Self::indexed(&conn,scope,*blob)? {
                    match self.load(key,scope,*blob) { Ok(_)=>(BlobState::Present,BlobReason::None),Err(BlobError::Integrity)=>(BlobState::Failed,BlobReason::Integrity),Err(_)=>(BlobState::Failed,BlobReason::Storage) }
                } else {
                    let fetch:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM blob_owners WHERE scope=?1 AND id=?2 AND fetch=1)",params![scope.as_slice(),blob.id.0.as_slice()],|r|r.get(0))?;
                    if fetch {
                        let status:Option<(String,String)>=conn.query_row("SELECT state,reason FROM blob_downloads WHERE scope=?1 AND id=?2",params![scope.as_slice(),blob.id.0.as_slice()],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
                        match status.as_ref().map(|(s,r)|(s.as_str(),r.as_str())) {
                            Some(("fetching",_))=>(BlobState::Fetching,BlobReason::None),
                            Some(("unavailable",_))=>(BlobState::Unavailable,BlobReason::NoPeer),
                            Some(("failed","integrity"))=>(BlobState::Failed,BlobReason::Integrity),
                            Some(("failed","capacity"))=>(BlobState::Failed,BlobReason::Capacity),
                            Some(("failed",_))=>(BlobState::Failed,BlobReason::Storage),
                            _=>(BlobState::Queued,BlobReason::None)
                        }
                    } else {(BlobState::Absent,BlobReason::None)}
                }
            } else {(BlobState::WaitingForKey,BlobReason::KeyMissing)};
            Ok(BlobStatus{blob:*blob,state,reason})
        }).collect()
    }
    fn collect_locked(&self, conn: &Connection) -> Result<(), BlobError> {
        loop {
            let unused = {
                let mut stmt=conn.prepare("SELECT scope,id FROM blob_files f WHERE NOT EXISTS(SELECT 1 FROM blob_owners o WHERE o.scope=f.scope AND o.id=f.id) UNION SELECT scope,id FROM blob_cleanup LIMIT 64")?;
                stmt.query_map([], |r| {
                    Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?
            };
            if unused.is_empty() {
                return Ok(());
            }
            for (scope, id) in unused {
                let scope: [u8; 32] = scope.try_into().map_err(|_| BlobError::Integrity)?;
                let id = BlobId(id.try_into().map_err(|_| BlobError::Integrity)?);
                let result = fs::remove_file(self.file_path(scope, id));
                if let Err(error) = result
                    && error.kind() != std::io::ErrorKind::NotFound
                {
                    return Err(error.into());
                }
                self.checkpoint(Boundary::Unlink)?;
                crate::storage::sync_directory(&self.root)?;
                self.checkpoint(Boundary::CleanupSync)?;
                conn.execute(
                    "DELETE FROM blob_files WHERE scope=?1 AND id=?2",
                    params![scope.as_slice(), id.0.as_slice()],
                )?;
                conn.execute(
                    "DELETE FROM blob_cleanup WHERE scope=?1 AND id=?2",
                    params![scope.as_slice(), id.0.as_slice()],
                )?;
            }
        }
    }
    fn recover(&self) -> Result<(), BlobError> {
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        // Reconcile durable offsets before trusting resumable files. A failed
        // offset commit can leave a tail; rename-before-commit can leave no part.
        self.recover_partials(&conn)?;
        // Unknown complete names are rename-before-row leftovers. No completed
        // call can reference them. Retained rows are never inferred released.
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_str().ok_or(BlobError::Storage)?;
            if !name.is_ascii() {
                return Err(BlobError::Storage);
            }
            let known = if name.len() == 129 && name.as_bytes()[64] == b'-' {
                let scope: Result<BlobId, _> = name[..64].parse();
                let id: Result<BlobId, _> = name[65..].parse();
                if let (Ok(scope), Ok(id)) = (scope, id) {
                    conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM blob_files WHERE scope=?1 AND id=?2)",
                        params![scope.0.as_slice(), id.0.as_slice()],
                        |r| r.get::<_, bool>(0),
                    )?
                } else {
                    return Err(BlobError::Storage);
                }
            } else if let Some(token) = name
                .strip_suffix(".part")
                .and_then(crate::encoding::hex_decode_fixed::<16>)
            {
                conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM blob_downloads WHERE token=?1 AND reserved>0)",
                    [token.as_slice()],
                    |r| r.get::<_, bool>(0),
                )?
            } else if name
                .strip_suffix(".tmp")
                .is_some_and(|stem| stem.parse::<BlobId>().is_ok())
            {
                false
            } else {
                return Err(BlobError::Storage);
            };
            if !known {
                fs::remove_file(entry.path())?;
            }
        }
        crate::storage::sync_directory(&self.root)?;
        // A fetching row is resumable, not evidence that a session survived.
        conn.execute(
            "UPDATE blob_downloads SET state='queued' WHERE state='fetching'",
            [],
        )?;
        self.cleanup_partials(&conn)?;
        self.collect_locked(&conn)
    }
}

#[cfg(test)]
mod tests;
