//! Durable sealed inbox and desired owner policy. Transactions precede stream credit and
//! projection publication; failed reconciliation leaves extra retention and retryable work.
use super::*;
use crate::snapshots::Projection;
use teamarness_package_sdk::capabilities::record_log::{Cursor, RecordEvent};

#[derive(Clone)]
pub(crate) struct SealedInput {
    pub ordinal: i64,
    pub id: String,
    pub order: String,
    pub author: String,
    pub purpose: String,
    pub signature: String,
    pub sealed: Vec<u8>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OwnerWork {
    pub id: String,
    pub removed: bool,
    pub version: i64,
}
impl ExhibitStore {
    pub(crate) fn shared_cursor(&self) -> Result<Option<Cursor>, ExhibitsError> {
        let cursor: Option<String> = self
            .lock()
            .query_row(
                "SELECT cursor FROM shared_state WHERE singleton=1",
                [],
                |r| r.get(0),
            )
            .map_err(fault("shared_cursor"))?;
        cursor
            .map(|c| {
                Cursor::parse(c).map_err(|e| {
                    eprintln!("exhibits cursor parse failed: code={}", e.code());
                    ExhibitsError::Storage
                })
            })
            .transpose()
    }
    pub(crate) fn shared_reset_cursor(&self) -> Result<(), ExhibitsError> {
        self.lock()
            .execute("UPDATE shared_state SET cursor=NULL WHERE singleton=1", [])
            .map_err(fault("shared_cursor_reset"))?;
        Ok(())
    }
    pub(crate) fn shared_ingest(&self, r: &RecordEvent) -> Result<(), ExhibitsError> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(fault("shared_ingest_begin"))?;
        let old:Option<(String,String,String,String,Vec<u8>)>=tx.query_row("SELECT order_key,author,purpose,signature,sealed_record FROM shared_records WHERE record_id=?1",[r.record_id.as_str()],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?))).optional().map_err(fault("shared_duplicate"))?;
        if let Some(old) = old {
            if old
                != (
                    r.order_key.to_string(),
                    r.author.clone(),
                    r.purpose.clone(),
                    r.signature.clone(),
                    r.sealed_record.clone(),
                )
            {
                return Err(ExhibitsError::InvalidRequest);
            }
        } else {
            tx.execute("INSERT INTO shared_records(record_id,order_key,author,purpose,signature,sealed_record) VALUES(?1,?2,?3,?4,?5,?6)",params![r.record_id.as_str(),r.order_key.as_str(),r.author,r.purpose,r.signature,r.sealed_record]).map_err(fault("shared_record_insert"))?;
        }
        tx.execute(
            "UPDATE shared_state SET cursor=?1 WHERE singleton=1",
            [r.cursor.as_str()],
        )
        .map_err(fault("shared_cursor_commit"))?;
        tx.commit().map_err(fault("shared_ingest_commit"))
    }
    pub(crate) fn shared_inputs(&self, after: i64) -> Result<Vec<SealedInput>, ExhibitsError> {
        let conn = self.lock();
        let mut q=conn.prepare("SELECT ordinal,record_id,order_key,author,purpose,signature,sealed_record FROM shared_records WHERE ordinal>?1 ORDER BY ordinal LIMIT 32").map_err(fault("shared_inputs_prepare"))?;
        q.query_map([after], |r| {
            Ok(SealedInput {
                ordinal: r.get(0)?,
                id: r.get(1)?,
                order: r.get(2)?,
                author: r.get(3)?,
                purpose: r.get(4)?,
                signature: r.get(5)?,
                sealed: r.get(6)?,
            })
        })
        .map_err(fault("shared_inputs_query"))?
        .collect::<Result<_, _>>()
        .map_err(fault("shared_inputs_read"))
    }
    pub(crate) fn shared_project(&self, p: &Projection) -> Result<(), ExhibitsError> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(fault("shared_project_begin"))?;
        tx.execute("DELETE FROM snapshot_index", [])
            .map_err(fault("shared_index_clear"))?;
        for (id, code) in &p.dispositions {
            tx.execute(
                "UPDATE shared_records SET disposition=?2 WHERE record_id=?1",
                params![id, code],
            )
            .map_err(fault("shared_disposition"))?;
        }
        for s in p.snapshots.values() {
            tx.execute(
                "INSERT INTO snapshot_index VALUES(?1,?2,?3,?4)",
                params![s.id, s.root, s.archived, s.order],
            )
            .map_err(fault("snapshot_index"))?;
            tx.execute(
                "INSERT OR IGNORE INTO snapshot_owners(snapshot_id) VALUES(?1)",
                [&s.id],
            )
            .map_err(fault("snapshot_owner_register"))?;
        }
        tx.commit().map_err(fault("shared_project_commit"))
    }
    pub(crate) fn shared_owner_work(&self, after: &str) -> Result<Vec<OwnerWork>, ExhibitsError> {
        let conn = self.lock();
        let mut q=conn.prepare("SELECT snapshot_id,removed,policy_version FROM snapshot_owners WHERE dirty=1 AND close_pending=0 AND snapshot_id>?1 ORDER BY snapshot_id LIMIT 32").map_err(fault("owner_work_prepare"))?;
        q.query_map([after], |r| {
            Ok(OwnerWork {
                id: r.get(0)?,
                removed: r.get(1)?,
                version: r.get(2)?,
            })
        })
        .map_err(fault("owner_work_query"))?
        .collect::<Result<_, _>>()
        .map_err(fault("owner_work_read"))
    }
    pub(crate) fn shared_owner_done(&self, w: &OwnerWork) -> Result<(), ExhibitsError> {
        self.lock()
            .execute(
                "UPDATE snapshot_owners SET dirty=0 WHERE snapshot_id=?1 AND policy_version=?2",
                params![w.id, w.version],
            )
            .map_err(fault("owner_work_done"))?;
        Ok(())
    }
    pub(crate) fn shared_removed(&self, id: &str) -> Result<bool, ExhibitsError> {
        self.lock()
            .query_row(
                "SELECT removed FROM snapshot_owners WHERE snapshot_id=?1",
                [id],
                |r| r.get(0),
            )
            .map_err(fault("snapshot_removed"))
    }
    pub(crate) fn shared_show_archived(&self) -> Result<bool, ExhibitsError> {
        self.lock()
            .query_row(
                "SELECT show_archived FROM shared_state WHERE singleton=1",
                [],
                |r| r.get(0),
            )
            .map_err(fault("show_archived"))
    }
    pub(crate) fn shared_set_show_archived(&self, show: bool) -> Result<(), ExhibitsError> {
        self.lock()
            .execute(
                "UPDATE shared_state SET show_archived=?1 WHERE singleton=1",
                [show],
            )
            .map_err(fault("set_show_archived"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use teamarness_package_sdk::capabilities::record_log::{OrderKey, RecordId};
    #[test]
    fn sealed_ingest_and_cursor_commit_together_and_projection_failure_keeps_durable_work() {
        let dir = tempfile::tempdir().unwrap();
        let store = ExhibitStore::open(dir.path(), system_clock()).unwrap();
        let r = RecordEvent {
            cursor: Cursor::parse("11".repeat(25)).unwrap(),
            record_id: RecordId::parse("22".repeat(32)).unwrap(),
            order_key: OrderKey::parse("33".repeat(41)).unwrap(),
            author: "44".repeat(32),
            purpose: "exhibit.snapshot".into(),
            signature: "signature".into(),
            canonical: vec![],
            sealed_record: vec![1, 2, 3],
        };
        store.lock().execute_batch("CREATE TRIGGER refuse_cursor BEFORE UPDATE OF cursor ON shared_state BEGIN SELECT RAISE(ABORT,'injected disk failure');END;").unwrap();
        assert!(store.shared_ingest(&r).is_err());
        assert!(store.shared_inputs(0).unwrap().is_empty());
        assert!(store.shared_cursor().unwrap().is_none());
        store
            .lock()
            .execute_batch("DROP TRIGGER refuse_cursor;")
            .unwrap();
        store.shared_ingest(&r).unwrap();
        store.shared_ingest(&r).unwrap();
        assert_eq!(store.shared_inputs(0).unwrap().len(), 1);
        assert_eq!(store.shared_cursor().unwrap(), Some(r.cursor.clone()));
        let mut forged = r.clone();
        forged.sealed_record.push(4);
        assert!(store.shared_ingest(&forged).is_err());
        assert_eq!(store.shared_inputs(0).unwrap()[0].sealed, r.sealed_record);
        let mut projection = Projection::default();
        let domain = crate::snapshots::DomainRecord::Snapshot(crate::snapshots::tests::snapshot());
        projection.inputs.insert(
            r.record_id.to_string(),
            crate::snapshots::projection::Opened {
                id: r.record_id.to_string(),
                order: r.order_key.to_string(),
                author: domain.author().into(),
                purpose: domain.purpose().into(),
                domain: Ok(domain),
                attribution:
                    teamarness_package_sdk::capabilities::principals::AuthorResolution::Resolved {
                        principal_id: "aa".repeat(32),
                        kind:
                            teamarness_package_sdk::capabilities::principals::PrincipalKind::Person,
                    },
            },
        );
        projection.rebuild();
        store.lock().execute_batch("CREATE TRIGGER refuse_owner BEFORE INSERT ON snapshot_owners BEGIN SELECT RAISE(ABORT,'injected owner commit failure');END;").unwrap();
        assert!(store.shared_project(&projection).is_err());
        assert_eq!(
            store
                .lock()
                .query_row("SELECT count(*) FROM snapshot_index", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        store
            .lock()
            .execute_batch("DROP TRIGGER refuse_owner;")
            .unwrap();
        store.shared_project(&projection).unwrap();
        assert_eq!(store.shared_owner_work("").unwrap().len(), 1);
        drop(store);
        let store = ExhibitStore::open(dir.path(), system_clock()).unwrap();
        assert_eq!(store.shared_owner_work("").unwrap().len(), 1);
        assert_eq!(store.shared_inputs(0).unwrap().len(), 1);
    }
}
