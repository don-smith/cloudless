use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use cloudless_package_contract::media_types::media_type_for_path;
use cloudless_package_sdk::capabilities::content_views::{
    ContentFile, ContentSource, ContentViews,
};
use cloudless_package_sdk::{
    BackendError, Context, Empty, Router, event_channel, ports::PortActor,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use tokio::sync::broadcast;

use crate::domain::{
    ExhibitsError, LIST_PAGE, MAX_WRITE_BYTES, MIN_TEXT_PAGE_BYTES, TEXT_PAGE_BYTES, is_text,
    rfc3339, validate_chunk_header,
};
use crate::guide;
use crate::store::{
    Author, Clock, DraftUpdate, ExhibitStore, Missing, content_source_path, system_clock,
};

/// The Port Contract this Package provides.
pub const CONTRACT: &str = "team.cloudless.exhibits";
/// How often garbage collection runs while the Backend runs, beside the pass at startup.
const GC_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// Draft changes buffered per UI subscription. A subscriber that falls this far behind has its
/// subscription ended, and re-lists when it subscribes again.
const CHANGE_BUFFER: usize = 64;

/// One Draft change, as the `exhibits.changed` subscription delivers it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DraftChange {
    pub exhibit_id: String,
    /// The new revision, or 0 when the Draft was deleted.
    pub revision: u64,
    pub deleted: bool,
}

