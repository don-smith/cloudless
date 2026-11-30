//! Immutable local manifests and exact-command receipts. The Draft row remains the head.
use std::collections::BTreeSet;

use super::{
    Author, DraftFile, DraftManifest, ExhibitStore, current_revision, fault, hex, next_timestamp,
    reconcile_references, to_i64, to_u64,
};
use crate::domain::{ExhibitsError, MAX_FILES, validate_id};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::json;
use sha2::{Digest, Sha256};

pub const REVISION_FILE_PAGE: usize = 256;
const HISTORY_PAGE: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionSummary {
    pub revision: u64,
    pub title: String,
    pub updated_at: i64,
    pub updated_by: Author,
    pub operation: String,
    pub source_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftHistory {
    pub incarnation: String,
    pub head: u64,
    pub earliest_revision: u64,
    pub high_water: u64,
    pub revisions: Vec<RevisionSummary>,
    pub next_before: Option<String>,
}

pub(super) fn capture_head(
    tx: &Transaction<'_>,
    id: &str,
    operation: &str,
    source: Option<u64>,
) -> Result<(), ExhibitsError> {
    tx.execute(
        "INSERT INTO draft_revisions
         SELECT incarnation, revision, title, entry, updated_at, updated_by_kind, updated_by, ?2, ?3
         FROM drafts WHERE id=?1",
        params![id, operation, source.map(to_i64)],
    )
    .map_err(fault("capture_revision"))?;
    tx.execute(
        "INSERT INTO revision_files SELECT d.incarnation, d.revision, f.path, f.sha256, f.size
         FROM drafts d JOIN draft_files f ON f.draft_id=d.id WHERE d.id=?1",
        [id],
    )
    .map_err(fault("capture_revision_files"))?;
    tx.execute("INSERT OR IGNORE INTO draft_lineage(incarnation) SELECT incarnation FROM drafts WHERE id=?1",[id]).map_err(fault("capture_lineage_head"))?;
    tx.execute("INSERT INTO revision_lineage SELECT d.incarnation,d.revision,l.snapshot_id,l.root_id,l.snapshot_id,l.root_id FROM drafts d JOIN draft_lineage l ON d.incarnation=l.incarnation WHERE d.id=?1",[id]).map_err(fault("capture_revision_lineage"))?;
    Ok(())
}

pub(super) fn incarnation_of(db: &Connection, id: &str) -> Result<String, ExhibitsError> {
    db.query_row("SELECT incarnation FROM drafts WHERE id=?1", [id], |r| {
        r.get(0)
    })
    .optional()
    .map_err(fault("read_incarnation"))?
    .ok_or(ExhibitsError::NotFound)
}

pub(super) fn guard(
    db: &Connection,
    id: &str,
    incarnation: &str,
    expected: Option<u64>,
) -> Result<(), ExhibitsError> {
    if incarnation_of(db, id)? != incarnation {
        return Err(ExhibitsError::IncarnationConflict);
    }
    let current = current_revision(db, id)?;
    if expected.is_some_and(|e| e != current) {
        return Err(ExhibitsError::RevisionConflict { current });
    }
    Ok(())
}

pub(super) fn receipt(
    db: &Connection,
    op: &str,
    payload: &str,
) -> Result<Option<String>, ExhibitsError> {
    if op.len() != 32
        || !op
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(ExhibitsError::InvalidRequest);
    }
    let intent: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM command_intents WHERE operation_id=?1)",
            [op],
            |r| r.get(0),
        )
        .map_err(fault("receipt_intent_conflict"))?;
    if intent {
        return Err(ExhibitsError::OperationConflict);
    }
    let found: Option<(String, String)> = db
        .query_row(
            "SELECT payload_digest,result FROM local_command_receipts WHERE operation_id=?1",
            [op],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(fault("read_receipt"))?;
    match found {
        Some((digest, result)) if digest == payload => Ok(Some(result)),
        Some(_) => Err(ExhibitsError::OperationConflict),
        None => Ok(None),
    }
}
pub(super) fn save_receipt(
    tx: &Transaction<'_>,
    op: &str,
    payload: &str,
    result: &str,
) -> Result<(), ExhibitsError> {
    tx.execute(
        "INSERT INTO local_command_receipts VALUES (?1,?2,?3)",
        params![op, payload, result],
    )
    .map_err(fault("write_receipt"))?;
    Ok(())
}
fn digest(value: serde_json::Value) -> String {
    hex(&Sha256::digest(value.to_string().as_bytes()))
}

