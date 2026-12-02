//! Explicit commands own durable intent. Passive projection never borrows their authority.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PublishRequest {
    pub exhibit_id: String,
    pub incarnation: String,
    pub revision: u64,
    pub operation_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OperationRequest {
    pub operation_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SnapshotRequest {
    pub snapshot_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RetentionRequest {
    pub snapshot_id: String,
    pub operation_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ArchiveRequest {
    pub snapshot_id: String,
    pub archived: bool,
    pub operation_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContinueRequest {
    pub snapshot_id: String,
    pub exhibit_id: String,
    pub incarnation: Option<String>,
    pub expected_revision: u64,
    pub operation_id: String,
    /// The new Draft's title (UI only); omitted, it keeps the Snapshot's title. Omitted, it is
    /// also left out of the receipt digest, so earlier receipts still match.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

use super::service::{State, blocking, descriptors, owner, reconcile_owners};
use super::{DomainRecord, ProjectedSnapshot, Shared, Snapshot, SnapshotFile};
use crate::{
    domain::ExhibitsError,
    store::{Author, commands::Intent, content_source_path},
};
use serde_json::{Value, json};
use std::sync::{Arc, atomic::Ordering};
use teamarness_package_sdk::{
    BackendError,
    capabilities::{
        blobs::{BlobReason, BlobState, Blobs},
        content_views::{BlobContentFile, ContentViews},
        record_log::RecordLog,
    },
};

fn operation_owner(op: &str) -> String {
    format!("publication:{op}")
}
fn status(i: &Intent) -> Value {
    let mut v = json!({"operationId":i.operation_id,"state":i.state});
    if let Some(code) = &i.error_code {
        v["errorCode"] = json!(code);
    }
    if let Some(id) = &i.record_id {
        v["recordId"] = json!(id);
    }
    v
}
fn snapshot(state: &State, id: &str) -> Result<ProjectedSnapshot, BackendError> {
    if !crate::domain::is_sha256(id) {
        return Err(ExhibitsError::InvalidRequest.into());
    }
    state
        .projection
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .snapshots
        .get(id)
        .cloned()
        .ok_or_else(|| ExhibitsError::NotFound.into())
}
impl Shared {
    pub(super) async fn store<T: Send + 'static>(
        &self,
        f: impl FnOnce(crate::store::ExhibitStore) -> Result<T, ExhibitsError> + Send + 'static,
    ) -> Result<T, BackendError> {
        let store = self.state.store.clone();
        blocking(move || f(store)).await
    }
    pub async fn publish(&self, r: PublishRequest, author: Author) -> Result<Value, BackendError> {
        // Exact retries must remain answerable even after deletion or a later conflict.
        let op = r.operation_id.clone();
        if self.store(move |s| s.command_intent(&op)).await?.is_some() {
            let i = self
                .store(move |s| s.capture_publication(&r, &author, None))
                .await?;
            self.state.wake.notify_one();
            return Ok(status(&i));
        }
        let request = r.clone();
        let lineage = self.store(move |s| s.publication_lineage(&request)).await?;
        if let Some((base, root)) = &lineage {
            let s = snapshot(&self.state, base)?;
            if s.root != *root || s.conflict || s.manifest.exhibit_id != r.exhibit_id {
                return Err(ExhibitsError::IdentityConflict.into());
            }
        }
        let i = self
            .store(move |s| s.capture_publication(&r, &author, lineage))
            .await?;
        let _ = self.state.changes.send(());
        self.state.wake.notify_one();
        Ok(status(&i))
    }
    pub async fn publication_pending(&self, id: String) -> Result<Value, BackendError> {
        let pending = self.store(move |s| s.publication_pending(&id)).await?;
        Ok(json!({"publication":pending.as_ref().map(status)}))
    }
    pub async fn publication_status(
        &self,
        r: OperationRequest,
        author: Author,
    ) -> Result<Value, BackendError> {
        let i = self
            .store(move |s| s.command_intent(&r.operation_id))
            .await?
            .ok_or(ExhibitsError::NotFound)?;
        if i.kind != "publish" || i.author != author.identity || author.kind != "person" {
            return Err(ExhibitsError::ActorUnauthorized.into());
        }
        Ok(status(&i))
    }
    pub async fn cancel(&self, r: OperationRequest, author: Author) -> Result<Value, BackendError> {
        let op = r.operation_id.clone();
        self.store(move |s| s.cancel_publication(&op, &author))
            .await?;
        self.state.wake.notify_one();
        let _ = self.state.changes.send(());
        Ok(status(
            &self
                .store(move |s| s.command_intent(&r.operation_id))
                .await?
                .ok_or(ExhibitsError::NotFound)?,
        ))
    }
    pub async fn archive(
        &self,
        r: ArchiveRequest,
        author: Author,
        principal: Option<String>,
    ) -> Result<Value, BackendError> {
        let _ = snapshot(&self.state, &r.snapshot_id)?;
        let i = self
            .store(move |s| s.capture_archive(&r, &author, principal.as_deref()))
            .await?;
        self.state.wake.notify_one();
        let _ = self.state.changes.send(());
        Ok(status(&i))
    }
    pub async fn content_status(&self, r: SnapshotRequest) -> Result<Value, BackendError> {
        let s = snapshot(&self.state, &r.snapshot_id)?;
        availability(&self.state, &self.blobs, &s).await
    }
    pub async fn retention(
        &self,
        r: RetentionRequest,
        removed: bool,
        author: Author,
        views: &ContentViews,
        handles: &crate::draft_views::DraftViews,
    ) -> Result<Value, BackendError> {
        let _actions = self.state.actions.lock().await;
        let s = snapshot(&self.state, &r.snapshot_id)?;
        let id = r.snapshot_id.clone();
        self.store(move |store| store.retention_policy(&id, removed, &r.operation_id, &author))
            .await?;
        let _ = self.state.changes.send(());
        if self.state.store.shared_removed(&s.id)? {
            // Persist first. Failed close leaves safe over-retention; no reconciler releases it.
            handles.close(&owner(&s.id), views).await?;
            let id = s.id.clone();
            self.store(move |store| store.close_confirmed(&id)).await?;
        }
        reconcile_owners(&self.state, &self.blobs, Some(&s.id)).await?;
        if !removed && !self.state.store.shared_removed(&s.id)? {
            prefer(&self.state, &self.blobs, &s).await?;
        }
        availability(&self.state, &self.blobs, &s).await
    }
    pub async fn open_snapshot(
        &self,
        r: SnapshotRequest,
        views: &ContentViews,
        handles: &crate::draft_views::DraftViews,
    ) -> Result<Value, BackendError> {
        let _actions = self.state.actions.lock().await;
        let s = snapshot(&self.state, &r.snapshot_id)?;
        retained(&self.state, &s)?;
        reconcile_owners(&self.state, &self.blobs, Some(&s.id)).await?;
        prefer(&self.state, &self.blobs, &s).await?;
        let mut result = availability(&self.state, &self.blobs, &s).await?;
        if result["ready"] != true {
            return Ok(result);
        }
        let files: Vec<_> = s
            .manifest
            .files
            .iter()
            .map(|f| BlobContentFile {
                path: f.path.clone(),
                blob_id: f.blob_id.clone(),
                sha256: f.sha256.clone(),
                size: f.size,
            })
            .collect();
        let _opening = handles.opening.lock().await;
        handles.make_room(views).await?;
        let view = views.open_blobs(&s.manifest.entry, &files).await?;
        handles.remember(owner(&s.id), s.id.clone(), 0, view.view);
        result["url"] = json!(view.url);
        Ok(result)
    }
    pub async fn continue_snapshot(
        &self,
        r: ContinueRequest,
        author: Author,
    ) -> Result<Value, BackendError> {
        let request = r.clone();
        let a = author.clone();
        if let Some(revision) = self
            .store(move |s| s.continue_receipt(&request, &a))
            .await?
        {
            return Ok(json!({"revision":revision}));
        }
        let _actions = self.state.actions.lock().await;
        let s = snapshot(&self.state, &r.snapshot_id)?;
        retained(&self.state, &s)?;
        reconcile_owners(&self.state, &self.blobs, Some(&s.id)).await?;
        prefer(&self.state, &self.blobs, &s).await?;
        let status = availability(&self.state, &self.blobs, &s).await?;
        if status["ready"] != true {
            return Err(BackendError::new("exhibits.content_pending", true, status));
        }
        // One file at a time, bounded at 16 MiB. Core authenticates every returned range;
        // the Package independently checks the complete plaintext before local promotion.
        for blob in descriptors(&s) {
            let mut bytes = Vec::with_capacity(blob.size as usize);
            loop {
                let chunk = self
                    .blobs
                    .read(&blob, bytes.len() as u64, 512 * 1024)
                    .await?;
                bytes.extend(chunk);
                if bytes.len() as u64 == blob.size {
                    break;
                }
            }
            use sha2::{Digest, Sha256};
            if bytes.len() as u64 != blob.size
                || crate::store::hex(&Sha256::digest(&bytes)) != blob.sha256
            {
                return Err(ExhibitsError::ContentMismatch.into());
            }
            let expected = blob.sha256;
            self.store(move |s| {
                if s.write_whole(&bytes)? != expected {
                    return Err(ExhibitsError::ContentMismatch);
                }
                Ok(())
            })
            .await?;
        }
        let revision = self
            .store(move |store| store.commit_continuation(&r, &s.manifest, &s.root, &author))
            .await?;
        let _ = self.state.changes.send(());
        Ok(json!({"revision":revision}))
    }
}
fn retained(state: &State, s: &ProjectedSnapshot) -> Result<(), BackendError> {
    if state.store.shared_removed(&s.id)? {
        Err(ExhibitsError::LocallyRemoved.into())
    } else {
        Ok(())
    }
}
async fn prefer(
    state: &Arc<State>,
    blobs: &Blobs,
    s: &ProjectedSnapshot,
) -> Result<(), BackendError> {
    retained(state, s)?;
    if let Err(e) = blobs.prefer_fetch(&owner(&s.id)).await {
        let store = state.store.clone();
        let id = s.id.clone();
        blocking(move || store.owner_dirty(&id)).await?;
        state.wake.notify_one();
        return Err(e);
    }
    Ok(())
}
async fn availability(
    state: &State,
    blobs: &Blobs,
    s: &ProjectedSnapshot,
) -> Result<Value, BackendError> {
    let mut groups = std::collections::BTreeMap::<(String, String), usize>::new();
    let mut ready = true;
    for page in descriptors(s).chunks(256) {
        for b in blobs.status(page).await? {
            ready &= b.state == BlobState::Present;
            *groups
                .entry((state_name(b.state).into(), reason_name(b.reason).into()))
                .or_default() += 1;
        }
    }
    let states: Vec<_> = groups
        .into_iter()
        .map(|((state, reason), count)| json!({"state":state,"reason":reason,"count":count}))
        .collect();
    Ok(
        json!({"snapshotId":s.id,"locallyRemoved":state.store.shared_removed(&s.id)?,"ready":ready,"states":states}),
    )
}
fn state_name(s: BlobState) -> &'static str {
    match s {
        BlobState::Absent => "absent",
        BlobState::WaitingForKey => "waiting_for_key",
        BlobState::Queued => "queued",
        BlobState::Fetching => "fetching",
        BlobState::Present => "present",
        BlobState::Unavailable => "unavailable",
        BlobState::Failed => "failed",
    }
}
fn reason_name(r: BlobReason) -> &'static str {
    match r {
        BlobReason::None => "none",
        BlobReason::KeyMissing => "key_missing",
        BlobReason::NoPeer => "no_peer",
        BlobReason::Storage => "storage",
        BlobReason::Integrity => "integrity",
        BlobReason::Capacity => "capacity",
        BlobReason::Cancelled => "cancelled",
    }
}

pub(super) async fn recover_intents(
    state: &Arc<State>,
    log: &RecordLog,
    blobs: &Blobs,
) -> Result<(), BackendError> {
    let mut after = String::new();
    let mut first_error = None;
    loop {
        let store = state.store.clone();
        let cursor = after.clone();
        let intents = blocking(move || store.pending_intents(&cursor)).await?;
        if intents.is_empty() {
            break;
        }
        for intent in intents {
            after = intent.operation_id.clone();
            let op = intent.operation_id.clone();
            if let Err(e) = recover_intent(state, log, blobs, intent).await {
                let store = state.store.clone();
                let code = e.code().to_owned();
                blocking(move || store.intent_error(&op, &code)).await?;
                let _ = state.changes.send(());
                if first_error.is_none() {
                    first_error = Some(e);
                }
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}
async fn reload(state: &State, op: &str) -> Result<Intent, BackendError> {
    let store = state.store.clone();
    let op = op.to_owned();
    blocking(move || store.command_intent(&op))
        .await?
        .ok_or_else(|| ExhibitsError::NotFound.into())
}
async fn recover_intent(
    state: &Arc<State>,
    log: &RecordLog,
    blobs: &Blobs,
    mut i: Intent,
) -> Result<(), BackendError> {
    let op = i.operation_id.clone();
    if i.state == "captured" {
        let capture = i.capture.as_ref().ok_or(ExhibitsError::Storage)?;
        for file in &capture.files {
            let store = state.store.clone();
            let id = op.clone();
            let imports = blocking(move || store.imported_blobs(&id)).await?;
            if !imports.iter().any(|b| b.sha256 == file.sha256) {
                let b = blobs
                    .put(
                        &operation_owner(&op),
                        &content_source_path(&file.sha256),
                        &file.sha256,
                        file.size,
                    )
                    .await?;
                let store = state.store.clone();
                let id = op.clone();
                blocking(move || store.save_import(&id, &b)).await?;
            }
            if reload(state, &op).await?.state == "cancelled" {
                break;
            }
        }
        i = reload(state, &op).await?;
        if i.state == "captured" {
            let c = i.capture.as_ref().ok_or(ExhibitsError::Storage)?;
            let store = state.store.clone();
            let id = op.clone();
            let imported = blocking(move || store.imported_blobs(&id)).await?;
            let files = c
                .files
                .iter()
                .map(|f| {
                    let b = imported
                        .iter()
                        .find(|b| b.sha256 == f.sha256 && b.size == f.size)
                        .ok_or(ExhibitsError::ContentMismatch)?;
                    Ok(SnapshotFile {
                        path: f.path.clone(),
                        blob_id: b.blob_id.clone(),
                        sha256: f.sha256.clone(),
                        size: f.size,
                    })
                })
                .collect::<Result<Vec<_>, ExhibitsError>>()?;
            let canonical = DomainRecord::Snapshot(Snapshot {
                author: i.author.clone(),
                nonce: c.nonce,
                edited_at: c.edited_at.and_then(|t| u64::try_from(t).ok()),
                root: c.root.clone(),
                base: c.base.clone(),
                exhibit_id: c.exhibit_id.clone(),
                title: c.title.clone(),
                entry: c.entry.clone(),
                files,
            })
            .encode()?;
            let store = state.store.clone();
            let id = op.clone();
            blocking(move || store.ready_intent(&id, &canonical)).await?;
            i = reload(state, &op).await?;
        }
    }
    if matches!(i.state.as_str(), "ready" | "admitted") {
        let canonical = i.canonical.clone().ok_or(ExhibitsError::Storage)?;
        let domain = DomainRecord::decode(&canonical)?;
        let found = {
            let p = state
                .projection
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            p.inputs
                .values()
                .find(|r| {
                    r.author == i.author
                        && r.purpose == domain.purpose()
                        && r.domain.as_ref() == Ok(&domain)
                })
                .map(|r| r.id.clone())
        };
        if let Some(id) = found {
            let root = if i.kind == "publish" {
                Some(snapshot(state, &id)?.root)
            } else {
                None
            };
            let store = state.store.clone();
            let op = op.clone();
            blocking(move || store.committed_intent(&op, &id, root.as_deref())).await?;
        } else {
            // Previous-generation admission is absent only after a fenced complete from-start
            // replay AND every sealed input has opened. Same-generation lost replies stay
            // unresolved until positive replay or replacement, never a speculative retry.
            if !state.qualified.load(Ordering::Acquire)
                || !state.opened.load(Ordering::Acquire)
                || (i.state == "admitted"
                    && i.admitted_generation.as_deref() == Some(&state.generation))
            {
                return Ok(());
            }
            let store = state.store.clone();
            let admitted_op = op.clone();
            let generation = state.generation.clone();
            blocking(move || store.admit_intent(&admitted_op, &generation)).await?;
            i = reload(state, &op).await?;
            if i.state == "cancelled" {
                return Ok(());
            }
            let appended = log
                .append_with_principal(domain.purpose(), &canonical, i.principal.as_deref())
                .await?;
            if appended.author != i.author {
                return Err(ExhibitsError::ActorUnauthorized.into());
            }
            let id = appended.record_id.to_string();
            let root = if let DomainRecord::Snapshot(s) = domain {
                Some(s.root.unwrap_or_else(|| id.clone()))
            } else {
                None
            };
            let store = state.store.clone();
            let op = op.clone();
            blocking(move || store.committed_intent(&op, &id, root.as_deref())).await?;
        }
        i = reload(state, &op).await?;
    }
    if i.state == "committed" {
        if i.kind == "publish" {
            let id = i.record_id.as_ref().ok_or(ExhibitsError::Storage)?;
            if snapshot(state, id).is_err() {
                return Ok(());
            }
            let _actions = state.actions.lock().await;
            reconcile_owners(state, blobs, Some(id)).await?;
            blobs.release(&operation_owner(&op)).await?;
        }
        let store = state.store.clone();
        let id = op.clone();
        blocking(move || store.finish_intent(&id)).await?;
        let _ = state.changes.send(());
    } else if i.state == "cancelled" {
        blobs.release(&operation_owner(&op)).await?;
        let store = state.store.clone();
        let id = op.clone();
        blocking(move || store.finish_intent(&id)).await?;
        let _ = state.changes.send(());
    }
    Ok(())
}
