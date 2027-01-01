//! Durable demand and encoded-byte resume. Only the final verified file is indexed.
use super::*;
use crate::PublicIdentity;
use std::io::{Seek, SeekFrom};

#[derive(Clone, Copy, Debug)]
pub(crate) struct Download {
    pub(crate) scope: [u8; 32],
    pub(crate) blob: BlobDescriptor,
    pub(crate) token: [u8; 16],
    pub(crate) offset: u64,
}
pub(crate) struct DownloadLease {
    store: Arc<BlobStore>,
    scope: [u8; 32],
    id: BlobId,
}
impl Drop for DownloadLease {
    fn drop(&mut self) {
        self.store
            .admission
            .lock()
            .expect("download admission")
            .receiving
            .remove(&(self.scope, self.id));
    }
}
impl BlobStore {
    fn partial_path(&self, token: [u8; 16]) -> PathBuf {
        self.root
            .join(format!("{}.part", crate::encoding::hex_encode(&token)))
    }
    /// Only this owner's old and new descriptors can have changed. Keep the
    /// token and durable offset whenever any owner still wants a download.
    pub(super) fn reconcile_demand(
        conn: &Connection,
        scope: [u8; 32],
        owner: &str,
        previous: &[Vec<u8>],
    ) -> Result<(), BlobError> {
        let mut prune = conn.prepare_cached(
            "DELETE FROM blob_downloads WHERE scope=?1 AND id=?2 AND (
                NOT EXISTS(SELECT 1 FROM blob_owners WHERE scope=?1 AND id=?2 AND fetch=1)
                OR EXISTS(SELECT 1 FROM blob_files WHERE scope=?1 AND id=?2))",
        )?;
        for id in previous {
            prune.execute(params![scope.as_slice(), id])?;
        }
        conn.execute(
            "INSERT OR IGNORE INTO blob_downloads(scope,id,token,size)
             SELECT scope,id,randomblob(16),size FROM blob_owners o
             WHERE scope=?1 AND owner=?2 AND fetch=1 AND NOT EXISTS(
                SELECT 1 FROM blob_files f WHERE f.scope=o.scope AND f.id=o.id)",
            params![scope.as_slice(), owner],
        )?;
        conn.execute("INSERT INTO blob_wakes(scope,generation) VALUES(?1,1) ON CONFLICT(scope) DO UPDATE SET generation=generation+1", [scope.as_slice()])?;
        Ok(())
    }
    /// Raises preference only for this already retained owner's desired work.
    pub(crate) fn foreground(
        &self,
        scope: [u8; 32],
        owner: &str,
        admit: &mut BlobAdmission<'_>,
    ) -> Result<bool, BlobError> {
        validate_owner(owner)?;
        let mut conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        let mut changed = false;
        admit(&mut || {
            let tx = conn.transaction()?;
            if tx.execute(
                "UPDATE blob_owners SET foreground=1,fetch=1 WHERE scope=?1 AND owner=?2 AND (foreground=0 OR fetch=0)",
                params![scope.as_slice(), owner],
            )? == 0 {
                let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM blob_owners WHERE scope=?1 AND owner=?2)",params![scope.as_slice(),owner],|r|r.get(0))?;
                return if exists { Ok(()) } else { Err(BlobError::NotPresent) };
            }
            Self::reconcile_demand(&tx, scope, owner, &[])?;
            tx.commit()?;
            changed = true;
            Ok(())
        })?;
        if changed {
            self.status_changed(scope);
        }
        Ok(changed)
    }
    // Keep downloads as the outer loop: scanning the owner index first
    // requires sorting the entire queue to choose even a single descriptor.
    pub(super) const BACKGROUND_DOWNLOAD: &str =
        "SELECT d.id,o.sha256,d.size,d.token,d.offset FROM blob_downloads d
         CROSS JOIN blob_owners o ON o.scope=d.scope AND o.id=d.id AND o.fetch=1
         WHERE d.scope=?1 AND NOT EXISTS(
             SELECT 1 FROM blob_attempts a WHERE a.scope=d.scope AND a.id=d.id
             AND a.peer=?2 AND a.generation>=?3)
         ORDER BY d.last_attempt,d.id LIMIT 1";

    pub(crate) fn next_download(
        self: &Arc<Self>,
        scope: [u8; 32],
        peer: PublicIdentity,
        generation: i64,
    ) -> Result<Option<(Download, Arc<DownloadLease>)>, BlobError> {
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        let prioritized: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM blob_owners WHERE scope=?1 AND foreground=1 AND fetch=1)",
            [scope.as_slice()],
            |r| r.get(0),
        )?;
        let query = if prioritized {
            "SELECT d.id,o.sha256,d.size,d.token,d.offset FROM blob_downloads d
             JOIN blob_owners o ON o.scope=d.scope AND o.id=d.id AND o.fetch=1
             JOIN blob_wakes w ON w.scope=d.scope
             WHERE d.scope=?1 AND NOT EXISTS(SELECT 1 FROM blob_attempts a
                WHERE a.scope=d.scope AND a.id=d.id AND a.peer=?2 AND a.generation>=?3)
             GROUP BY d.id ORDER BY (MAX(o.foreground)=w.foreground_turn) DESC,d.last_attempt,d.id LIMIT 1"
        } else {
            Self::BACKGROUND_DOWNLOAD
        };
        let row = conn
            .query_row(
                query,
                params![scope.as_slice(), peer.as_bytes().as_slice(), generation],
                |r| {
                    Ok((
                        r.get::<_, Vec<u8>>(0)?,
                        r.get::<_, Vec<u8>>(1)?,
                        r.get::<_, u64>(2)?,
                        r.get::<_, Vec<u8>>(3)?,
                        r.get::<_, u64>(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((id, sha, size, token, offset)) = row else {
            return Ok(None);
        };
        let download = Download {
            scope,
            blob: BlobDescriptor {
                id: BlobId(id.try_into().map_err(|_| BlobError::Integrity)?),
                sha256: sha.try_into().map_err(|_| BlobError::Integrity)?,
                size,
            },
            token: token.try_into().map_err(|_| BlobError::Integrity)?,
            offset,
        };
        if !self
            .admission
            .lock()
            .map_err(|_| BlobError::Closed)?
            .receiving
            .insert((scope, download.blob.id))
        {
            return Err(BlobError::Capacity);
        }
        let lease = Arc::new(DownloadLease {
            store: Arc::clone(self),
            scope,
            id: download.blob.id,
        });
        let foreground: bool = conn.query_row(
            "SELECT MAX(foreground) FROM blob_owners WHERE scope=?1 AND id=?2 AND fetch=1",
            params![scope.as_slice(), download.blob.id.0.as_slice()],
            |r| r.get(0),
        )?;
        conn.execute(
            "UPDATE blob_wakes SET foreground_turn=?2 WHERE scope=?1",
            params![scope.as_slice(), !foreground],
        )?;
        conn.execute("UPDATE blob_downloads SET last_attempt=(SELECT COALESCE(MAX(last_attempt),0)+1 FROM blob_downloads WHERE scope=?1),state=CASE WHEN state='failed' THEN state ELSE 'fetching' END WHERE scope=?1 AND id=?2",params![scope.as_slice(),download.blob.id.0.as_slice()])?;
        self.status_changed(scope);
        Ok(Some((download, lease)))
    }
    pub(super) fn current(conn: &Connection, d: Download) -> Result<bool, BlobError> {
        Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM blob_downloads d WHERE scope=?1 AND id=?2 AND token=?3 AND EXISTS(SELECT 1 FROM blob_owners o WHERE o.scope=d.scope AND o.id=d.id AND fetch=1))", params![d.scope.as_slice(),d.blob.id.0.as_slice(),d.token.as_slice()], |r|r.get(0))?)
    }
    #[cfg(test)]
    pub(crate) fn download_current(&self, d: Download) -> Result<bool, BlobError> {
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        Self::current(&conn, d)
    }
    pub(crate) fn download_cancelled(&self, d: Download) -> Result<bool, BlobError> {
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        Ok(!Self::current(&conn, d)? && !Self::indexed(&conn, d.scope, d.blob)?)
    }
    fn account_partials(&self, conn: &Connection) -> Result<(), BlobError> {
        let reserved: u64 = conn.query_row("SELECT (SELECT COALESCE(SUM(reserved),0) FROM blob_downloads WHERE reserved>0)+(SELECT COALESCE(SUM(reserved),0) FROM blob_partial_cleanup)",[],|r|r.get(0))?;
        self.admission
            .lock()
            .map_err(|_| BlobError::Closed)?
            .partials = reserved;
        Ok(())
    }
    pub(crate) fn receive_frame(
        &self,
        d: Download,
        offset: u64,
        data: &[u8],
        admit: &mut BlobAdmission<'_>,
    ) -> Result<(), BlobError> {
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        if !Self::current(&conn, d)? {
            return Err(BlobError::Closed);
        }
        let total = format::encoded_size(d.blob.size)?;
        let stored: u64 = conn.query_row(
            "SELECT offset FROM blob_downloads WHERE scope=?1 AND id=?2",
            params![d.scope.as_slice(), d.blob.id.0.as_slice()],
            |r| r.get(0),
        )?;
        if data.is_empty()
            || data.len() > 1024 * 1024
            || offset != stored
            || offset
                .checked_add(data.len() as u64)
                .is_none_or(|end| end > total)
        {
            return Err(BlobError::Integrity);
        }
        let reserved: u64 = conn.query_row(
            "SELECT reserved FROM blob_downloads WHERE scope=?1 AND id=?2",
            params![d.scope.as_slice(), d.blob.id.0.as_slice()],
            |r| r.get(0),
        )?;
        if reserved == 0 {
            let mut admission = self.admission.lock().map_err(|_| BlobError::Closed)?;
            if admission.closed {
                return Err(BlobError::Closed);
            }
            if total
                > TEMP_CAP.saturating_sub(
                    admission
                        .stranded
                        .saturating_add(admission.temporary)
                        .saturating_add(admission.partials),
                )
            {
                return Err(BlobError::Capacity);
            }
            conn.execute(
                "UPDATE blob_downloads SET reserved=?3 WHERE scope=?1 AND id=?2",
                params![d.scope.as_slice(), d.blob.id.0.as_slice(), total],
            )?;
            admission.partials += total;
        }
        let mut options = OpenOptions::new();
        options.write(true).read(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options
                .mode(0o600)
                .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(crate::storage::FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let mut file = options.open(self.partial_path(d.token))?;
        if !file.metadata()?.is_file() || file.metadata()?.len() < offset {
            return Err(BlobError::Integrity);
        }
        // A crash after write but before the offset commit leaves a disposable tail.
        file.set_len(offset)?;
        file.seek(SeekFrom::Start(offset))?;
        self.checkpoint(Boundary::StageWrite)?;
        file.write_all(data)?;
        file.sync_all()?;
        self.checkpoint(Boundary::StageSync)?;
        admit(&mut || {
            conn.execute(
                "UPDATE blob_downloads SET offset=?3 WHERE scope=?1 AND id=?2",
                params![
                    d.scope.as_slice(),
                    d.blob.id.0.as_slice(),
                    offset + data.len() as u64
                ],
            )?;
            Ok(())
        })
    }
    /// The file lease excludes owner replacement/collection through final
    /// admission. Hashing and all filesystem I/O precede the short runtime gate.
    pub(crate) fn promote_download(
        &self,
        key: &ContentKey,
        d: Download,
        admit: impl FnOnce(&mut dyn FnMut() -> Result<(), BlobError>) -> Result<(), BlobError>,
    ) -> Result<(), BlobError> {
        let mut conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        if !Self::current(&conn, d)? {
            return Err(BlobError::Closed);
        }
        let expected = format::encoded_size(d.blob.size)?;
        let offset: u64 = conn.query_row(
            "SELECT offset FROM blob_downloads WHERE scope=?1 AND id=?2",
            params![d.scope.as_slice(), d.blob.id.0.as_slice()],
            |r| r.get(0),
        )?;
        if offset != expected {
            return Err(BlobError::Integrity);
        }
        let file = File::open(self.partial_path(d.token))?;
        let mut encoded = Vec::with_capacity(expected as usize);
        file.take(expected + 1).read_to_end(&mut encoded)?;
        let plain = format::open(key, d.scope, d.blob, &encoded)?;
        let reuse = format::reuse(key, d.scope, &plain);
        let final_path = self.file_path(d.scope, d.blob.id);
        fs::rename(self.partial_path(d.token), &final_path)?;
        let result = (|| {
            self.checkpoint(Boundary::Rename)?;
            crate::storage::sync_directory(&self.root)?;
            self.checkpoint(Boundary::DirectorySync)?;
            let mut publish = || {
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                if !Self::current(&tx, d)? {
                    return Err(BlobError::Closed);
                }
                tx.execute("INSERT INTO blob_files(scope,id,sha256,size,reuse) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(scope,id) DO UPDATE SET sha256=excluded.sha256,size=excluded.size,reuse=excluded.reuse",params![d.scope.as_slice(),d.blob.id.0.as_slice(),d.blob.sha256.as_slice(),d.blob.size,reuse.as_slice()])?;
                tx.execute(
                    "DELETE FROM blob_downloads WHERE scope=?1 AND id=?2",
                    params![d.scope.as_slice(), d.blob.id.0.as_slice()],
                )?;
                tx.commit()?;
                Ok(())
            };
            admit(&mut publish)?;
            self.checkpoint(Boundary::Commit)
        })();
        if result.is_err() && !Self::indexed(&conn, d.scope, d.blob)? {
            if Self::current(&conn, d)? {
                // An ordinary failure after rename must remain resumable even
                // without restart. Uncertain committed metadata is never unlinked.
                fs::rename(&final_path, self.partial_path(d.token))?;
                crate::storage::sync_directory(&self.root)?;
            } else {
                conn.execute(
                    "INSERT OR IGNORE INTO blob_cleanup(scope,id) VALUES(?1,?2)",
                    params![d.scope.as_slice(), d.blob.id.0.as_slice()],
                )?;
                self.collect_locked(&conn)?;
            }
        }
        self.status_changed(d.scope);
        result
    }
    pub(crate) fn finish_attempt(
        &self,
        d: Download,
        peer: PublicIdentity,
        generation: i64,
        peers: &[PublicIdentity],
        error: Option<BlobError>,
    ) -> Result<(), BlobError> {
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        if !Self::current(&conn, d)? {
            return Ok(());
        }
        conn.execute("INSERT INTO blob_attempts(scope,id,peer,generation) VALUES(?1,?2,?3,?4) ON CONFLICT(scope,id,peer) DO UPDATE SET generation=excluded.generation",params![d.scope.as_slice(),d.blob.id.0.as_slice(),peer.as_bytes().as_slice(),generation])?;
        let complete = Self::pass_complete(&conn, d.scope, d.blob.id, generation, peers)?;
        let (state, reason) = match error {
            Some(BlobError::Integrity) => ("failed", "integrity"),
            Some(BlobError::Capacity) => ("failed", "capacity"),
            Some(BlobError::Storage) => ("failed", "storage"),
            _ if complete => ("unavailable", "no_peer"),
            _ => ("queued", "none"),
        };
        // A missing holder cannot disguise a prior disk/integrity failure.
        conn.execute("UPDATE blob_downloads SET state=?3,reason=?4 WHERE scope=?1 AND id=?2 AND (state!='failed' OR ?3='failed')",params![d.scope.as_slice(),d.blob.id.0.as_slice(),state,reason])?;
        if matches!(error, Some(BlobError::Integrity)) {
            fs::remove_file(self.partial_path(d.token)).or_else(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    Ok(())
                } else {
                    Err(e)
                }
            })?;
            conn.execute(
                "UPDATE blob_downloads SET offset=0,reserved=0 WHERE scope=?1 AND id=?2",
                params![d.scope.as_slice(), d.blob.id.0.as_slice()],
            )?;
            self.account_partials(&conn)?;
        }
        self.status_changed(d.scope);
        Ok(())
    }
    fn pass_complete(
        conn: &Connection,
        scope: [u8; 32],
        id: BlobId,
        generation: i64,
        peers: &[PublicIdentity],
    ) -> Result<bool, BlobError> {
        for peer in peers {
            let attempted:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM blob_attempts WHERE scope=?1 AND id=?2 AND peer=?3 AND generation>=?4)",params![scope.as_slice(),id.0.as_slice(),peer.as_bytes().as_slice(),generation],|r|r.get(0))?;
            if !attempted {
                return Ok(false);
            }
        }
        Ok(true)
    }
    /// Reconcile completed current searches with the scheduler's existing
    /// peer-unreachable observations. Unknown/reachable alternatives stay due;
    /// excluded peers retain demand and re-enter on a successful connection.
    pub(crate) fn reconcile_peer_pass(
        &self,
        workspace: crate::WorkspaceId,
        scope: Option<[u8; 32]>,
        peers: &[PublicIdentity],
    ) -> Result<(), BlobError> {
        let mut conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        let mut after: Option<(Vec<u8>, Vec<u8>)> = None;
        loop {
            let rows = {
                let mut stmt=conn.prepare("SELECT d.scope,d.id,w.generation FROM blob_downloads d JOIN blob_scopes s ON s.scope=d.scope JOIN blob_wakes w ON w.scope=d.scope WHERE s.workspace_id=?1 AND d.state!='failed' AND ((?4 IS NULL AND s.person_scope_id IS NULL) OR d.scope=?4) AND (?2 IS NULL OR (d.scope,d.id)>(?2,?3)) ORDER BY d.scope,d.id LIMIT 64")?;
                stmt.query_map(
                    params![
                        workspace.as_bytes().as_slice(),
                        after.as_ref().map(|a| a.0.as_slice()),
                        after.as_ref().map(|a| a.1.as_slice()),
                        scope.as_ref().map(|s| s.as_slice())
                    ],
                    |r| {
                        Ok((
                            r.get::<_, Vec<u8>>(0)?,
                            r.get::<_, Vec<u8>>(1)?,
                            r.get::<_, i64>(2)?,
                        ))
                    },
                )?
                .collect::<Result<Vec<_>, _>>()?
            };
            if rows.is_empty() {
                break;
            }
            // Reserve the writer before pass_complete reads from blob_attempts.
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let mut changed_scopes = std::collections::BTreeSet::new();
            for (scope, id, generation) in rows {
                after = Some((scope.clone(), id.clone()));
                let scope: [u8; 32] = scope.try_into().map_err(|_| BlobError::Integrity)?;
                let id = BlobId(id.try_into().map_err(|_| BlobError::Integrity)?);
                if self
                    .admission
                    .lock()
                    .map_err(|_| BlobError::Closed)?
                    .receiving
                    .contains(&(scope, id))
                {
                    continue;
                }
                let (state, reason) = if Self::pass_complete(&tx, scope, id, generation, peers)? {
                    ("unavailable", "no_peer")
                } else {
                    ("queued", "none")
                };
                if tx.execute("UPDATE blob_downloads SET state=?3,reason=?4 WHERE scope=?1 AND id=?2 AND state!='failed' AND (state!=?3 OR reason!=?4)",params![scope.as_slice(),id.0.as_slice(),state,reason])? > 0 {
                    changed_scopes.insert(scope);
                }
            }
            tx.commit()?;
            for scope in changed_scopes {
                self.status_changed(scope);
            }
        }
        Ok(())
    }
    pub(crate) fn open_encoded(
        &self,
        key: &ContentKey,
        scope: [u8; 32],
        blob: BlobDescriptor,
        offset: u64,
    ) -> Result<File, BlobError> {
        if offset > format::encoded_size(blob.size)? {
            return Err(BlobError::InvalidInput);
        }
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        if !Self::indexed(&conn, scope, blob)? {
            return Err(BlobError::NotPresent);
        }
        // Authenticate and range-read the same opened file, not a second
        // lookup of the path after verifying its envelope.
        let mut file = self.open_file(scope, blob.id)?;
        self.authenticate_file(&mut file, key, scope, blob)?;
        file.seek(SeekFrom::Start(offset))?;
        Ok(file)
    }
    pub(super) fn cleanup_partials(&self, conn: &Connection) -> Result<(), BlobError> {
        loop {
            let rows = {
                let mut s = conn.prepare("SELECT token FROM blob_partial_cleanup LIMIT 64")?;
                s.query_map([], |r| r.get::<_, Vec<u8>>(0))?
                    .collect::<Result<Vec<_>, _>>()?
            };
            if rows.is_empty() {
                break;
            }
            for token in rows {
                let token: [u8; 16] = token.try_into().map_err(|_| BlobError::Integrity)?;
                fs::remove_file(self.partial_path(token)).or_else(|e| {
                    if e.kind() == std::io::ErrorKind::NotFound {
                        Ok(())
                    } else {
                        Err(e)
                    }
                })?;
                crate::storage::sync_directory(&self.root)?;
                conn.execute(
                    "DELETE FROM blob_partial_cleanup WHERE token=?1",
                    [token.as_slice()],
                )?;
            }
        }
        self.account_partials(conn)
    }
    pub(super) fn recover_partials(&self, conn: &Connection) -> Result<(), BlobError> {
        let mut after: Option<Vec<u8>> = None;
        loop {
            let rows = {
                let mut s=conn.prepare("SELECT token,offset FROM blob_downloads WHERE (?1 IS NULL OR token>?1) ORDER BY token LIMIT 64")?;
                s.query_map([after.as_deref()], |r| {
                    Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, u64>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?
            };
            if rows.is_empty() {
                break;
            }
            for (token, offset) in rows {
                after = Some(token.clone());
                let token: [u8; 16] = token.try_into().map_err(|_| BlobError::Integrity)?;
                let path = self.partial_path(token);
                match fs::symlink_metadata(&path) {
                    Ok(meta)
                        if meta.is_file()
                            && !meta.file_type().is_symlink()
                            && meta.len() >= offset =>
                    {
                        let file = OpenOptions::new().write(true).open(path)?;
                        file.set_len(offset)?;
                        file.sync_all()?;
                    }
                    Ok(_) => {
                        fs::remove_file(path)?;
                        conn.execute(
                            "UPDATE blob_downloads SET offset=0,reserved=0 WHERE token=?1",
                            [token.as_slice()],
                        )?;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        conn.execute(
                            "UPDATE blob_downloads SET offset=0,reserved=0 WHERE token=?1",
                            [token.as_slice()],
                        )?;
                    }
                    Err(e) => return Err(e.into()),
                }
            }
        }
        Ok(())
    }
    pub(crate) fn cleanup_downloads(&self) -> Result<(), BlobError> {
        let conn = self.files.lock().map_err(|_| BlobError::Storage)?;
        self.cleanup_partials(&conn)
    }
}
