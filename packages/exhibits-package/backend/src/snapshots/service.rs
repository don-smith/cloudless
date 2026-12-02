use super::projection::Opened;
use super::{DomainRecord, ProjectedSnapshot, Projection};
use crate::{domain::ExhibitsError, store::ExhibitStore};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use teamarness_package_sdk::capabilities::{
    blobs::{BlobDescriptor, Blobs},
    principals::{AuthorResolution, PrincipalKind, Principals},
    record_log::{self, Cursor, RecordEvent, RecordLog, RecordLogSink, SyncState},
};
use teamarness_package_sdk::{BackendError, CapabilityClient, Initialization};
use tokio::sync::{Notify, broadcast};

pub(crate) struct Shared {
    pub(super) state: Arc<State>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    pub(super) log: RecordLog,
    principals: Principals,
    pub(super) blobs: Blobs,
}
pub(super) struct State {
    pub(super) store: ExhibitStore,
    pub(super) projection: Mutex<Projection>,
    pub(super) wake: Notify,
    pub(super) changes: broadcast::Sender<()>,
    pub(super) actions: tokio::sync::Mutex<()>,
    pub(super) generation: String,
    pub(super) qualified: AtomicBool,
    pub(super) opened: AtomicBool,
}
impl RecordLogSink for State {
    fn committed_cursor(&self) -> Result<Option<Cursor>, BackendError> {
        self.store.shared_cursor().map_err(Into::into)
    }
    fn reset_cursor(&self) -> Result<(), BackendError> {
        self.store.shared_reset_cursor().map_err(Into::into)
    }
    fn ingest(&self, r: &RecordEvent) -> Result<(), BackendError> {
        self.store.shared_ingest(r)?;
        self.wake.notify_one();
        Ok(())
    }
    fn on_state(&self, _: &SyncState) {
        self.wake.notify_one();
    }
    fn on_qualified_replay(&self, _: &record_log::ReplayEnd) {
        self.qualified.store(true, Ordering::Release);
        self.wake.notify_one();
    }
    fn on_replay_invalidated(&self) {
        self.qualified.store(false, Ordering::Release);
    }
    fn on_session_error(&self, e: &BackendError) {
        eprintln!("exhibits record session failed: code={}", e.code());
    }
}
impl Drop for Shared {
    fn drop(&mut self) {
        self.stop();
    }
}
impl Shared {
    pub fn start(
        store: ExhibitStore,
        init: &Initialization,
        client: CapabilityClient,
    ) -> Result<Self, BackendError> {
        let log = RecordLog::from_initialization(init, client.clone())?;
        let principals = Principals::from_initialization(init, client.clone())?;
        let blobs = Blobs::from_initialization(init, client)?;
        store.shared_generation_start()?;
        let generation = store.command_generation()?;
        let (changes, _) = broadcast::channel(32);
        let state = Arc::new(State {
            store,
            projection: Mutex::new(Projection::default()),
            wake: Notify::new(),
            changes,
            actions: tokio::sync::Mutex::new(()),
            generation,
            qualified: AtomicBool::new(false),
            opened: AtomicBool::new(false),
        });
        let shared = Self {
            state,
            tasks: Mutex::new(Vec::new()),
            log,
            principals,
            blobs,
        };
        shared.resume();
        Ok(shared)
    }
    pub fn stop(&self) {
        for task in self
            .tasks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain(..)
        {
            task.abort();
        }
    }
    pub fn resume(&self) {
        self.stop();
        let state = self.state.clone();
        let principals = self.principals.clone();
        self.state.qualified.store(false, Ordering::Release);
        let session = tokio::spawn(record_log::run_session_from_start(
            self.log.clone(),
            state.clone(),
            teamarness_package_sdk::CancellationToken::new(),
            record_log::SessionOptions::default(),
        ));
        let work = tokio::spawn(work_loop(
            state.clone(),
            self.log.clone(),
            principals.clone(),
            self.blobs.clone(),
        ));
        let s = state.clone();
        let authors = tokio::spawn(async move {
            let mut backoff = Duration::from_millis(100);
            loop {
                if let Ok(mut sub) = principals.subscribe(0).await {
                    while let Some(result) = sub.next().await {
                        if result.is_err() {
                            break;
                        }
                        s.wake.notify_one();
                        backoff = Duration::from_millis(100);
                    }
                    sub.close().await;
                }
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        });
        let s = state.clone();
        let blobs = self.blobs.clone();
        let content = tokio::spawn(async move {
            let mut backoff = Duration::from_millis(100);
            loop {
                if let Ok(mut sub) = blobs.subscribe().await {
                    while let Some(result) = sub.next().await {
                        if result.is_err() {
                            break;
                        }
                        let _ = s.changes.send(());
                        backoff = Duration::from_millis(100);
                    }
                    sub.close().await;
                }
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        });
        state.wake.notify_one();
        self.tasks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend([session, work, authors, content]);
    }
    pub fn subscribe(&self) -> broadcast::Receiver<()> {
        self.state.changes.subscribe()
    }
    pub async fn list(&self, r: ListQuery) -> Result<Value, BackendError> {
        let state = self.state.clone();
        tokio::task::spawn_blocking(move || list(&state, r))
            .await
            .map_err(task_error)?
            .map_err(Into::into)
    }
    pub async fn read(&self, r: ReadQuery) -> Result<Value, BackendError> {
        let state = self.state.clone();
        tokio::task::spawn_blocking(move || read(&state, r))
            .await
            .map_err(task_error)?
            .map_err(Into::into)
    }
    /// Display labels for signing keys, for UI responses only: Port responses stay name-free.
    pub async fn names(&self) -> Names {
        // Names are cosmetic: a slow or failed lookup must never hold up the list.
        let Ok(Ok(snapshot)) =
            tokio::time::timeout(Duration::from_secs(2), self.principals.current()).await
        else {
            return Names(None);
        };
        Names(Some(
            snapshot
                .principals
                .into_iter()
                .flat_map(|p| {
                    let label = p.name.unwrap_or_else(|| {
                        let kind = match p.kind {
                            PrincipalKind::Person => "Person",
                            PrincipalKind::Agent => "Agent",
                        };
                        format!("{kind} · {}", p.fingerprint)
                    });
                    p.keys.into_iter().map(move |key| (key, label.clone()))
                })
                .collect(),
        ))
    }
    /// `list` for the Person UI, with each Snapshot's `authorName` (see [`Names::label`]) and its
    /// `editedAt` when the record carries one.
    pub async fn list_named(&self, r: ListQuery) -> Result<Value, BackendError> {
        let (mut page, names) = tokio::join!(self.list(r), self.names());
        if let Ok(page) = &mut page
            && let Some(snapshots) = page["snapshots"].as_array_mut()
        {
            snapshots.iter_mut().for_each(|s| self.decorate(s, &names));
        }
        page
    }
    /// `read` for the Person UI, decorated as in [`Self::list_named`].
    pub async fn read_named(&self, r: ReadQuery) -> Result<Value, BackendError> {
        let (mut manifest, names) = tokio::join!(self.read(r), self.names());
        if let Ok(manifest) = &mut manifest {
            self.decorate(manifest, &names);
        }
        manifest
    }
    fn decorate(&self, snapshot: &mut Value, names: &Names) {
        if let Some(name) = snapshot["author"].as_str().and_then(|key| names.label(key)) {
            snapshot["authorName"] = json!(name);
        }
        let edited = snapshot["snapshotId"].as_str().and_then(|id| {
            let p = self
                .state
                .projection
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            p.snapshots.get(id).and_then(|s| s.manifest.edited_at)
        });
        if let Some(ms) = edited.and_then(|t| i64::try_from(t).ok()) {
            snapshot["editedAt"] = json!(crate::domain::rfc3339(ms));
        }
    }
    pub async fn preferences(&self, show: Option<bool>) -> Result<Value, BackendError> {
        let state = self.state.clone();
        tokio::task::spawn_blocking(move || {
            if let Some(show) = show {
                state.store.shared_set_show_archived(show)?;
                let _ = state.changes.send(());
            }
            Ok::<_, ExhibitsError>(json!({"showArchived":state.store.shared_show_archived()?}))
        })
        .await
        .map_err(task_error)?
        .map_err(Into::into)
    }
}
/// Current Members' display labels by signing key, or `None` when the lookup failed.
pub(crate) struct Names(Option<HashMap<String, String>>);
impl Names {
    /// A current Member's name, or `Person · <fingerprint>` when they have none. A key absent
    /// from a successful lookup has no label, so the UI shows "Former member". After a failed
    /// lookup membership is unknown, so every key shows its short fingerprint.
    pub(crate) fn label(&self, key: &str) -> Option<String> {
        match &self.0 {
            Some(labels) => labels.get(key).cloned(),
            None => Some(key.chars().take(12).collect()),
        }
    }
}
pub(super) fn task_error(e: tokio::task::JoinError) -> BackendError {
    eprintln!("exhibits shared task failed: {e}");
    ExhibitsError::Storage.into()
}
pub(super) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, ExhibitsError> + Send + 'static,
) -> Result<T, BackendError> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(task_error)?
        .map_err(Into::into)
}
async fn work_loop(state: Arc<State>, log: RecordLog, principals: Principals, blobs: Blobs) {
    let mut backoff = Duration::from_millis(100);
    loop {
        state.wake.notified().await;
        let outcome = async {
            let refresh = refresh(&state, &log, &principals, &blobs).await;
            let recovery = super::commands::recover_intents(&state, &log, &blobs).await;
            refresh.and(recovery)
        }
        .await;
        match outcome {
            Ok(()) => backoff = Duration::from_millis(100),
            Err(e) => {
                eprintln!("exhibits shared reconciliation failed: code={}", e.code());
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
                state.wake.notify_one();
            }
        }
    }
}
async fn refresh(
    state: &Arc<State>,
    log: &RecordLog,
    principals: &Principals,
    blobs: &Blobs,
) -> Result<(), BackendError> {
    state.opened.store(false, Ordering::Release);
    let mut all_opened = true;
    let mut after = 0;
    loop {
        let store = state.store.clone();
        let rows = blocking(move || store.shared_inputs(after)).await?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            after = row.ordinal;
            let existing = state
                .projection
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .inputs
                .get(&row.id)
                .cloned();
            let mut input = if let Some(input) = existing {
                input
            } else {
                let opened = log.open(std::slice::from_ref(&row.sealed)).await?;
                match opened.into_iter().next() {
                    Some(record_log::OpenResult::Ready(r))
                        if r.record_id.as_str() == row.id
                            && r.order_key.as_str() == row.order
                            && r.author == row.author
                            && r.purpose == row.purpose
                            && r.signature == row.signature =>
                    {
                        Opened {
                            id: row.id.clone(),
                            order: row.order,
                            author: row.author.clone(),
                            purpose: row.purpose,
                            domain: DomainRecord::decode(&r.canonical),
                            attribution: AuthorResolution::Unknown,
                        }
                    }
                    Some(record_log::OpenResult::WaitingForHistoryAccess) => {
                        all_opened = false;
                        continue;
                    }
                    _ => {
                        // A metadata mismatch did not authenticate this durable input. It
                        // cannot certify absence of an earlier admitted publication.
                        all_opened = false;
                        continue;
                    }
                }
            };
            if input.domain.is_ok() {
                input.attribution = principals
                    .resolve_author(&[row.author])
                    .await?
                    .into_iter()
                    .next()
                    .ok_or_else(|| BackendError::from(ExhibitsError::InvalidRequest))?;
            }
            let s = state.clone();
            blocking(move || {
                let mut p = s
                    .projection
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let mut next = p.clone();
                next.inputs.insert(input.id.clone(), input);
                next.rebuild();
                s.store.shared_project(&next)?;
                *p = next;
                let _ = s.changes.send(());
                Ok(())
            })
            .await?;
        }
    }
    state.opened.store(all_opened, Ordering::Release);
    let _actions = state.actions.lock().await;
    reconcile_owners(state, blobs, None).await
}
pub(super) async fn reconcile_owners(
    state: &Arc<State>,
    blobs: &Blobs,
    only: Option<&str>,
) -> Result<(), BackendError> {
    let mut after = String::new();
    let mut first_error = None;
    loop {
        let store = state.store.clone();
        let cursor = after.clone();
        let work = blocking(move || store.shared_owner_work(&cursor)).await?;
        if work.is_empty() {
            break;
        }
        for w in work {
            after = w.id.clone();
            if only.is_some_and(|id| id != w.id) {
                continue;
            }
            let result = if w.removed {
                blobs.release(&owner(&w.id)).await
            } else {
                let snapshot = state
                    .projection
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .snapshots
                    .get(&w.id)
                    .cloned();
                let Some(s) = snapshot else {
                    continue;
                };
                let descriptors = descriptors(&s);
                let total = s.manifest.files.iter().map(|f| f.size).sum::<u64>();
                // Projection is always background, including replay. Never prefer_fetch.
                blobs
                    .retain(&owner(&w.id), &descriptors, total <= 8 * 1024 * 1024)
                    .await
            };
            if let Err(error) = result {
                if first_error.is_none() {
                    first_error = Some(error);
                }
                continue;
            }
            let store = state.store.clone();
            if let Err(error) = blocking(move || store.shared_owner_done(&w)).await
                && first_error.is_none()
            {
                first_error = Some(error);
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}
pub(crate) fn owner(id: &str) -> String {
    format!("snapshot:{id}")
}
pub(crate) fn descriptors(s: &ProjectedSnapshot) -> Vec<BlobDescriptor> {
    let mut blobs = std::collections::BTreeMap::new();
    for f in &s.manifest.files {
        blobs.insert(
            &f.blob_id,
            BlobDescriptor {
                blob_id: f.blob_id.clone(),
                sha256: f.sha256.clone(),
                size: f.size,
            },
        );
    }
    blobs.into_values().collect()
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ListQuery {
    pub exhibit_id: Option<String>,
    pub root_id: Option<String>,
    pub show_archived: Option<bool>,
    pub before: Option<String>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReadQuery {
    pub snapshot_id: String,
    pub offset: Option<usize>,
}
fn list(state: &State, r: ListQuery) -> Result<Value, ExhibitsError> {
    if let Some(id) = &r.exhibit_id {
        crate::domain::validate_id(id)?;
    }
    if r.root_id
        .as_ref()
        .is_some_and(|id| !crate::domain::is_sha256(id))
    {
        return Err(ExhibitsError::InvalidRequest);
    }
    let show = r
        .show_archived
        .unwrap_or(state.store.shared_show_archived()?);
    let p = state
        .projection
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut snapshots: Vec<_> = p
        .snapshots
        .values()
        .filter(|s| {
            r.exhibit_id
                .as_ref()
                .is_none_or(|id| *id == s.manifest.exhibit_id)
                && r.root_id.as_ref().is_none_or(|id| *id == s.root)
                && (show || !s.archived)
        })
        .collect();
    snapshots.sort_by(|a, b| (&b.order, &b.id).cmp(&(&a.order, &a.id)));
    let (expected, offset) = if let Some(before) = r.before {
        if before.len() > 128 {
            return Err(ExhibitsError::InvalidRequest);
        }
        let (h, n) = before
            .split_once(':')
            .ok_or(ExhibitsError::InvalidRequest)?;
        (
            Some(h.to_owned()),
            n.parse::<usize>()
                .map_err(|_| ExhibitsError::InvalidRequest)?,
        )
    } else {
        (None, 0)
    };
    if offset > snapshots.len() {
        return Err(ExhibitsError::InvalidRequest);
    }
    // Stream the fingerprint and materialize only one page, not all historical JSON.
    let mut digest = Sha256::new();
    digest
        .update(serde_json::to_vec(&json!([r.exhibit_id, r.root_id, show])).map_err(super_error)?);
    let end = offset.saturating_add(64).min(snapshots.len());
    let mut summaries = Vec::with_capacity(end - offset);
    for (index, s) in snapshots.iter().enumerate() {
        let value = summary(s, state.store.shared_removed(&s.id)?);
        digest.update(serde_json::to_vec(&value).map_err(super_error)?);
        if (offset..end).contains(&index) {
            summaries.push(value);
        }
    }
    // A changed exact query refuses continuation instead of mixing lifecycle states.
    let high = crate::store::hex(&digest.finalize());
    if expected.is_some_and(|h| h != high) {
        return Err(ExhibitsError::InvalidRequest);
    }
    let mut result = json!({"highWater":high,"snapshots":summaries,"showArchived":show});
    if end < snapshots.len() {
        result["nextBefore"] = json!(format!("{high}:{end}"));
    }
    Ok(result)
}
fn super_error(e: serde_json::Error) -> ExhibitsError {
    eprintln!("exhibits shared JSON failure: {e}");
    ExhibitsError::Storage
}
fn summary(s: &ProjectedSnapshot, removed: bool) -> Value {
    json!({"snapshotId":s.id,"rootId":s.root,"exhibitId":s.manifest.exhibit_id,"title":s.manifest.title,"orderKey":s.order,"author":s.manifest.author,"archived":s.archived,"locallyRemoved":removed,"conflict":s.conflict,"historicalNewest":s.historical_newest,"defaultVisible":s.default_visible})
}
fn read(state: &State, r: ReadQuery) -> Result<Value, ExhibitsError> {
    if !crate::domain::is_sha256(&r.snapshot_id) {
        return Err(ExhibitsError::InvalidRequest);
    }
    let p = state
        .projection
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let s = p
        .snapshots
        .get(&r.snapshot_id)
        .ok_or(ExhibitsError::NotFound)?;
    let offset = r.offset.unwrap_or(0);
    if offset > s.manifest.files.len() {
        return Err(ExhibitsError::InvalidRequest);
    }
    let end = (offset + 256).min(s.manifest.files.len());
    let mut result = summary(s, state.store.shared_removed(&s.id)?);
    result["entry"] = json!(s.manifest.entry);
    result["fileCount"] = json!(s.manifest.files.len());
    result["files"] = json!(s.manifest.files[offset..end]);
    if let Some(base) = &s.manifest.base {
        result["baseId"] = json!(base);
    }
    if end < s.manifest.files.len() {
        result["nextOffset"] = json!(end);
    }
    Ok(result)
}
