//! Private exact-byte intents, retention receipts, and local continuation transactions.
use super::*;
use crate::snapshots::{ArchiveRequest, ContinueRequest, DomainRecord, PublishRequest, Snapshot};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use teamarness_package_sdk::capabilities::blobs::BlobDescriptor;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Capture {
    pub exhibit_id: String,
    pub title: String,
    pub entry: String,
    pub files: Vec<DraftFile>,
    pub base: Option<String>,
    pub root: Option<String>,
    pub nonce: [u8; 16],
    /// The captured revision's edit time; absent in captures made before it was recorded.
    #[serde(default)]
    pub edited_at: Option<i64>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Intent {
    pub operation_id: String,
    pub kind: String,
    pub author: String,
    pub principal: Option<String>,
    pub draft_id: Option<String>,
    pub incarnation: Option<String>,
    pub revision: Option<u64>,
    pub branch: Option<i64>,
    pub capture: Option<Capture>,
    pub canonical: Option<Vec<u8>>,
    pub state: String,
    pub admitted_generation: Option<String>,
    pub record_id: Option<String>,
    pub root_id: Option<String>,
    pub error_code: Option<String>,
}
pub(crate) fn operation_bytes(op: &str) -> Result<[u8; 16], ExhibitsError> {
    if op.len() != 32
        || !op
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(ExhibitsError::InvalidRequest);
    }
    let mut bytes = [0; 16];
    for (n, p) in op.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        bytes[n] = u8::from_str_radix(std::str::from_utf8(p).map_err(fault("operation_utf8"))?, 16)
            .map_err(fault("operation_hex"))?;
    }
    Ok(bytes)
}
fn payload(v: Value) -> String {
    hex(&Sha256::digest(v.to_string().as_bytes()))
}
fn intent(db: &Connection, op: &str) -> Result<Option<Intent>, ExhibitsError> {
    db.query_row("SELECT operation_id,kind,author,principal,draft_id,incarnation,revision,branch,capture,canonical,state,admitted_generation,record_id,root_id,error_code FROM command_intents WHERE operation_id=?1",[op],|r|{
        let capture:Option<String>=r.get(8)?;
        Ok((Intent{operation_id:r.get(0)?,kind:r.get(1)?,author:r.get(2)?,principal:r.get(3)?,draft_id:r.get(4)?,incarnation:r.get(5)?,revision:r.get::<_,Option<i64>>(6)?.map(to_u64),branch:r.get(7)?,capture:None,canonical:r.get(9)?,state:r.get(10)?,admitted_generation:r.get(11)?,record_id:r.get(12)?,root_id:r.get(13)?,error_code:r.get(14)?},capture))
    }).optional().map_err(fault("intent_read"))?.map(|(mut i,c)| {i.capture=c.map(|c|serde_json::from_str(&c).map_err(fault("intent_capture_decode"))).transpose()?;Ok(i)}).transpose()
}
fn existing(db: &Connection, op: &str, digest: &str) -> Result<Option<Intent>, ExhibitsError> {
    operation_bytes(op)?;
    // One operation namespace also includes the existing local-command tombstones.
    let local: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM local_command_receipts WHERE operation_id=?1)",
            [op],
            |r| r.get(0),
        )
        .map_err(fault("intent_local_conflict"))?;
    if local {
        return Err(ExhibitsError::OperationConflict);
    }
    let old: Option<String> = db
        .query_row(
            "SELECT payload_digest FROM command_intents WHERE operation_id=?1",
            [op],
            |r| r.get(0),
        )
        .optional()
        .map_err(fault("intent_digest"))?;
    if let Some(old) = old {
        if old != digest {
            return Err(ExhibitsError::OperationConflict);
        }
        return intent(db, op);
    }
    Ok(None)
}
impl ExhibitStore {
    pub(crate) fn command_generation(&self) -> Result<String, ExhibitsError> {
        self.lock()
            .query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))
            .map_err(fault("command_generation"))
    }
    pub(crate) fn command_intent(&self, op: &str) -> Result<Option<Intent>, ExhibitsError> {
        operation_bytes(op)?;
        intent(&self.lock(), op)
    }
    pub(crate) fn publication_pending(&self, id: &str) -> Result<Option<Intent>, ExhibitsError> {
        validate_id(id)?;
        let db = self.lock();
        let op:Option<String>=db.query_row("SELECT operation_id FROM command_intents WHERE kind='publish' AND draft_id=?1 AND state NOT IN ('complete','cancelled')",[id],|r|r.get(0)).optional().map_err(fault("publication_pending_status"))?;
        op.map(|op| intent(&db, &op)?.ok_or(ExhibitsError::Storage))
            .transpose()
    }
    pub(crate) fn intent_error(&self, op: &str, code: &str) -> Result<(), ExhibitsError> {
        self.lock()
            .execute(
                "UPDATE command_intents SET error_code=?2 WHERE operation_id=?1",
                params![op, code.chars().take(128).collect::<String>()],
            )
            .map_err(fault("intent_error"))?;
        Ok(())
    }
    pub(crate) fn pending_intents(&self, after: &str) -> Result<Vec<Intent>, ExhibitsError> {
        let db = self.lock();
        let mut q=db.prepare("SELECT operation_id FROM command_intents WHERE (state NOT IN ('complete','cancelled') OR (state='cancelled' AND capture IS NOT NULL)) AND operation_id>?1 ORDER BY operation_id LIMIT 32").map_err(fault("pending_prepare"))?;
        let ids = q
            .query_map([after], |r| r.get::<_, String>(0))
            .map_err(fault("pending_query"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(fault("pending_rows"))?;
        ids.into_iter()
            .map(|id| intent(&db, &id)?.ok_or(ExhibitsError::Storage))
            .collect()
    }
    pub(crate) fn capture_publication(
        &self,
        r: &PublishRequest,
        author: &Author,
        lineage: Option<(String, String)>,
    ) -> Result<Intent, ExhibitsError> {
        if author.kind != "person" {
            return Err(ExhibitsError::ActorUnauthorized);
        }
        validate_id(&r.exhibit_id)?;
        let digest = payload(json!(["publish", r, author.identity]));
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("capture_begin"))?;
        if let Some(old) = existing(&tx, &r.operation_id, &digest)? {
            return Ok(old);
        }
        ensure_no_publication(&tx, &r.exhibit_id)?;
        history::guard(&tx, &r.exhibit_id, &r.incarnation, None)?;
        let m = history::revision_manifest(&tx, &r.incarnation, r.revision, 0, MAX_FILES)?;
        let (branch, base, root): (i64, Option<String>, Option<String>) = tx
            .query_row(
                "SELECT branch,snapshot_id,root_id FROM draft_lineage WHERE incarnation=?1",
                [&r.incarnation],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(fault("capture_lineage"))?;
        let selected = if r.revision == current_revision(&tx, &r.exhibit_id)? {
            base.zip(root)
        } else {
            revision_lineage(&tx, &r.incarnation, r.revision)?
        };
        // The caller resolves ancestry/conflicts against the authenticated projection.
        if selected != lineage {
            return Err(ExhibitsError::IdentityConflict);
        }
        let nonce_hex: String = tx
            .query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))
            .map_err(fault("snapshot_nonce"))?;
        let (base, root) = selected.map_or((None, None), |(b, r)| (Some(b), Some(r)));
        let capture = Capture {
            exhibit_id: r.exhibit_id.clone(),
            title: m.title,
            entry: m.entry,
            files: m.files,
            base,
            root,
            nonce: operation_bytes(&nonce_hex)?,
            edited_at: Some(m.updated_at),
        };
        let text = serde_json::to_string(&capture).map_err(fault("capture_encode"))?;
        tx.execute("INSERT INTO command_intents(operation_id,payload_digest,kind,author,draft_id,incarnation,revision,branch,capture,state) VALUES(?1,?2,'publish',?3,?4,?5,?6,?7,?8,'captured')",params![r.operation_id,digest,author.identity,r.exhibit_id,r.incarnation,to_i64(r.revision),branch,text]).map_err(fault("capture_insert"))?;
        for f in &capture.files {
            tx.execute(
                "INSERT OR IGNORE INTO operation_files VALUES(?1,?2)",
                params![r.operation_id, f.sha256],
            )
            .map_err(fault("capture_hold"))?;
        }
        reconcile_references(&tx, (self.clock)())?;
        tx.commit().map_err(fault("capture_commit"))?;
        intent(&db, &r.operation_id)?.ok_or(ExhibitsError::Storage)
    }
    /// Each revision of `incarnation` this Installation shared or is sharing, with `true` once
    /// the Snapshot is committed and its Snapshot ID once known. Cancelled publications are
    /// omitted.
    pub(crate) fn revision_publications(
        &self,
        incarnation: &str,
    ) -> Result<Vec<(u64, bool, Option<String>)>, ExhibitsError> {
        let db = self.lock();
        let mut statement = db
            .prepare("SELECT revision, state IN ('committed','complete'), record_id FROM command_intents WHERE kind='publish' AND incarnation=?1 AND state<>'cancelled' AND revision IS NOT NULL")
            .map_err(fault("revision_publications"))?;
        statement
            .query_map([incarnation], |r| {
                Ok((to_u64(r.get(0)?), r.get(1)?, r.get(2)?))
            })
            .map_err(fault("revision_publications"))?
            .collect::<Result<_, _>>()
            .map_err(fault("revision_publications"))
    }
    pub(crate) fn publication_lineage(
        &self,
        r: &PublishRequest,
    ) -> Result<Option<(String, String)>, ExhibitsError> {
        let db = self.lock();
        history::guard(&db, &r.exhibit_id, &r.incarnation, None)?;
        if r.revision == current_revision(&db, &r.exhibit_id)? {
            let (b, root): (Option<String>, Option<String>) = db
                .query_row(
                    "SELECT snapshot_id,root_id FROM draft_lineage WHERE incarnation=?1",
                    [&r.incarnation],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(fault("publication_lineage"))?;
            Ok(b.zip(root))
        } else {
            revision_lineage(&db, &r.incarnation, r.revision)
        }
    }
    pub(crate) fn capture_archive(
        &self,
        r: &ArchiveRequest,
        author: &Author,
        principal: Option<&str>,
    ) -> Result<Intent, ExhibitsError> {
        let canonical = DomainRecord::Archive {
            author: author.identity.clone(),
            target: r.snapshot_id.clone(),
            archived: r.archived,
            operation_id: operation_bytes(&r.operation_id)?,
        }
        .encode()?;
        let digest = payload(json!([
            "archive",
            r,
            author.kind,
            author.identity,
            principal
        ]));
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("archive_begin"))?;
        if let Some(old) = existing(&tx, &r.operation_id, &digest)? {
            return Ok(old);
        }
        tx.execute("INSERT INTO command_intents(operation_id,payload_digest,kind,author,principal,canonical,state) VALUES(?1,?2,'archive',?3,?4,?5,'ready')",params![r.operation_id,digest,author.identity,principal,canonical]).map_err(fault("archive_intent"))?;
        tx.commit().map_err(fault("archive_commit"))?;
        intent(&db, &r.operation_id)?.ok_or(ExhibitsError::Storage)
    }
    pub(crate) fn imported_blobs(&self, op: &str) -> Result<Vec<BlobDescriptor>, ExhibitsError> {
        let db = self.lock();
        let mut q=db.prepare("SELECT blob_id,sha256,size FROM publication_blobs WHERE operation_id=?1 ORDER BY sha256").map_err(fault("imports_prepare"))?;
        q.query_map([op], |r| {
            Ok(BlobDescriptor {
                blob_id: r.get(0)?,
                sha256: r.get(1)?,
                size: to_u64(r.get(2)?),
            })
        })
        .map_err(fault("imports_query"))?
        .collect::<Result<_, _>>()
        .map_err(fault("imports_rows"))
    }
    pub(crate) fn save_import(&self, op: &str, b: &BlobDescriptor) -> Result<(), ExhibitsError> {
        self.lock().execute("INSERT INTO publication_blobs VALUES(?1,?2,?3,?4) ON CONFLICT(operation_id,sha256) DO NOTHING",params![op,b.sha256,b.blob_id,to_i64(b.size)]).map_err(fault("save_import"))?;
        Ok(())
    }
    pub(crate) fn ready_intent(&self, op: &str, bytes: &[u8]) -> Result<(), ExhibitsError> {
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("ready_begin"))?;
        let i = intent(&tx, op)?.ok_or(ExhibitsError::NotFound)?;
        if i.canonical.as_ref().is_some_and(|c| c != bytes) {
            return Err(ExhibitsError::OperationConflict);
        }
        tx.execute("UPDATE command_intents SET canonical=?2,state='ready' WHERE operation_id=?1 AND state='captured'",params![op,bytes]).map_err(fault("intent_ready"))?;
        tx.commit().map_err(fault("ready_commit"))
    }
    pub(crate) fn admit_intent(&self, op: &str, generation: &str) -> Result<(), ExhibitsError> {
        self.lock().execute("UPDATE command_intents SET state='admitted',admitted_generation=?2 WHERE operation_id=?1 AND state IN ('ready','admitted')",params![op,generation]).map_err(fault("intent_admit"))?;
        Ok(())
    }
    pub(crate) fn committed_intent(
        &self,
        op: &str,
        id: &str,
        root: Option<&str>,
    ) -> Result<(), ExhibitsError> {
        self.lock().execute("UPDATE command_intents SET state='committed',record_id=?2,root_id=?3 WHERE operation_id=?1 AND state NOT IN ('cancelled','complete')",params![op,id,root]).map_err(fault("intent_committed"))?;
        Ok(())
    }
    pub(crate) fn finish_intent(&self, op: &str) -> Result<(), ExhibitsError> {
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("finish_begin"))?;
        let i = intent(&tx, op)?.ok_or(ExhibitsError::NotFound)?;
        if i.state != "committed" && i.state != "cancelled" {
            return Err(ExhibitsError::PublicationPending);
        }
        if i.kind == "publish" && i.state == "committed" {
            tx.execute("UPDATE draft_lineage SET snapshot_id=?2,root_id=?3 WHERE incarnation=?1 AND branch=?4",params![i.incarnation,i.record_id,i.root_id,i.branch]).map_err(fault("advance_lineage"))?;
        }
        tx.execute("DELETE FROM operation_files WHERE operation_id=?1", [op])
            .map_err(fault("finish_files"))?;
        tx.execute("DELETE FROM publication_blobs WHERE operation_id=?1", [op])
            .map_err(fault("finish_blobs"))?;
        tx.execute("UPDATE command_intents SET state=CASE WHEN state='cancelled' THEN state ELSE 'complete' END,capture=NULL,canonical=NULL,error_code=NULL WHERE operation_id=?1",[op]).map_err(fault("finish_intent"))?;
        reconcile_references(&tx, (self.clock)())?;
        tx.commit().map_err(fault("finish_commit"))
    }
    pub(crate) fn cancel_publication(
        &self,
        op: &str,
        author: &Author,
    ) -> Result<(), ExhibitsError> {
        let db = self.lock();
        let i = intent(&db, op)?.ok_or(ExhibitsError::NotFound)?;
        if i.kind != "publish" || i.author != author.identity || author.kind != "person" {
            return Err(ExhibitsError::ActorUnauthorized);
        }
        if !matches!(i.state.as_str(), "captured" | "ready" | "cancelled") {
            return Err(ExhibitsError::PublicationPending);
        }
        db.execute(
            "UPDATE command_intents SET state='cancelled' WHERE operation_id=?1",
            [op],
        )
        .map_err(fault("intent_cancel"))?;
        Ok(())
    }
    pub(crate) fn retention_policy(
        &self,
        id: &str,
        removed: bool,
        op: &str,
        author: &Author,
    ) -> Result<(), ExhibitsError> {
        let digest = payload(json!([
            "retention",
            id,
            removed,
            author.kind,
            author.identity
        ]));
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("policy_begin"))?;
        if history::receipt(&tx, op, &digest)?.is_some() {
            return Ok(());
        }
        let changed=tx.execute("UPDATE snapshot_owners SET removed=?2,close_pending=?2,policy_version=policy_version+1,dirty=1 WHERE snapshot_id=?1",params![id,removed]).map_err(fault("policy_update"))?;
        if changed != 1 {
            return Err(ExhibitsError::NotFound);
        }
        history::save_receipt(&tx, op, &digest, "accepted")?;
        tx.commit().map_err(fault("policy_commit"))
    }
    pub(crate) fn close_confirmed(&self, id: &str) -> Result<(), ExhibitsError> {
        self.lock()
            .execute(
                "UPDATE snapshot_owners SET close_pending=0 WHERE snapshot_id=?1",
                [id],
            )
            .map_err(fault("snapshot_close_confirmed"))?;
        Ok(())
    }
    pub(crate) fn shared_generation_start(&self) -> Result<(), ExhibitsError> {
        self.lock()
            .execute("UPDATE snapshot_owners SET close_pending=0,dirty=1", [])
            .map_err(fault("snapshot_generation_start"))?;
        Ok(())
    }
    pub(crate) fn owner_dirty(&self, id: &str) -> Result<(), ExhibitsError> {
        self.lock()
            .execute(
                "UPDATE snapshot_owners SET dirty=1 WHERE snapshot_id=?1",
                [id],
            )
            .map_err(fault("snapshot_owner_dirty"))?;
        Ok(())
    }
    pub(crate) fn continue_receipt(
        &self,
        r: &ContinueRequest,
        author: &Author,
    ) -> Result<Option<u64>, ExhibitsError> {
        history::receipt(&self.lock(), &r.operation_id, &continue_digest(r, author))?
            .map(|s| s.parse().map_err(fault("continue_receipt")))
            .transpose()
    }
    pub(crate) fn commit_continuation(
        &self,
        r: &ContinueRequest,
        s: &Snapshot,
        root: &str,
        author: &Author,
    ) -> Result<u64, ExhibitsError> {
        validate_id(&r.exhibit_id)?;
        if let Some(title) = &r.title {
            validate_title(title)?;
        }
        if let Some(revision) = self.continue_receipt(r, author)? {
            return Ok(revision);
        }
        // A pre-existing SHA-addressed path is not itself proof of verified plaintext.
        // Hash outside the SQLite lock; recheck presence/size inside the commit below.
        for file in &s.files {
            let mut input = fs::File::open(self.complete_path(&file.sha256))
                .map_err(fault("continue_verify_open"))?;
            let mut hasher = Sha256::new();
            let mut size = 0u64;
            let mut buffer = [0; 65536];
            loop {
                let n = input
                    .read(&mut buffer)
                    .map_err(fault("continue_verify_read"))?;
                if n == 0 {
                    break;
                }
                size += n as u64;
                if size > file.size {
                    return Err(ExhibitsError::ContentMismatch);
                }
                hasher.update(&buffer[..n]);
            }
            if size != file.size || hex(&hasher.finalize()) != file.sha256 {
                return Err(ExhibitsError::ContentMismatch);
            }
        }
        let digest = continue_digest(r, author);
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("continue_begin"))?;
        if let Some(old) = history::receipt(&tx, &r.operation_id, &digest)? {
            return old.parse().map_err(fault("continue_result"));
        }
        ensure_no_publication(&tx, &r.exhibit_id)?;
        let current = current_revision(&tx, &r.exhibit_id)?;
        if current != r.expected_revision {
            return Err(ExhibitsError::RevisionConflict { current });
        }
        match (&r.incarnation, current) {
            (None, 0) => {}
            (Some(i), n) if n > 0 => history::guard(&tx, &r.exhibit_id, i, Some(current))?,
            _ => return Err(ExhibitsError::IncarnationConflict),
        }
        for f in &s.files {
            if self.complete_size(&f.sha256)? != Some(f.size) {
                return Err(ExhibitsError::ContentMismatch);
            }
        }
        let revision = current
            .checked_add(1)
            .filter(|r| *r <= i64::MAX as u64)
            .ok_or(ExhibitsError::Storage)?;
        let now = next_timestamp(&tx, (self.clock)())?;
        tx.execute("INSERT INTO drafts(id,title,entry,revision,created_at,updated_at,updated_by_kind,updated_by,incarnation) VALUES(?1,?2,?3,?4,?5,?5,?6,?7,lower(hex(randomblob(16)))) ON CONFLICT(id) DO UPDATE SET title=excluded.title,entry=excluded.entry,revision=excluded.revision,updated_at=excluded.updated_at,updated_by_kind=excluded.updated_by_kind,updated_by=excluded.updated_by",params![r.exhibit_id,r.title.as_deref().unwrap_or(&s.title),s.entry,to_i64(revision),now,author.kind,author.identity]).map_err(fault("continue_head"))?;
        tx.execute("DELETE FROM draft_files WHERE draft_id=?1", [&r.exhibit_id])
            .map_err(fault("continue_clear"))?;
        for f in &s.files {
            tx.execute(
                "INSERT INTO draft_files VALUES(?1,?2,?3,?4)",
                params![r.exhibit_id, f.path, f.sha256, to_i64(f.size)],
            )
            .map_err(fault("continue_files"))?;
        }
        history::capture_head(&tx, &r.exhibit_id, "update", None)?;
        let inc = history::incarnation_of(&tx, &r.exhibit_id)?;
        let same = r.exhibit_id == s.exhibit_id;
        tx.execute("UPDATE revision_lineage SET provenance_snapshot=?3,provenance_root=?4,snapshot_id=?5,root_id=?6 WHERE incarnation=?1 AND revision=?2",params![inc,to_i64(revision),r.snapshot_id,root,same.then_some(&r.snapshot_id),same.then_some(root)]).map_err(fault("continue_provenance"))?;
        // Renaming retains provenance above, but deliberately starts a fresh publication root.
        tx.execute("UPDATE draft_lineage SET branch=branch+1,snapshot_id=?2,root_id=?3 WHERE incarnation=?1",params![inc,same.then_some(&r.snapshot_id),same.then_some(root)]).map_err(fault("continue_lineage"))?;
        reconcile_references(&tx, now)?;
        history::save_receipt(&tx, &r.operation_id, &digest, &revision.to_string())?;
        tx.commit().map_err(fault("continue_commit"))?;
        Ok(revision)
    }
}
fn continue_digest(r: &ContinueRequest, a: &Author) -> String {
    payload(json!(["continue", r, a.kind, a.identity]))
}
pub(super) fn ensure_no_publication(db: &Connection, id: &str) -> Result<(), ExhibitsError> {
    let pending:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM command_intents WHERE draft_id=?1 AND kind='publish' AND state NOT IN ('complete','cancelled'))",[id],|r|r.get(0)).map_err(fault("publication_pending"))?;
    if pending {
        Err(ExhibitsError::PublicationPending)
    } else {
        Ok(())
    }
}
fn revision_lineage(
    db: &Connection,
    inc: &str,
    revision: u64,
) -> Result<Option<(String, String)>, ExhibitsError> {
    let pair: Option<(Option<String>, Option<String>)> = db
        .query_row(
            "SELECT snapshot_id,root_id FROM revision_lineage WHERE incarnation=?1 AND revision=?2",
            params![inc, to_i64(revision)],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(fault("revision_lineage"))?;
    Ok(pair.and_then(|(b, r)| b.zip(r)))
}