impl ExhibitStore {
    /// History cursors fix this incarnation and the initial revision high-water mark.
    pub fn history(&self, id: &str, before: Option<&str>) -> Result<DraftHistory, ExhibitsError> {
        validate_id(id)?;
        let db = self.lock();
        let incarnation = incarnation_of(&db, id)?;
        let head = current_revision(&db, id)?;
        let (high_water, next) = if let Some(cursor) = before {
            let parts: Vec<_> = cursor.split(':').collect();
            if parts.len() != 3 {
                return Err(ExhibitsError::InvalidRequest);
            }
            if parts[0] != incarnation {
                return Err(ExhibitsError::IncarnationConflict);
            }
            let high = parts[1]
                .parse::<u64>()
                .map_err(|_| ExhibitsError::InvalidRequest)?;
            let next = parts[2]
                .parse::<u64>()
                .map_err(|_| ExhibitsError::InvalidRequest)?;
            if high == 0 || high > head || next == 0 || next > high {
                return Err(ExhibitsError::InvalidRequest);
            }
            (high, next)
        } else {
            (head, head)
        };
        let earliest_revision: i64 = db
            .query_row(
                "SELECT MIN(revision) FROM draft_revisions WHERE incarnation=?1",
                [&incarnation],
                |r| r.get(0),
            )
            .map_err(fault("earliest_revision"))?;
        let mut stmt = db.prepare(
            "SELECT revision, title, updated_at, updated_by_kind, updated_by, operation, source_revision
             FROM draft_revisions WHERE incarnation=?1 AND revision<=?2
             ORDER BY revision DESC LIMIT 65",
        ).map_err(fault("prepare_history"))?;
        let mut revisions = stmt
            .query_map(params![incarnation, to_i64(next)], |r| {
                let kind: String = r.get(3)?;
                Ok(RevisionSummary {
                    revision: to_u64(r.get(0)?),
                    title: r.get(1)?,
                    updated_at: r.get(2)?,
                    updated_by: Author {
                        kind: if kind == "agent" { "agent" } else { "person" },
                        identity: r.get(4)?,
                    },
                    operation: r.get(5)?,
                    source_revision: r.get::<_, Option<i64>>(6)?.map(to_u64),
                })
            })
            .map_err(fault("history"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(fault("history_rows"))?;
        let next_before = if revisions.len() > HISTORY_PAGE {
            revisions.truncate(HISTORY_PAGE);
            revisions
                .last()
                .map(|r| format!("{incarnation}:{high_water}:{}", r.revision - 1))
        } else {
            None
        };
        Ok(DraftHistory {
            incarnation,
            head,
            earliest_revision: to_u64(earliest_revision),
            high_water,
            revisions,
            next_before,
        })
    }

    /// Reads only the exact immutable manifest named by the caller, at most 256 files.
    pub fn read_revision(
        &self,
        id: &str,
        incarnation: &str,
        revision: u64,
        offset: usize,
    ) -> Result<DraftManifest, ExhibitsError> {
        validate_id(id)?;
        let db = self.lock();
        guard(&db, id, incarnation, None)?;
        revision_manifest(&db, incarnation, revision, offset, REVISION_FILE_PAGE)
    }

    /// A restore is a new revision; successful exact retries return the original revision.
    pub fn restore(
        &self,
        id: &str,
        incarnation: &str,
        source: u64,
        expected: u64,
        operation_id: &str,
        author: &Author,
    ) -> Result<u64, ExhibitsError> {
        validate_id(id)?;
        let payload = digest(json!([
            "restore",
            id,
            incarnation,
            source,
            expected,
            author.kind,
            author.identity
        ]));
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("begin_restore"))?;
        if let Some(result) = receipt(&tx, operation_id, &payload)? {
            return result.parse().map_err(fault("decode_restore_receipt"));
        }
        guard(&tx, id, incarnation, Some(expected))?;
        let manifest = revision_manifest(&tx, incarnation, source, 0, MAX_FILES)?;
        let mut missing = BTreeSet::new();
        for file in &manifest.files {
            match self.complete_size(&file.sha256)? {
                Some(size) if size == file.size => {}
                Some(_) => return Err(ExhibitsError::ContentMismatch),
                None => {
                    missing.insert(file.sha256.clone());
                }
            }
        }
        if !missing.is_empty() {
            return Err(ExhibitsError::MissingFiles(missing.into_iter().collect()));
        }

        let revision = expected
            .checked_add(1)
            .filter(|r| *r <= i64::MAX as u64)
            .ok_or(ExhibitsError::Storage)?;
        let now = next_timestamp(&tx, (self.clock)())?;
        tx.execute(
            "UPDATE drafts SET title=?2, entry=?3, revision=?4, updated_at=?5,
             updated_by_kind=?6, updated_by=?7 WHERE id=?1",
            params![
                id,
                manifest.title,
                manifest.entry,
                to_i64(revision),
                now,
                author.kind,
                author.identity
            ],
        )
        .map_err(fault("restore_head"))?;
        tx.execute("DELETE FROM draft_files WHERE draft_id=?1", [id])
            .map_err(fault("restore_clear_files"))?;
        tx.execute(
            "INSERT INTO draft_files SELECT ?1, path, sha256, size FROM revision_files
             WHERE incarnation=?2 AND revision=?3",
            params![id, incarnation, to_i64(source)],
        )
        .map_err(fault("restore_files"))?;
        capture_head(&tx, id, "restore", Some(source))?;
        tx.execute("UPDATE revision_lineage SET (snapshot_id,root_id,provenance_snapshot,provenance_root)=(SELECT snapshot_id,root_id,provenance_snapshot,provenance_root FROM revision_lineage WHERE incarnation=?1 AND revision=?2) WHERE incarnation=?1 AND revision=?3",params![incarnation,to_i64(source),to_i64(revision)]).map_err(fault("restore_revision_lineage"))?;
        tx.execute("UPDATE draft_lineage SET branch=branch+1,(snapshot_id,root_id)=(SELECT snapshot_id,root_id FROM revision_lineage WHERE incarnation=?1 AND revision=?2) WHERE incarnation=?1",params![incarnation,to_i64(source)]).map_err(fault("restore_lineage"))?;
        reconcile_references(&tx, now)?;
        save_receipt(&tx, operation_id, &payload, &revision.to_string())?;
        tx.commit().map_err(fault("commit_restore"))?;
        Ok(revision)
    }

    /// Deletes one earlier revision from this device. The latest revision is the Draft itself and
    /// cannot be deleted this way. Successful exact retries return the original result; a
    /// revision that is already gone reports `false`.
    pub fn delete_revision(
        &self,
        id: &str,
        incarnation: &str,
        revision: u64,
        expected: u64,
        op: &str,
        author: &Author,
    ) -> Result<bool, ExhibitsError> {
        validate_id(id)?;
        let payload = digest(json!([
            "delete_revision",
            id,
            incarnation,
            revision,
            expected,
            author.kind,
            author.identity
        ]));
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("begin_revision_delete"))?;
        if let Some(result) = receipt(&tx, op, &payload)? {
            return Ok(result == "true");
        }
        guard(&tx, id, incarnation, Some(expected))?;
        if revision == 0 || revision >= expected {
            return Err(ExhibitsError::InvalidRequest);
        }
        super::commands::ensure_no_publication(&tx, id)?;
        let deleted = tx
            .execute(
                "DELETE FROM draft_revisions WHERE incarnation=?1 AND revision=?2",
                params![incarnation, to_i64(revision)],
            )
            .map_err(fault("revision_delete"))?
            > 0;
        reconcile_references(&tx, (self.clock)())?;
        save_receipt(&tx, op, &payload, if deleted { "true" } else { "false" })?;
        tx.commit().map_err(fault("commit_revision_delete"))?;
        Ok(deleted)
    }

