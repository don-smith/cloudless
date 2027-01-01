//! The `runtime.guide` answer: what an Agent needs to know to author an Exhibit, as Markdown
//! and as data. Every number in it is the constant the Backend enforces.

use cloudless_package_contract::media_types::MEDIA_TYPES;
use serde_json::{Map, Value as JsonValue, json};

use crate::domain::{
    CHUNK_BYTES, ID_PATTERN, LIST_PAGE, MAX_CONCURRENT_PUTS, MAX_FILE_BYTES, MAX_FILES,
    MAX_ID_CHARS, MAX_MISSING_QUERY, MAX_PATH_BYTES, MAX_TITLE_CHARS, MAX_TOTAL_BYTES,
    MAX_WRITE_BYTES, READ_PAGE, TEXT_PAGE_BYTES,
};

/// The enforced limits, as `runtime.guide` publishes them.
#[must_use]
pub fn limits() -> JsonValue {
    json!({
        "chunkBytes": CHUNK_BYTES,
        "maxFileBytes": MAX_FILE_BYTES,
        "maxTotalBytes": MAX_TOTAL_BYTES,
        "maxFiles": MAX_FILES,
        "maxPathBytes": MAX_PATH_BYTES,
        "maxIdChars": MAX_ID_CHARS,
        "maxTitleChars": MAX_TITLE_CHARS,
        "maxConcurrentPuts": MAX_CONCURRENT_PUTS,
    })
}

/// The allowed extensions and the media type each is served with.
#[must_use]
pub fn media_types() -> JsonValue {
    JsonValue::Object(
        MEDIA_TYPES
            .iter()
            .map(|(extension, media_type)| ((*extension).to_owned(), json!(media_type)))
            .collect::<Map<_, _>>(),
    )
}

