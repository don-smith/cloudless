//! Durable same-Person discovery, independent of keys and journal presence.

use rusqlite::{Connection, OptionalExtension, params, types::ValueRef};
use serde::{Deserialize, Serialize};

use super::limits::{PERSON_CATALOG_PAGE_ENTRIES, PERSON_CATALOG_SCAN_ROWS};
use super::person_scope::{self, PersonSession};
use super::{PersonScopeId, RecordScope, SynchronizationError as Error, fixed, storage_error};
use crate::diag::fault;
use crate::membership::WorkspaceProjection;
use crate::{PublicIdentity, WorkspaceId, WorkspacePersonId};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct CatalogKey {
    pub(crate) workspace: WorkspaceId,
    pub(crate) package: String,
    pub(crate) owner: WorkspacePersonId,
}

impl CatalogKey {
    pub(crate) fn new(workspace: WorkspaceId, package: &str, owner: WorkspacePersonId) -> Self {
        Self {
            workspace,
            package: package.to_owned(),
            owner,
        }
    }

    pub(crate) fn digest(&self) -> [u8; 32] {
        let mut bytes = b"cloudless.person-scope-catalog/v1".to_vec();
        bytes.extend_from_slice(self.workspace.as_bytes());
        bytes.extend_from_slice(self.owner.as_bytes());
        bytes.extend_from_slice(self.package.as_bytes());
        *p2panda_core::Hash::digest(bytes).as_bytes()
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct CatalogPage {
    pub(crate) entries: Vec<Vec<u8>>,
    pub(crate) next: Option<PersonScopeId>,
}

pub(crate) fn subscribe(connection: &Connection, key: &CatalogKey) -> Result<bool, Error> {
    connection.execute(
        "INSERT OR IGNORE INTO person_scope_catalog_interests(workspace_id, package_identity, owner_person_id)
         VALUES(?1,?2,?3)",
        params![key.workspace.as_bytes().as_slice(), &key.package, key.owner.as_bytes().as_slice()],
    ).map(|changed| changed != 0).map_err(fault!(storage_error()))
}

pub(crate) fn validate_local_after(
    connection: &Connection,
    key: &CatalogKey,
    after: Option<PersonScopeId>,
) -> Result<(), Error> {
    if let Some(id) = after
        && person_scope::load_scope(connection, key.workspace, &key.package, id, Some(key.owner))?
            .is_none()
    {
        return Err(Error::PersonScopeUnavailable);
    }
    Ok(())
}

pub(crate) struct CatalogScan<T> {
    // This cursor is internal: even a corrupt row advances the ordered scan.
    // Only the last valid result can be exposed as a continuation.
    after: Vec<u8>,
    entries: Vec<T>,
    last_valid: Option<PersonScopeId>,
    next: Option<PersonScopeId>,
    limit: usize,
}

pub(crate) struct CatalogBatch {
    pub(crate) complete: bool,
    #[cfg(test)]
    pub(crate) rows_examined: usize,
}

impl<T> CatalogScan<T> {
    pub(crate) fn new(after: Option<PersonScopeId>, limit: usize) -> Self {
        Self {
            after: after.map_or_else(Vec::new, |id| id.0.to_vec()),
            entries: Vec::with_capacity(limit),
            last_valid: None,
            next: None,
            limit,
        }
    }

    /// Examines one indexed batch, without keeping a SQLite reader or Runtime
    /// lock across batches. Only valid bindings count toward the output limit.
    pub(crate) fn scan_batch(
        &mut self,
        connection: &Connection,
        key: &CatalogKey,
        entry: impl Fn(PersonScopeId, &[u8]) -> T,
    ) -> Result<CatalogBatch, Error> {
        let mut statement = connection
            .prepare(
                "SELECT person_scope_id, genesis FROM person_scope_geneses
                 INDEXED BY person_scope_geneses_catalog
                 WHERE workspace_id=?1 AND package_identity=?2 AND owner_person_id=?3
                   AND person_scope_id > ?4 ORDER BY person_scope_id LIMIT ?5",
            )
            .map_err(fault!(storage_error()))?;
        let mut rows = statement
            .query(params![
                key.workspace.as_bytes().as_slice(),
                &key.package,
                key.owner.as_bytes().as_slice(),
                &self.after,
                PERSON_CATALOG_SCAN_ROWS,
            ])
            .map_err(fault!(storage_error()))?;
        let mut rows_examined = 0;
        while let Some(row) = rows.next().map_err(fault!(storage_error()))? {
            rows_examined += 1;
            let ValueRef::Blob(id) = row.get_ref(0).map_err(fault!(storage_error()))? else {
                return Err(Error::CorruptRecord);
            };
            self.after.clear();
            self.after.extend_from_slice(id);
            let Ok(id) = id.try_into().map(PersonScopeId) else {
                continue;
            };
            let ValueRef::Blob(genesis) = row.get_ref(1).map_err(fault!(storage_error()))? else {
                continue;
            };
            if person_scope::verify_genesis(genesis, id, key.workspace, &key.package, key.owner)
                .is_none()
            {
                continue;
            }
            // Look one valid entry ahead, even across a corrupt tail. An
            // incomplete scan is never mistaken for end-of-catalog.
            if self.entries.len() == self.limit {
                self.next = self.last_valid;
                break;
            }
            self.entries.push(entry(id, genesis));
            self.last_valid = Some(id);
        }
        Ok(CatalogBatch {
            complete: self.next.is_some() || rows_examined < PERSON_CATALOG_SCAN_ROWS,
            #[cfg(test)]
            rows_examined,
        })
    }

    pub(crate) fn finish(self) -> (Vec<T>, Option<PersonScopeId>) {
        (self.entries, self.next)
    }
}

pub(crate) fn progress(
    connection: &Connection,
    key: &CatalogKey,
    peer: PublicIdentity,
) -> Result<(Option<PersonScopeId>, i64), Error> {
    let row: Option<(Option<Vec<u8>>, i64)> = connection.query_row(
        "SELECT after_scope_id, consumed_generation FROM person_scope_catalog_progress
         WHERE workspace_id=?1 AND package_identity=?2 AND owner_person_id=?3 AND peer_public_identity=?4",
        params![key.workspace.as_bytes().as_slice(), &key.package, key.owner.as_bytes().as_slice(), peer.as_bytes().as_slice()],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(fault!(storage_error()))?;
    let (after, generation) = row.unwrap_or((None, 0));
    Ok((after.map(fixed).transpose()?.map(PersonScopeId), generation))
}

pub(crate) struct ImportedCatalogPage {
    pub(crate) changed: bool,
    pub(crate) more: bool,
    pub(crate) missing_admission: bool,
}

/// The caller holds current session authority through this transaction.
/// A missing admission leaves this bounded page's cursor unchanged so the
/// membership worker can resolve it before the next discovery attempt.
pub(crate) fn import(
    connection: &mut Connection,
    projection: &WorkspaceProjection,
    session: PersonSession,
    key: &CatalogKey,
    generation: i64,
    after: Option<PersonScopeId>,
    page: CatalogPage,
) -> Result<ImportedCatalogPage, Error> {
    if page.entries.len() > PERSON_CATALOG_PAGE_ENTRIES
        || (page.entries.is_empty() && page.next.is_some())
    {
        return Err(Error::InvalidInput);
    }
    let tx = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(fault!(storage_error()))?;
    let (prior_after, consumed) = progress(&tx, key, session.peer)?;
    if prior_after != after {
        return Err(Error::InvalidInput);
    }
    let mut prev = after;
    let mut changed = false;
    let mut missing_admission = false;
    for bytes in &page.entries {
        let id = person_scope::genesis_id(bytes);
        if prev.is_some_and(|prev| prev >= id) {
            return Err(Error::InvalidInput);
        }
        prev = Some(id);
        let Some(genesis) =
            person_scope::verify_genesis(bytes, id, key.workspace, &key.package, key.owner)
        else {
            continue;
        };
        match genesis.origin_is_admitted(projection, key.owner) {
            Some(true) => {}
            Some(false) => continue,
            None => {
                missing_admission = true;
                continue;
            }
        }
        changed |= tx.execute(
            "INSERT INTO person_scope_geneses(person_scope_id, workspace_id, package_identity, owner_person_id, genesis)
             VALUES(?1,?2,?3,?4,?5) ON CONFLICT DO NOTHING",
            params![id.0.as_slice(), key.workspace.as_bytes().as_slice(), &key.package, key.owner.as_bytes().as_slice(), bytes],
        ).map_err(fault!(storage_error()))? != 0;
        let scope = RecordScope::person(
            &key.package,
            key.workspace,
            super::record_scope::PersonRecordScope {
                id,
                owner: key.owner,
                first_key_id: genesis.first_key_id,
            },
        );
        super::declare_key_demand(&tx, &scope)?;
    }
    if page.next.is_some() && page.next != prev {
        return Err(Error::InvalidInput);
    }
    if !missing_admission {
        tx.execute(
            "INSERT INTO person_scope_catalog_progress(workspace_id, package_identity, owner_person_id, peer_public_identity, after_scope_id, consumed_generation)
             VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT DO UPDATE SET
             after_scope_id=excluded.after_scope_id, consumed_generation=excluded.consumed_generation",
            params![key.workspace.as_bytes().as_slice(), &key.package, key.owner.as_bytes().as_slice(), session.peer.as_bytes().as_slice(),
                    page.next.as_ref().map(|id| id.0.as_slice()), if page.next.is_some() { consumed } else { generation.max(consumed) }],
        ).map_err(fault!(storage_error()))?;
    }
    tx.commit().map_err(fault!(Error::Storage(
        crate::StorageError::UncertainOutcome
    )))?;
    Ok(ImportedCatalogPage {
        changed,
        more: page.next.is_some(),
        missing_admission,
    })
}