    /// Checks deletion admission before any Host await. The caller serializes open/delete.
    pub fn check_delete(
        &self,
        id: &str,
        incarnation: Option<&str>,
        expected: Option<u64>,
    ) -> Result<(), ExhibitsError> {
        validate_id(id)?;
        let db = self.lock();
        super::commands::ensure_no_publication(&db, id)?;
        if let Some(incarnation) = incarnation {
            guard(&db, id, incarnation, expected)
        } else {
            let current = current_revision(&db, id)?;
            if current != 0 && expected.is_some_and(|e| e != current) {
                Err(ExhibitsError::RevisionConflict { current })
            } else {
                Ok(())
            }
        }
    }

    /// Checks an exact deletion retry before closing any newly recreated views.
    pub fn delete_receipt(
        &self,
        id: &str,
        incarnation: &str,
        expected: u64,
        op: &str,
        author: &Author,
    ) -> Result<Option<bool>, ExhibitsError> {
        let payload = digest(json!([
            "delete",
            id,
            incarnation,
            expected,
            author.kind,
            author.identity
        ]));
        receipt(&self.lock(), op, &payload).map(|result| result.map(|r| r == "true"))
    }

    /// Guarded UI deletion records its result atomically and retains only a receipt tombstone.
    pub fn delete_guarded(
        &self,
        id: &str,
        incarnation: &str,
        expected: u64,
        op: &str,
        author: &Author,
    ) -> Result<bool, ExhibitsError> {
        validate_id(id)?;
        let payload = digest(json!([
            "delete",
            id,
            incarnation,
            expected,
            author.kind,
            author.identity
        ]));
        let mut db = self.lock();
        let tx = db.transaction().map_err(fault("begin_guarded_delete"))?;
        if let Some(result) = receipt(&tx, op, &payload)? {
            return Ok(result == "true");
        }
        guard(&tx, id, incarnation, Some(expected))?;
        super::commands::ensure_no_publication(&tx, id)?;
        tx.execute("DELETE FROM drafts WHERE id=?1", [id])
            .map_err(fault("guarded_delete"))?;
        reconcile_references(&tx, (self.clock)())?;
        save_receipt(&tx, op, &payload, "true")?;
        tx.commit().map_err(fault("commit_guarded_delete"))?;
        Ok(true)
    }
}