/// The Agent-facing Markdown.
#[must_use]
pub fn markdown() -> String {
    let extensions = MEDIA_TYPES
        .iter()
        .map(|(extension, _)| format!("`.{extension}`"))
        .collect::<Vec<_>>()
        .join(", ");
    let mib = |bytes: u64| bytes / (1024 * 1024);
    format!(
        "# Authoring an Exhibit

An Exhibit is a small static website: HTML pages with their CSS, JavaScript, images, fonts, \
media and data files. A Person opens it inside Cloudless in an isolated frame. You write it as \
a Draft and can replace the Draft as often as you like.

## Internal Links

Links resolve only in the current Workspace and grant no access. These examples use the bundled Team admission, including a local Team override. For a Personal installation, use its actual admission tier; neither source kind nor Port Contract Identity establishes tier. Use the full IDs returned by the existing Ports, not names or short references. Paste ordinary Markdown in Ticket bodies, Channel messages, Document comments, or Document bodies. No Port schema changes are needed. About and Configuration use `/_/about` and `/_/configuration` on the same Package authority.

Use `/snapshots/<snapshot-id>` with the full immutable 64-lowercase-hex `snapshotId` from `snapshot.list` or `snapshot.read`, never the Exhibit name, root default, or local revision number. Fragments are not supported. The link opens that exact Snapshot even after newer shares or independent roots appear. Copying from a Draft requires that exact revision's confirmed history `snapshotId`; a new local-only head cannot borrow an older publication. Following never publishes, continues, archives, or restores removed bytes. Pending metadata, unavailable peers, removed local bytes, and storage/integrity failures are not deletion. Exhibit content is not an Internal Link source.

Example for an illustrative full ID: [Snapshot](cloudless://team.cloudless.exhibits.team/snapshots/1111111111111111111111111111111111111111111111111111111111111111).

## Shared history

Drafts and local revisions remain private. `snapshot.list` reads shared Snapshot history in at most 64 summaries; `snapshot.read` reads one immutable Snapshot manifest in pages of at most 256 files. These queries never fetch, restore, retain or publish. Restart list pagination after a shared-state change; `nextBefore` binds the exact query and projected high-water. `snapshots.changed` is a payload-free invalidation, not a replayable history stream. Only `snapshot.publish` creates a Snapshot. Archived and locally removed manifests remain inspectable. Archive is shared; content removal and Show archived are local.

## Shared commands and authority

Sharing makes a Draft revision visible to every Workspace Member, who can read and copy it; it cannot be unshared, only archived. Share only when the Person asked you to. Publication captures private state durably while later Draft edits remain private. A pending publication blocks Draft and revision deletion. Append success means local commitment, never guaranteed peer receipt.

- `snapshot.publish` takes `exhibitId`, the exact `incarnation` and `revision` from `draft.history`, and a fresh 32-hex `operationId`. The Snapshot is signed and attributed as this Installation's Person, also when an Agent calls. An exact retry returns the same operation's status. One publication per Exhibit can be unresolved (`exhibits.publication_pending`); `exhibits.identity_conflict` means a conflicting root, so ask the Person to continue under a new name. Poll `snapshot.publication.status` with the same `operationId` until `complete`; `errorCode` is a background failure that is retried. After a lost reply or restart, `snapshot.publication.pending` finds it by `exhibitId`. `snapshot.publication.cancel` works only while `captured` or `ready`.

- `snapshot.archive` takes `snapshotId`, `archived` and a fresh 32-hex `operationId` as the Host-derived Person or bound Agent. Each deliberate action uses a new ID, including archive after unarchive. Exact retries preserve the same identity and bytes. `captured`, `ready`, `admitted` and `committed` are pending states, not completion; query history after invalidation. `admitted` can have an unresolved append outcome. Never replace its operation ID automatically.
- `snapshot.continue` takes `snapshotId`, target `exhibitId`, `expectedRevision` and `operationId`. Use expectedRevision 0 without incarnation to create; replacing a Draft requires its exact incarnation and head and preserves all revisions. It copies complete verified plaintext before local commit and never publishes. Archived retained sources are allowed. A different target ID starts a new root on later sharing while retaining local provenance. A continuation from a conflicting root must be renamed before sharing.
- `snapshot.remove` and `snapshot.restore` take `snapshotId` and `operationId` and affect this Installation only. Remove closes that Snapshot's views and releases only its owner, preserving local Draft plaintext and other owners. Removed open/continuation fails with `exhibits.locally_removed`: explicitly Restore first. Restore persists/reconciles retention before requesting foreground preference; an acknowledgment is not available content. A delayed exact retry never reverses a later remove/restore policy.
- `draft.revision.delete` takes `exhibitId`, `incarnation`, an earlier `revision`, `expectedRevision` (the current head) and a fresh `operationId`. It removes one revision on this Installation only; the head cannot be deleted this way (`exhibits.invalid_request`). `deleted` is false when it was already gone.
- `snapshot.status` is passive. `ready` requires every descriptor present. States distinguish waiting for key, queued/fetching, unavailable/no_peer and failed/storage/integrity/capacity. Unavailable is the current search, not permanent loss; a later holder can satisfy durable demand. `exhibits.content_pending` means continuation has not committed: inspect status and retry the identical command after availability changes.
- All new mutations require one operation ID per deliberate action; changed payload or actor reuse fails with `exhibits.operation_conflict`. Successful continuation receipts outlive deletion without recreating a Draft. Requery after `snapshots.changed` and reconnect. Queries, live refresh and archive never request foreground fetch. Background projection fetches only totals at most 8 MiB. Explicit open/Restore/continuation prefer an already retained owner.

Protected transfer is not rendered-content network denial. The content policy does not control navigation or WebRTC, which can disclose content or viewer input. There is no secure-erasure, future availability or replication guarantee.

## Person workflow and private history

Exhibits lists each Exhibit once; expanding it shows its local revisions and the Snapshots shared to it, newest first by edit time, with a cloud icon on shared revisions. In the UI the Person selects the Draft or an exact earlier revision, then uses **Share this revision** (the upload icon). Draft creation through Ports never shares. Selecting the latest revision resumes live head viewing; earlier selections stay pinned, and **Delete this revision** removes one earlier revision from this device. Pending sharing is recoverable after restart and only pre-admission work can be cancelled (**Cancel sharing**). The UI reports local commitment, not peer receipt. The UI shows Member names (a short fingerprint for an unnamed Member), never full signing keys; independent first shares of one Exhibit ID appear as named versions with a warning. Show/hide archived (the eye icon) is viewer-local. **Create Draft from share** permits archived retained sources without unarchiving and continues into the same Exhibit, adding a revision that keeps existing history; a conflicting version is continued under a new name. Removed sources require **Download to this device** first. **Check availability** is passive; opening and Download request scheduling, not guaranteed bytes.

Every successful local revision stays until the Person deletes it or the whole Draft, so revision numbers can have gaps; migration only knows its current revision. If `draft.revision.read` or `draft.restore` returns `exhibits.not_found` for a revision, re-read `draft.history`. Unbounded history/retention may exhaust storage. Deletion confirms all local history, preserves other Drafts and Snapshots, and retains the 24-hour unreferenced-file grace. No secure-erasure or backup-erasure claim is made. An uncertain action must retain its exact operation identity and payload, not become a fresh deliberate action.

## Rules for content

- Bundle every file the Exhibit uses. Do not load anything from a CDN or another site: \
network access is not part of the Exhibit runtime and may be blocked at any time.
- Link pages and assets with relative URLs (`assets/style.css`, `../index.html`). Absolute \
paths starting with `/` and links to other Exhibits do not work.
- One listed file is the entry page, normally `index.html`. Navigation between your own pages, \
CSS `@import`, ES modules (static and dynamic `import`), `fetch` of your own files and \
WebAssembly all work.
- Not supported: Web Workers, nested frames, forms that submit, browser storage, popups and \
any access to the Cloudless window around the Exhibit.
- Allowed extensions: {extensions}. Extensions match **lowercase only**: `photo.png` is \
accepted and `photo.PNG` is refused with `exhibits.type_refused`.
- Paths are relative, `/`-separated, at most {MAX_PATH_BYTES} bytes, with no `.` or `..` \
segment and no `\\`, `%`, `?`, `#` or `\"`.
- Limits: at most {MAX_FILES} files, {max_file} MiB per file and {max_total} MiB in total.
- Keep library files (frameworks, fonts) byte-for-byte identical between revisions and \
Exhibits: content is stored by SHA-256, so an unchanged file is never uploaded twice.

## Storing files

Write text files with `file.write`. Send binary files with `file.put`.

- **Text files** (HTML, CSS, JavaScript, SVG, JSON, Markdown, plain text): call `file.write` \
with the whole file as `text`. It returns the file's `sha256` and `size`; use that `sha256` \
in `draft.update`. If you are a model, always use `file.write` for text: never compute a \
SHA-256 or base64 yourself. `text` is at most {MAX_WRITE_BYTES} bytes of UTF-8 \
(`exhibits.too_large` otherwise), so split larger code or data into several files. Control \
characters other than tab, line feed, form feed and carriage return are refused with \
`exhibits.not_text`. Writing \
the same text again is safe and returns the same `sha256`.
- **Binary files** (images, fonts, media, WebAssembly), or any file a program uploads:
   1. Compute its SHA-256 (lowercase hex) and size.
   2. Call `files.missing` with up to {MAX_MISSING_QUERY} hashes. Upload only what it reports.
   3. Upload it with `file.put` in chunks of exactly {CHUNK_BYTES} raw bytes (standard \
padded base64 in `data`); only the last chunk may be shorter. `chunkCount` is \
`ceil(size / {CHUNK_BYTES})`, and 1 for an empty file. Chunks may arrive in any order and may \
be repeated. The file is verified when its last missing chunk arrives, and `complete` becomes \
true. Keep at most {MAX_CONCURRENT_PUTS} `file.put` calls in flight.

Then call `draft.update` with the Exhibit ID, a title, the entry path and every file as \
`{{path, sha256}}`. The media type comes from the path's extension. It creates the Draft or \
replaces it completely, and returns the new `revision`. Pass the revision you last saw as \
`expectedRevision` to avoid overwriting someone else's update (`exhibits.revision_conflict` \
carries the current revision). If `draft.update` fails with `exhibits.missing_files`, store \
the files it names (at most 32 are listed; `missingCount` says how many) and call it again.

Over a Port, every refusal arrives as `provider_error`: the `exhibits.*` code is in \
`details.provider.code`, and its details (such as `missing` and `missingCount`) are in \
`details.provider.details`.

Exhibit IDs match `{ID_PATTERN}`, at most {MAX_ID_CHARS} characters. Titles are at most \
{MAX_TITLE_CHARS} characters.

## When an outcome is uncertain

A command may fail with `outcome_unknown`: it may or may not have taken effect. Never assume \
either. After an uncertain `file.put`, call `files.missing` and send only the chunks it \
reports. If a re-sent chunk fails with `exhibits.content_mismatch`, the chunks received did \
not form the file and were discarded: upload the whole file again. After an uncertain \
`file.write`, call it again with the same text. After an uncertain \
`draft.update`, call `exhibit.read` and compare the revision and files before trying again.

## Reading back and revising

- `exhibit.list` returns Exhibits newest first, {LIST_PAGE} per page; pass `nextBefore` back \
as `before` for the next page.
- `exhibit.read` returns the Draft's entry, title, revision and files, {READ_PAGE} files per \
page; pass `nextOffset` back as `offset`.
- **Text files:** `file.text` returns a stored file as plain text, {TEXT_PAGE_BYTES} bytes per \
page by default (`maxBytes` up to {MAX_WRITE_BYTES}). While `nextOffset` is present, pass it \
back as `offset` for the rest. If you are a model, always read text this way.
- **Binary files:** `file.read` returns one {CHUNK_BYTES}-byte chunk as base64, for a program \
that decodes it. `file.text` refuses binary files with `exhibits.not_text`.
- `draft.history` returns at most 64 local revision summaries. Pass `nextBefore` as `before` \
for the same incarnation and high-water prefix. `earliestRevision` is the earliest \
retained revision. Earlier numbers can be missing because a Person deleted them or because \
migration cannot recover history discarded by an older version; numbers can also have gaps.
- `draft.revision.read` names `exhibitId`, `incarnation` and an exact `revision`. Read its \
files at most 256 per page using `nextOffset`. It does not follow the head or publish.
- `draft.restore` copies `sourceRevision` into a new head, preserving all history. Supply \
`incarnation`, `expectedRevision` and a fresh 32-hex `operationId`. Exact retries with the \
same actor and payload return the original result, even after deletion, without recreating \
content. Changed-payload reuse fails with `exhibits.operation_conflict`; a deleted/recreated \
Draft rejects old incarnations. Restore stays private and never publishes.
- `draft.delete` removes the Draft and all its local revisions, closing affected views first. \
Other Drafts and published content are preserved. Unreferenced plaintext keeps its 24-hour \
grace, then collection runs at activation and hourly, retrying failed cleanup. There is no \
automatic history pruning, secure-erasure or backup-erasure promise. Storage grows until \
you delete Drafts; storage failures refuse new revisions without losing committed history.

To revise an Exhibit you did not just write:

1. Call `exhibit.read` for its revision and files.
2. Read only the files you will change with `file.text`.
3. Write each changed file again with `file.write`. Unchanged files keep their `sha256`.
4. Call `draft.update` with **every** file, changed or not, and the revision from step 1 as \
`expectedRevision`. A file you leave out is removed from the Exhibit.
",
        max_file = mib(MAX_FILE_BYTES),
        max_total = mib(MAX_TOTAL_BYTES),
    )
}

/// The complete `runtime.guide` answer.
#[must_use]
pub fn guide() -> JsonValue {
    json!({
        "markdown": markdown(),
        "limits": limits(),
        "mediaTypes": media_types(),
        "idPattern": ID_PATTERN,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use cloudless_package_contract::media_types::{
        MAX_CONTENT_FILE_BYTES, MAX_CONTENT_FILES, MAX_CONTENT_PATH_BYTES, MAX_CONTENT_TOTAL_BYTES,
        media_type_for_extension,
    };

    #[test]
    fn limits_are_the_enforced_constants() {
        let guide = guide();
        let limits = &guide["limits"];
        assert_eq!(limits["chunkBytes"], 131_072);
        assert_eq!(limits["chunkBytes"], CHUNK_BYTES);
        assert_eq!(limits["maxFileBytes"], MAX_CONTENT_FILE_BYTES);
        assert_eq!(limits["maxTotalBytes"], MAX_CONTENT_TOTAL_BYTES);
        assert_eq!(limits["maxFiles"], MAX_CONTENT_FILES);
        assert_eq!(limits["maxPathBytes"], MAX_CONTENT_PATH_BYTES);
        assert_eq!(limits["maxIdChars"], MAX_ID_CHARS);
        assert_eq!(limits["maxTitleChars"], MAX_TITLE_CHARS);
        assert_eq!(limits["maxConcurrentPuts"], MAX_CONCURRENT_PUTS);
        assert_eq!(guide["idPattern"], ID_PATTERN);
    }

    #[test]
    fn media_types_are_the_shared_allowlist() {
        let guide = guide();
        let published = guide["mediaTypes"].as_object().unwrap();
        assert_eq!(published.len(), MEDIA_TYPES.len());
        for (extension, media_type) in MEDIA_TYPES {
            assert_eq!(published[*extension], *media_type);
            assert_eq!(media_type_for_extension(extension), Some(*media_type));
        }
    }

    #[test]
    fn markdown_states_the_runtime_rules() {
        let markdown = markdown();
        for needle in [
            "Bundle every file",
            "CDN",
            "relative URLs",
            "entry page",
            "lowercase only",
            "`photo.PNG` is refused",
            "1000 files",
            "16 MiB per file",
            "64 MiB in total",
            "131072 raw bytes",
            "always use `file.write` for text",
            "never compute a SHA-256 or base64 yourself",
            "at most 98304 bytes of UTF-8",
            "Binary files",
            "`file.text` returns a stored file as plain text",
            "8192 bytes per page",
            "always read text this way",
            "`exhibits.not_text`",
            "with **every** file",
            "at most 4 `file.put` calls",
            "files.missing",
            "outcome_unknown",
            "arrives as `provider_error`",
            "`details.provider.code`",
            "`details.provider.details`",
            "Web Workers, nested frames",
            "`.html`",
            "`.wasm`",
            "`.mp4`",
        ] {
            assert!(markdown.contains(needle), "the guide must say {needle:?}");
        }
    }
}

#[cfg(test)]
mod internal_link_tests {
    use super::*;

    #[test]
    fn guide_documents_full_id_links_and_actual_admission() {
        let markdown = markdown();
        assert!(markdown.contains("cloudless://team.cloudless.exhibits.team/"));
        assert!(markdown.contains("actual admission tier"));
        assert!(markdown.contains("current Workspace"));
        assert!(markdown.contains("/_/about"));
        assert!(markdown.contains("/_/configuration"));
        assert!(markdown.len() < 32768);
    }

    #[test]
    fn guide_explains_publishing_and_revision_deletion_within_the_port_bound() {
        let markdown = markdown();
        for needle in [
            "`snapshot.publish`",
            "visible to every Workspace Member",
            "Share only when the Person asked you to",
            "attributed as this Installation's Person",
            "`snapshot.publication.status`",
            "`snapshot.publication.pending`",
            "`snapshot.publication.cancel`",
            "`draft.revision.delete`",
        ] {
            assert!(markdown.contains(needle), "the guide must say {needle:?}");
        }
        assert!(!markdown.contains("no publish Port"));
        // ports.json bounds runtime.guide markdown to 16384 characters.
        assert!(
            markdown.chars().count() <= 16384,
            "{}",
            markdown.chars().count()
        );
    }
}