/// Everything one activation of Exhibits owns.
pub struct ExhibitsActive {
    store: ExhibitStore,
    views: ContentViews,
    draft_views: crate::draft_views::DraftViews,
    installation: String,
    shared: crate::snapshots::Shared,
    changes: broadcast::Sender<DraftChange>,
    collector: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// The Person UI's last list and selection, kept in memory so it survives remounts while the
    /// app runs and resets when it closes.
    view_state: Mutex<ViewState>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PutRequest {
    sha256: String,
    size: u64,
    chunk_index: u64,
    chunk_count: u64,
    data: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteRequest {
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MissingRequest {
    sha256s: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateFile {
    path: String,
    sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateRequest {
    exhibit_id: String,
    title: String,
    entry: String,
    files: Vec<UpdateFile>,
    #[serde(default)]
    expected_revision: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListRequest {
    #[serde(default)]
    before: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadRequest {
    exhibit_id: String,
    #[serde(default)]
    offset: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileReadRequest {
    sha256: String,
    chunk_index: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TextRequest {
    sha256: String,
    #[serde(default)]
    offset: u64,
    max_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteRequest {
    exhibit_id: String,
    #[serde(default)]
    expected_revision: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenRequest {
    exhibit_id: String,
}

/// The Exhibits Backend on the wall clock.
#[must_use]
pub fn router() -> Router<ExhibitsActive> {
    router_with_clock(system_clock())
}

/// The Exhibits Backend on `clock`, which a test controls.
#[must_use]
pub fn router_with_clock(clock: Clock) -> Router<ExhibitsActive> {
    Router::new(move |activation| {
        let clock = clock.clone();
        let initialization = activation.initialization().clone();
        let capabilities = activation.capabilities().clone();
        let cancellation = activation.cancellation().clone();
        async move {
            let views = ContentViews::from_initialization(&initialization, capabilities.clone())
                .map_err(|cause| capability_error("content-views", &cause))?;
            let directory = initialization.data_directory().path().to_owned();
            let store = cloudless_package_sdk::blocking(&cancellation, move |_| {
                let store = ExhibitStore::open(directory, clock)?;
                store.collect_garbage()?;
                Ok(store)
            })
            .await?;
            let shared =
                crate::snapshots::Shared::start(store.clone(), &initialization, capabilities)?;
            let (changes, _) = broadcast::channel(CHANGE_BUFFER);
            let collector = tokio::spawn(collect_periodically(store.clone()));
            Ok(ExhibitsActive {
                store,
                views,
                draft_views: crate::draft_views::DraftViews::default(),
                installation: initialization.installation().identity.clone(),
                shared,
                changes,
                collector: Mutex::new(Some(collector)),
                view_state: Mutex::default(),
            })
        }
    })
    .on_dispose(|state: Arc<ExhibitsActive>| async move {
        state.stop_collector();
        state.shared.stop();
        Ok(())
    })
    .on_suspend(|state: Arc<ExhibitsActive>| async move {
        state.stop_collector();
        state.shared.stop();
        Ok(())
    })
    .on_resume(|state: Arc<ExhibitsActive>| async move {
        state.shared.resume();
        *state
            .collector
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(tokio::spawn(collect_periodically(state.store.clone())));
        Ok(())
    })
    .port_request(
        CONTRACT,
        "runtime.guide",
        "query",
        |context: Context<ExhibitsActive>, actor: PortActor, _: Empty| async move {
            authorize(&context, &actor)?;
            Ok(guide::guide())
        },
    )
    .port_request(CONTRACT, "file.put", "command", file_put)
    .port_request(CONTRACT, "file.write", "command", file_write)
    .port_request(CONTRACT, "files.missing", "query", files_missing)
    .port_request(CONTRACT, "draft.update", "command", draft_update)
    .port_request(
        CONTRACT,
        "exhibit.list",
        "query",
        |context: Context<ExhibitsActive>, actor: PortActor, request: ListRequest| async move {
            authorize(&context, &actor)?;
            list(&context, request).await
        },
    )
    .port_request(CONTRACT, "exhibit.read", "query", exhibit_read)
    .port_request(CONTRACT, "file.read", "query", file_read)
    .port_request(CONTRACT, "file.text", "query", file_text)
    .port_request(CONTRACT, "draft.delete", "command", draft_delete)
    .port_request(CONTRACT, "draft.history", "query", draft_history_port)
    .port_request(CONTRACT, "draft.revision.read", "query", revision_read_port)
    .port_request(CONTRACT, "draft.restore", "command", draft_restore_port)
    .port_request(
        CONTRACT,
        "snapshot.list",
        "query",
        |c: Context<ExhibitsActive>, a: PortActor, r: crate::snapshots::ListQuery| async move {
            authorize(&c, &a)?;
            c.state().shared.list(r).await
        },
    )
    .port_request(
        CONTRACT,
        "snapshot.read",
        "query",
        |c: Context<ExhibitsActive>, a: PortActor, r: crate::snapshots::ReadQuery| async move {
            authorize(&c, &a)?;
            c.state().shared.read(r).await
        },
    )
    .request(
        "snapshot.list",
        |c: Context<ExhibitsActive>, r: crate::snapshots::ListQuery| async move {
            c.state().shared.list_named(r).await
        },
    )
    .request(
        "snapshot.read",
        |c: Context<ExhibitsActive>, r: crate::snapshots::ReadQuery| async move {
            c.state().shared.read_named(r).await
        },
    )
    .request(
        "snapshot.preferences",
        |c: Context<ExhibitsActive>, r: PreferencesRequest| async move {
            c.state().shared.preferences(r.show_archived).await
        },
    )
    .subscription(
        "snapshots.changed",
        |c: Context<ExhibitsActive>, _: Empty| async move { shared_changes(&c) },
    )
    .port_event(
        CONTRACT,
        "snapshots.changed",
        |c: Context<ExhibitsActive>, a: PortActor| async move {
            authorize(&c, &a)?;
            shared_changes(&c)
        },
    )
    .request("snapshot.publish", snapshot_publish)
    .request("snapshot.publication.status", publication_status)
    .request(
        "snapshot.publication.pending",
        |c: Context<ExhibitsActive>, r: OpenRequest| async move {
            c.state().shared.publication_pending(r.exhibit_id).await
        },
    )
    .request("snapshot.publication.cancel", publication_cancel)
    .port_request(
        CONTRACT,
        "snapshot.publish",
        "command",
        snapshot_publish_port,
    )
    .port_request(
        CONTRACT,
        "snapshot.publication.status",
        "query",
        publication_status_port,
    )
    .port_request(
        CONTRACT,
        "snapshot.publication.pending",
        "query",
        |c: Context<ExhibitsActive>, a: PortActor, r: OpenRequest| async move {
            authorize(&c, &a)?;
            c.state().shared.publication_pending(r.exhibit_id).await
        },
    )
    .port_request(
        CONTRACT,
        "snapshot.publication.cancel",
        "command",
        publication_cancel_port,
    )
    .request("snapshot.open", snapshot_open)
    .request("snapshot.status", snapshot_status)
    .request("snapshot.remove", snapshot_remove_ui)
    .request("snapshot.restore", snapshot_restore_ui)
    .request("snapshot.continue", snapshot_continue_ui)
    .request("snapshot.archive", snapshot_archive_ui)
    .port_request(CONTRACT, "snapshot.status", "query", snapshot_status_port)
    .port_request(CONTRACT, "snapshot.remove", "command", snapshot_remove_port)
    .port_request(
        CONTRACT,
        "snapshot.restore",
        "command",
        snapshot_restore_port,
    )
    .port_request(
        CONTRACT,
        "snapshot.continue",
        "command",
        snapshot_continue_port,
    )
    .port_request(
        CONTRACT,
        "snapshot.archive",
        "command",
        snapshot_archive_port,
    )
    .request("draft.history", draft_history_ui)
    .request("draft.revision.read", revision_read)
    .request("draft.revision.open", revision_open)
    .request("draft.restore", draft_restore_ui)
    .request("draft.delete", draft_delete_ui)
    .request("draft.revision.delete", revision_delete_ui)
    .port_request(
        CONTRACT,
        "draft.revision.delete",
        "command",
        revision_delete_port,
    )
    .request(
        "view.state",
        |c: Context<ExhibitsActive>, r: ViewStateRequest| async move { view_state(&c, r) },
    )
    .request(
        "exhibit.list",
        |context: Context<ExhibitsActive>, request: ListRequest| async move {
            list(&context, request).await
        },
    )
    .request("exhibit.open", exhibit_open)
    .subscription(
        "exhibits.changed",
        |context: Context<ExhibitsActive>, _: Empty| async move {
            let (sender, subscription) = event_channel(CHANGE_BUFFER);
            let mut changes = context.state().changes.subscribe();
            tokio::spawn(async move {
                // A lagged subscriber is ended rather than silently skipped, so it re-lists.
                while let Ok(change) = changes.recv().await {
                    let Ok(event) = serde_json::to_value(&change) else {
                        return;
                    };
                    if sender.send(event).await.is_err() {
                        return;
                    }
                }
            });
            Ok(subscription)
        },
    )
}

impl ExhibitsActive {
    fn stop_collector(&self) {
        if let Some(collector) = self
            .collector
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            collector.abort();
        }
    }

    fn changed(&self, exhibit_id: &str, revision: u64, deleted: bool) {
        // No subscriber is not an error: the UI re-lists when it subscribes.
        let _ = self.changes.send(DraftChange {
            exhibit_id: exhibit_id.to_owned(),
            revision,
            deleted,
        });
    }
}

impl Drop for ExhibitsActive {
    fn drop(&mut self) {
        self.stop_collector();
    }
}

async fn collect_periodically(store: ExhibitStore) {
    let mut interval = tokio::time::interval(GC_INTERVAL);
    // The first tick completes at once; the activation already collected.
    interval.tick().await;
    loop {
        interval.tick().await;
        let store = store.clone();
        let outcome = tokio::task::spawn_blocking(move || store.collect_garbage()).await;
        if !matches!(outcome, Ok(Ok(_))) {
            eprintln!("exhibits garbage collection failed; it runs again next interval");
        }
    }
}

fn capability_error(operation: &str, cause: &BackendError) -> BackendError {
    eprintln!(
        "exhibits capability failure: operation={operation} code={} retryable={}",
        cause.code(),
        cause.retryable()
    );
    ExhibitsError::ContentViewsUnavailable {
        cause: cause.code().to_owned(),
    }
    .into()
}

/// Both the local Installation Person and a locally bound Agent may call every Port. A Person
/// of another Installation is refused.
fn authorize(context: &Context<ExhibitsActive>, actor: &PortActor) -> Result<(), BackendError> {
    match actor {
        PortActor::Person { identity } if *identity == context.state().installation => Ok(()),
        PortActor::Agent { .. } => Ok(()),
        PortActor::Person { .. } => Err(ExhibitsError::ActorUnauthorized.into()),
    }
}

/// Runs store work off the async runtime.
async fn on_store<T, F>(context: &Context<ExhibitsActive>, work: F) -> Result<T, BackendError>
where
    F: FnOnce(&ExhibitStore) -> Result<T, ExhibitsError> + Send + 'static,
    T: Send + 'static,
{
    let store = context.state().store.clone();
    context
        .blocking(move |_| work(&store).map_err(BackendError::from))
        .await
}

async fn file_put(
    context: Context<ExhibitsActive>,
    actor: PortActor,
    request: PutRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&context, &actor)?;
    // The header is checked before the data is decoded, so an oversized file is refused at its
    // first chunk without work.
    validate_chunk_header(
        &request.sha256,
        request.size,
        request.chunk_index,
        request.chunk_count,
    )?;
    let data = STANDARD
        .decode(request.data.as_bytes())
        .map_err(|_| ExhibitsError::InvalidChunk { reason: "base64" })?;
    let complete = on_store(&context, move |store| {
        store.put_chunk(
            &request.sha256,
            request.size,
            request.chunk_index,
            request.chunk_count,
            &data,
        )
    })
    .await?;
    Ok(json!({ "complete": complete }))
}

/// Stores a whole text file for a caller that cannot hash or encode: the Provider computes the
/// SHA-256 and stores the UTF-8 bytes as a completed `file.put` would.
async fn file_write(
    context: Context<ExhibitsActive>,
    actor: PortActor,
    request: WriteRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&context, &actor)?;
    if request.text.len() > MAX_WRITE_BYTES {
        return Err(ExhibitsError::TooLarge { limit: "text" }.into());
    }
    if !is_text(&request.text) {
        return Err(ExhibitsError::NotText.into());
    }
    let size = request.text.len();
    let sha256 = on_store(&context, move |store| {
        store.write_whole(request.text.as_bytes())
    })
    .await?;
    Ok(json!({ "sha256": sha256, "size": size }))
}

async fn files_missing(
    context: Context<ExhibitsActive>,
    actor: PortActor,
    request: MissingRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&context, &actor)?;
    let missing = on_store(&context, move |store| store.missing(&request.sha256s)).await?;
    let missing: Vec<JsonValue> = missing
        .into_iter()
        .map(|(sha256, missing)| match missing {
            Missing::All => json!({ "sha256": sha256, "chunks": "all" }),
            Missing::Chunks(chunks) => json!({ "sha256": sha256, "chunks": chunks }),
        })
        .collect();
    Ok(json!({ "missing": missing }))
}

async fn draft_update(
    context: Context<ExhibitsActive>,
    actor: PortActor,
    request: UpdateRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&context, &actor)?;
    let update = DraftUpdate {
        author: match actor {
            PortActor::Person { identity } => Author {
                kind: "person",
                identity,
            },
            PortActor::Agent { identity, .. } => Author {
                kind: "agent",
                identity,
            },
        },
        id: request.exhibit_id,
        title: request.title,
        entry: request.entry,
        files: request
            .files
            .into_iter()
            .map(|file| (file.path, file.sha256))
            .collect(),
        expected_revision: request.expected_revision,
    };
    let id = update.id.clone();
    let revision = on_store(&context, move |store| store.update_draft(&update)).await?;
    context.state().changed(&id, revision, false);
    Ok(json!({ "revision": revision }))
}

async fn list(
    context: &Context<ExhibitsActive>,
    request: ListRequest,
) -> Result<JsonValue, BackendError> {
    let limit = request.limit.unwrap_or(LIST_PAGE);
    if limit == 0 || limit > LIST_PAGE {
        return Err(ExhibitsError::InvalidRequest.into());
    }
    let page = on_store(context, move |store| {
        store.list(request.before.as_deref(), limit)
    })
    .await?;
    let exhibits: Vec<JsonValue> = page
        .drafts
        .into_iter()
        .map(|draft| {
            json!({
                "id": draft.id,
                "title": draft.title,
                "updatedAt": rfc3339(draft.updated_at),
                "kind": "draft",
                "revision": draft.revision,
            })
        })
        .collect();
    let mut answer = json!({ "exhibits": exhibits });
    if let Some(next) = page.next_before {
        answer["nextBefore"] = json!(next);
    }
    Ok(answer)
}

async fn exhibit_read(
    context: Context<ExhibitsActive>,
    actor: PortActor,
    request: ReadRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&context, &actor)?;
    let id = request.exhibit_id.clone();
    let offset = request.offset.unwrap_or(0);
    let manifest = on_store(&context, move |store| store.read(&id, offset)).await?;
    let files: Vec<JsonValue> = manifest
        .files
        .into_iter()
        .map(|file| {
            json!({
                "path": file.path,
                "sha256": file.sha256,
                "size": file.size,
                "mediaType": media_type_for_path(&file.path).unwrap_or("application/octet-stream"),
            })
        })
        .collect();
    let mut answer = json!({
        "exhibitId": request.exhibit_id,
        "title": manifest.title,
        "entry": manifest.entry,
        "revision": manifest.revision,
        "updatedAt": rfc3339(manifest.updated_at),
        "updatedBy": { "kind": manifest.updated_by.kind, "identity": manifest.updated_by.identity },
        "fileCount": manifest.file_count,
        "files": files,
    });
    if let Some(next) = manifest.next_offset {
        answer["nextOffset"] = json!(next);
    }
    Ok(answer)
}

async fn file_read(
    context: Context<ExhibitsActive>,
    actor: PortActor,
    request: FileReadRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&context, &actor)?;
    let (data, count) = on_store(&context, move |store| {
        store.read_chunk(&request.sha256, request.chunk_index)
    })
    .await?;
    Ok(json!({ "data": STANDARD.encode(data), "chunkCount": count }))
}

/// Reads a stored text file as UTF-8 text, one page at a time, for a caller that cannot decode
/// base64. A page ends on a character boundary; `nextOffset` names where the next one starts.
async fn file_text(
    context: Context<ExhibitsActive>,
    actor: PortActor,
    request: TextRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&context, &actor)?;
    let max_bytes = request.max_bytes.unwrap_or(TEXT_PAGE_BYTES);
    if !(MIN_TEXT_PAGE_BYTES..=MAX_WRITE_BYTES).contains(&max_bytes) {
        return Err(ExhibitsError::InvalidRequest.into());
    }
    let offset = request.offset;
    let (bytes, size) = on_store(&context, move |store| {
        store.read_range(&request.sha256, offset, max_bytes as u64)
    })
    .await?;
    let end = offset + bytes.len() as u64;
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        // A character cut by the page end is left for the next page; anything else is not text.
        Err(error) if end < size && error.utf8_error().error_len().is_none() => {
            let valid = error.utf8_error().valid_up_to();
            let mut bytes = error.into_bytes();
            bytes.truncate(valid);
            String::from_utf8(bytes).map_err(|_| ExhibitsError::NotText)?
        }
        Err(_) => return Err(ExhibitsError::NotText.into()),
    };
    if !is_text(&text) {
        return Err(ExhibitsError::NotText.into());
    }
    let next = offset + text.len() as u64;
    let mut answer = json!({ "text": text, "size": size });
    if next < size {
        answer["nextOffset"] = json!(next);
    }
    Ok(answer)
}

async fn draft_delete(
    context: Context<ExhibitsActive>,
    actor: PortActor,
    request: DeleteRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&context, &actor)?;
    delete_with_views(context, request.exhibit_id, request.expected_revision, None).await
}

async fn delete_with_views(
    context: Context<ExhibitsActive>,
    id: String,
    expected: Option<u64>,
    guarded: Option<GuardedDeleteRequest>,
) -> Result<JsonValue, BackendError> {
    let state = context.state().clone();
    tokio::spawn(async move {
        let _admission = state.draft_views.admit(&id).await;
        let store = state.store.clone();
        let check_id = id.clone();
        let check = guarded.clone();
        let author = Author {
            kind: "person",
            identity: state.installation.clone(),
        };
        let check_author = author.clone();
        let original = tokio::task::spawn_blocking(move || {
            if let Some(ref g) = check
                && let Some(result) = store.delete_receipt(
                    &check_id,
                    &g.incarnation,
                    g.expected_revision,
                    &g.operation_id,
                    &check_author,
                )?
            {
                return Ok(Some(result));
            }
            store.check_delete(
                &check_id,
                check.as_ref().map(|g| g.incarnation.as_str()),
                expected,
            )?;
            Ok::<_, ExhibitsError>(None)
        })
        .await
        .map_err(task_error)??;
        if let Some(deleted) = original {
            return Ok(json!({"deleted":deleted}));
        }
        state
            .draft_views
            .close(&id, &state.views)
            .await
            .map_err(|cause| capability_error("content-views.close", &cause))?;
        let store = state.store.clone();
        let delete_id = id.clone();
        let deleted = tokio::task::spawn_blocking(move || {
            if let Some(g) = guarded {
                store.delete_guarded(
                    &delete_id,
                    &g.incarnation,
                    g.expected_revision,
                    &g.operation_id,
                    &author,
                )
            } else {
                store.delete(&delete_id, expected)
            }
        })
        .await
        .map_err(task_error)??;
        if deleted {
            state.changed(&id, 0, true);
        }
        Ok(json!({"deleted":deleted}))
    })
    .await
    .map_err(task_error)?
}

fn task_error(cause: tokio::task::JoinError) -> BackendError {
    eprintln!("exhibits lifecycle task failed: {cause}");
    ExhibitsError::Storage.into()
}

async fn exhibit_open(
    context: Context<ExhibitsActive>,
    request: OpenRequest,
) -> Result<JsonValue, BackendError> {
    open_revision(context, request.exhibit_id, None).await
}
async fn revision_open(
    context: Context<ExhibitsActive>,
    request: RevisionRequest,
) -> Result<JsonValue, BackendError> {
    open_revision(context, request.exhibit_id.clone(), Some(request)).await
}
async fn open_revision(
    context: Context<ExhibitsActive>,
    id: String,
    exact: Option<RevisionRequest>,
) -> Result<JsonValue, BackendError> {
    let state = context.state().clone();
    tokio::spawn(async move {
        let _admission = state.draft_views.admit(&id).await;
        let store = state.store.clone();
        let read_id = id.clone();
        let (incarnation, entry, revision, files) = tokio::task::spawn_blocking(move || {
            let (incarnation, revision) = if let Some(exact) = exact {
                (exact.incarnation, exact.revision)
            } else {
                let history = store.history(&read_id, None)?;
                (history.incarnation, history.head)
            };
            let mut manifest = store.read_revision(&read_id, &incarnation, revision, 0)?;
            while let Some(offset) = manifest.next_offset {
                let page = store.read_revision(&read_id, &incarnation, revision, offset)?;
                manifest.files.extend(page.files);
                manifest.next_offset = page.next_offset;
            }
            Ok::<_, ExhibitsError>((incarnation, manifest.entry, revision, manifest.files))
        })
        .await
        .map_err(task_error)??;
        let files: Vec<ContentFile> = files
            .into_iter()
            .map(|file| ContentFile {
                source: ContentSource::File {
                    path: content_source_path(&file.sha256),
                },
                path: file.path,
                sha256: file.sha256,
                size: file.size,
            })
            .collect();
        let _opening = state.draft_views.opening.lock().await;
        state
            .draft_views
            .make_room(&state.views)
            .await
            .map_err(|cause| capability_error("content-views.close", &cause))?;
        let view = state
            .views
            .open(&entry, &files)
            .await
            .map_err(|cause| capability_error("content-views.open", &cause))?;
        state
            .draft_views
            .remember(id, incarnation, revision, view.view);
        Ok(json!({"url":view.url,"revision":revision}))
    })
    .await
    .map_err(task_error)?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HistoryRequest {
    exhibit_id: String,
    before: Option<String>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevisionRequest {
    exhibit_id: String,
    incarnation: String,
    revision: u64,
    offset: Option<usize>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreRequest {
    exhibit_id: String,
    incarnation: String,
    source_revision: u64,
    expected_revision: u64,
    operation_id: String,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GuardedDeleteRequest {
    exhibit_id: String,
    incarnation: String,
    expected_revision: u64,
    operation_id: String,
}

async fn draft_history_port(
    c: Context<ExhibitsActive>,
    actor: PortActor,
    r: HistoryRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &actor)?;
    draft_history(c, r).await
}
async fn revision_read_port(
    c: Context<ExhibitsActive>,
    actor: PortActor,
    r: RevisionRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &actor)?;
    revision_read(c, r).await
}
async fn draft_restore_port(
    c: Context<ExhibitsActive>,
    actor: PortActor,
    r: RestoreRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &actor)?;
    restore_revision(c, r, actor_author(actor)).await
}
fn actor_author(actor: PortActor) -> Author {
    match actor {
        PortActor::Person { identity } => Author {
            kind: "person",
            identity,
        },
        PortActor::Agent { identity, .. } => Author {
            kind: "agent",
            identity,
        },
    }
}
async fn draft_restore_ui(
    c: Context<ExhibitsActive>,
    r: RestoreRequest,
) -> Result<JsonValue, BackendError> {
    let author = Author {
        kind: "person",
        identity: c.state().installation.clone(),
    };
    restore_revision(c, r, author).await
}
async fn restore_revision(
    c: Context<ExhibitsActive>,
    r: RestoreRequest,
    author: Author,
) -> Result<JsonValue, BackendError> {
    let id = r.exhibit_id.clone();
    let revision = on_store(&c, move |s| {
        s.restore(
            &r.exhibit_id,
            &r.incarnation,
            r.source_revision,
            r.expected_revision,
            &r.operation_id,
            &author,
        )
    })
    .await?;
    c.state().changed(&id, revision, false);
    Ok(json!({"revision":revision}))
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevisionDeleteRequest {
    exhibit_id: String,
    incarnation: String,
    revision: u64,
    expected_revision: u64,
    operation_id: String,
}
/// Deletes one earlier revision, then closes any view still showing it. An exact retry repeats
/// the view closure, so a failed close is recoverable.
async fn revision_delete_ui(
    c: Context<ExhibitsActive>,
    r: RevisionDeleteRequest,
) -> Result<JsonValue, BackendError> {
    let author = person(c.state());
    revision_delete(c, r, author).await
}
/// The Port form of `draft.revision.delete`: the receipt binds the Host-derived actor.
async fn revision_delete_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: RevisionDeleteRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    revision_delete(c, r, actor_author(a)).await
}
async fn revision_delete(
    c: Context<ExhibitsActive>,
    r: RevisionDeleteRequest,
    author: Author,
) -> Result<JsonValue, BackendError> {
    let state = c.state().clone();
    tokio::spawn(async move {
        let _admission = state.draft_views.admit(&r.exhibit_id).await;
        let store = state.store.clone();
        let request = r.clone();
        let deleted = tokio::task::spawn_blocking(move || {
            store.delete_revision(
                &request.exhibit_id,
                &request.incarnation,
                request.revision,
                request.expected_revision,
                &request.operation_id,
                &author,
            )
        })
        .await
        .map_err(task_error)??;
        state
            .draft_views
            .close_revision(&r.exhibit_id, &r.incarnation, r.revision, &state.views)
            .await
            .map_err(|cause| capability_error("content-views.close", &cause))?;
        if deleted {
            state.changed(&r.exhibit_id, r.expected_revision, false);
        }
        Ok(json!({"deleted":deleted}))
    })
    .await
    .map_err(task_error)?
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ViewState {
    expanded: Vec<String>,
    /// The UI's panel layout (SDK `PanelLayoutState`), keyed by panel id.
    #[serde(skip_serializing_if = "Option::is_none")]
    layout: Option<std::collections::BTreeMap<String, PanelLayoutEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    selection: Option<ViewSelection>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PanelLayoutEntry {
    width: u32,
    collapsed: bool,
}
const MAX_PANELS: usize = 16;
const MAX_PANEL_WIDTH: u32 = 4096;
/// A panel id: a lowercase letter, then up to 31 of `a-z`, `0-9` and `-` (SDK `PANEL_ID_PATTERN`).
fn valid_panel_id(id: &str) -> bool {
    let mut chars = id.chars();
    id.len() <= 32
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum ViewSelection {
    Draft {
        #[serde(rename = "exhibitId")]
        exhibit_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        revision: Option<u64>,
    },
    Snapshot {
        #[serde(rename = "snapshotId")]
        snapshot_id: String,
    },
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ViewStateRequest {
    set: Option<ViewState>,
}
const MAX_EXPANDED: usize = 256;
fn view_state(c: &Context<ExhibitsActive>, r: ViewStateRequest) -> Result<JsonValue, BackendError> {
    let mut current = c
        .state()
        .view_state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(set) = r.set {
        let valid = set.expanded.len() <= MAX_EXPANDED
            && set
                .expanded
                .iter()
                .all(|id| crate::domain::validate_id(id).is_ok())
            && match &set.selection {
                Some(ViewSelection::Draft { exhibit_id, .. }) => {
                    crate::domain::validate_id(exhibit_id).is_ok()
                }
                Some(ViewSelection::Snapshot { snapshot_id }) => {
                    crate::domain::is_sha256(snapshot_id)
                }
                None => true,
            }
            && set.layout.as_ref().is_none_or(|layout| {
                layout.len() <= MAX_PANELS
                    && layout
                        .iter()
                        .all(|(id, entry)| valid_panel_id(id) && entry.width <= MAX_PANEL_WIDTH)
            });
        if !valid {
            return Err(ExhibitsError::InvalidRequest.into());
        }
        *current = set;
    }
    serde_json::to_value(&*current).map_err(|_| ExhibitsError::Storage.into())
}

async fn draft_delete_ui(
    c: Context<ExhibitsActive>,
    r: GuardedDeleteRequest,
) -> Result<JsonValue, BackendError> {
    delete_with_views(c, r.exhibit_id.clone(), Some(r.expected_revision), Some(r)).await
}
async fn draft_history(
    c: Context<ExhibitsActive>,
    r: HistoryRequest,
) -> Result<JsonValue, BackendError> {
    let h = on_store(&c, move |s| s.history(&r.exhibit_id, r.before.as_deref())).await?;
    let revisions:Vec<_>=h.revisions.into_iter().map(|r| {
        let mut value=json!({"revision":r.revision,"title":r.title,"updatedAt":rfc3339(r.updated_at),"updatedBy":{"kind":r.updated_by.kind,"identity":r.updated_by.identity},"operation":r.operation});
        if let Some(source)=r.source_revision {value["sourceRevision"]=json!(source);}value
    }).collect();
    let mut value = json!({"incarnation":h.incarnation,"head":h.head,"earliestRevision":h.earliest_revision,"highWater":h.high_water,"revisions":revisions});
    if let Some(next) = h.next_before {
        value["nextBefore"] = json!(next);
    }
    Ok(value)
}
/// `draft.history` for the Person UI: each revision also carries its author's current display
/// name and, when this Installation shared it, whether that Snapshot is committed and its ID. Port
/// responses stay unchanged.
async fn draft_history_ui(
    c: Context<ExhibitsActive>,
    r: HistoryRequest,
) -> Result<JsonValue, BackendError> {
    let mut value = draft_history(c.clone(), r).await?;
    let incarnation = value["incarnation"].as_str().unwrap_or_default().to_owned();
    let (published, names) = tokio::join!(
        on_store(&c, move |s| s.revision_publications(&incarnation)),
        c.state().shared.names()
    );
    let published: std::collections::HashMap<u64, (bool, Option<String>)> = published?
        .into_iter()
        .map(|(revision, shared, snapshot)| (revision, (shared, snapshot)))
        .collect();
    for revision in value["revisions"].as_array_mut().into_iter().flatten() {
        if let Some(name) = revision["updatedBy"]["identity"]
            .as_str()
            .and_then(|key| names.label(key))
        {
            revision["updatedBy"]["name"] = json!(name);
        }
        if let Some((shared, snapshot)) = revision["revision"]
            .as_u64()
            .and_then(|n| published.get(&n))
        {
            revision["shared"] = json!(if *shared { "shared" } else { "pending" });
            if let Some(snapshot) = snapshot {
                revision["snapshotId"] = json!(snapshot);
            }
        }
    }
    Ok(value)
}
async fn revision_read(
    c: Context<ExhibitsActive>,
    r: RevisionRequest,
) -> Result<JsonValue, BackendError> {
    let id = r.exhibit_id.clone();
    let incarnation = r.incarnation.clone();
    let m = on_store(&c, move |s| {
        s.read_revision(
            &r.exhibit_id,
            &r.incarnation,
            r.revision,
            r.offset.unwrap_or(0),
        )
    })
    .await?;
    let files:Vec<_>=m.files.into_iter().map(|f|json!({"path":f.path,"sha256":f.sha256,"size":f.size,"mediaType":media_type_for_path(&f.path).unwrap_or("application/octet-stream")})).collect();
    let mut value = json!({"exhibitId":id,"incarnation":incarnation,"revision":m.revision,"title":m.title,"entry":m.entry,"updatedAt":rfc3339(m.updated_at),"updatedBy":{"kind":m.updated_by.kind,"identity":m.updated_by.identity},"fileCount":m.file_count,"files":files});
    if let Some(next) = m.next_offset {
        value["nextOffset"] = json!(next);
    }
    Ok(value)
}

#[cfg(test)]
mod tests;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreferencesRequest {
    show_archived: Option<bool>,
}
fn shared_changes(
    c: &Context<ExhibitsActive>,
) -> Result<cloudless_package_sdk::EventSubscription, BackendError> {
    let mut changes = c.state().shared.subscribe();
    let (sender, subscription) = event_channel(32);
    tokio::spawn(async move {
        while let Ok(()) = changes.recv().await {
            if sender.send(json!({})).await.is_err() {
                return;
            }
        }
    });
    Ok(subscription)
}

fn person(state: &ExhibitsActive) -> Author {
    Author {
        kind: "person",
        identity: state.installation.clone(),
    }
}
async fn snapshot_publish(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::PublishRequest,
) -> Result<JsonValue, BackendError> {
    let state = c.state().clone();
    tokio::spawn(async move { state.shared.publish(r, person(&state)).await })
        .await
        .map_err(task_error)?
}
async fn publication_status(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::OperationRequest,
) -> Result<JsonValue, BackendError> {
    c.state()
        .shared
        .publication_status(r, person(c.state()))
        .await
}
async fn publication_cancel(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::OperationRequest,
) -> Result<JsonValue, BackendError> {
    let state = c.state().clone();
    tokio::spawn(async move { state.shared.cancel(r, person(&state)).await })
        .await
        .map_err(task_error)?
}
/// Port publication always captures as this Installation's Person: Snapshot records require a
/// Person signer (`SNAPSHOT_FORMAT.md`), so a bound Agent shares on the Person's behalf. The
/// Port only gates who may ask.
async fn snapshot_publish_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: crate::snapshots::PublishRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    snapshot_publish(c, r).await
}
async fn publication_status_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: crate::snapshots::OperationRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    publication_status(c, r).await
}
async fn publication_cancel_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: crate::snapshots::OperationRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    publication_cancel(c, r).await
}
async fn snapshot_status(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::SnapshotRequest,
) -> Result<JsonValue, BackendError> {
    c.state().shared.content_status(r).await
}
async fn snapshot_status_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: crate::snapshots::SnapshotRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    snapshot_status(c, r).await
}
async fn snapshot_open(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::SnapshotRequest,
) -> Result<JsonValue, BackendError> {
    let state = c.state().clone();
    tokio::spawn(async move {
        state
            .shared
            .open_snapshot(r, &state.views, &state.draft_views)
            .await
    })
    .await
    .map_err(task_error)?
}
async fn retention_command(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::RetentionRequest,
    removed: bool,
    a: Author,
) -> Result<JsonValue, BackendError> {
    let state = c.state().clone();
    tokio::spawn(async move {
        state
            .shared
            .retention(r, removed, a, &state.views, &state.draft_views)
            .await
    })
    .await
    .map_err(task_error)?
}
async fn snapshot_remove_ui(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::RetentionRequest,
) -> Result<JsonValue, BackendError> {
    let a = person(c.state());
    retention_command(c, r, true, a).await
}
async fn snapshot_restore_ui(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::RetentionRequest,
) -> Result<JsonValue, BackendError> {
    let a = person(c.state());
    retention_command(c, r, false, a).await
}
async fn snapshot_remove_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: crate::snapshots::RetentionRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    retention_command(c, r, true, actor_author(a)).await
}
async fn snapshot_restore_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: crate::snapshots::RetentionRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    retention_command(c, r, false, actor_author(a)).await
}
async fn continue_command(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::ContinueRequest,
    a: Author,
) -> Result<JsonValue, BackendError> {
    let state = c.state().clone();
    tokio::spawn(async move {
        let _admission = state.draft_views.admit(&r.exhibit_id).await;
        let id = r.exhibit_id.clone();
        let result = state.shared.continue_snapshot(r, a).await?;
        state.changed(
            &id,
            result["revision"].as_u64().ok_or(ExhibitsError::Storage)?,
            false,
        );
        Ok(result)
    })
    .await
    .map_err(task_error)?
}
async fn snapshot_continue_ui(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::ContinueRequest,
) -> Result<JsonValue, BackendError> {
    // Refuse a bad title before any content is copied.
    if let Some(title) = &r.title {
        crate::domain::validate_title(title)?;
    }
    let a = person(c.state());
    continue_command(c, r, a).await
}
async fn snapshot_continue_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: crate::snapshots::ContinueRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    // A new title is a Person UI choice; the Port request has no title.
    if r.title.is_some() {
        return Err(ExhibitsError::InvalidRequest.into());
    }
    continue_command(c, r, actor_author(a)).await
}
async fn snapshot_archive_ui(
    c: Context<ExhibitsActive>,
    r: crate::snapshots::ArchiveRequest,
) -> Result<JsonValue, BackendError> {
    let state = c.state().clone();
    tokio::spawn(async move { state.shared.archive(r, person(&state), None).await })
        .await
        .map_err(task_error)?
}
async fn snapshot_archive_port(
    c: Context<ExhibitsActive>,
    a: PortActor,
    r: crate::snapshots::ArchiveRequest,
) -> Result<JsonValue, BackendError> {
    authorize(&c, &a)?;
    let principal = match &a {
        PortActor::Agent { principal, .. } => Some(principal.clone()),
        _ => None,
    };
    let state = c.state().clone();
    tokio::spawn(async move { state.shared.archive(r, actor_author(a), principal).await })
        .await
        .map_err(task_error)?
}