pub(super) fn revision_manifest(
    db: &Connection,
    incarnation: &str,
    revision: u64,
    offset: usize,
    limit: usize,
) -> Result<DraftManifest, ExhibitsError> {
    if revision == 0 || revision > i64::MAX as u64 {
        return Err(ExhibitsError::InvalidRequest);
    }
    let mut manifest = db
        .query_row(
            "SELECT title, entry, updated_at, updated_by_kind, updated_by
         FROM draft_revisions WHERE incarnation=?1 AND revision=?2",
            params![incarnation, to_i64(revision)],
            |row| {
                let kind: String = row.get(3)?;
                Ok(DraftManifest {
                    title: row.get(0)?,
                    entry: row.get(1)?,
                    revision,
                    updated_at: row.get(2)?,
                    updated_by: Author {
                        kind: if kind == "agent" { "agent" } else { "person" },
                        identity: row.get(4)?,
                    },
                    files: Vec::new(),
                    file_count: 0,
                    next_offset: None,
                })
            },
        )
        .optional()
        .map_err(fault("read_revision"))?
        .ok_or(ExhibitsError::NotFound)?;
    manifest.file_count = db
        .query_row(
            "SELECT COUNT(*) FROM revision_files WHERE incarnation=?1 AND revision=?2",
            params![incarnation, to_i64(revision)],
            |r| r.get(0),
        )
        .map_err(fault("revision_file_count"))?;
    if offset > manifest.file_count {
        return Err(ExhibitsError::InvalidRequest);
    }
    let mut stmt = db
        .prepare(
            "SELECT path, sha256, size FROM revision_files
         WHERE incarnation=?1 AND revision=?2 ORDER BY path LIMIT ?3 OFFSET ?4",
        )
        .map_err(fault("prepare_revision_files"))?;
    manifest.files = stmt
        .query_map(
            params![incarnation, to_i64(revision), limit as i64, offset as i64],
            |r| {
                Ok(DraftFile {
                    path: r.get(0)?,
                    sha256: r.get(1)?,
                    size: to_u64(r.get(2)?),
                })
            },
        )
        .map_err(fault("revision_files"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(fault("revision_file_rows"))?;
    let end = offset + manifest.files.len();
    manifest.next_offset = (end < manifest.file_count).then_some(end);
    Ok(manifest)
}
