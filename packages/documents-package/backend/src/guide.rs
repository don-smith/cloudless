//! Runtime advice for the public Documents Ports (1.5). Numeric limits come from their
//! enforcement.

use serde_json::{Value as JsonValue, json};

use super::ports::{
    MAX_COMMENT_CHANGES, MAX_COMMENT_PAGE, MAX_PAGE, MAX_THREAD_COMMENTS, MAX_VERSION_IDS,
    PORT_PAYLOAD_BYTES,
};
use crate::body::MAX_TEXT_BYTES;
use crate::domain::{
    MAX_FOLDER_BYTES, MAX_FOLDER_SEGMENTS, MAX_MARKDOWN, MAX_NAME, MAX_QUOTE, MAX_TITLE, MAX_UPDATE,
};
use crate::markdown::MAX_TABLE_CELLS;

pub(super) fn response() -> JsonValue {
    let markdown = format!(
        r#"# Documents Port guide

## Internal Links

Links resolve only in the current Workspace and grant no access. These examples use the bundled Team admission, including a local Team override. For a Personal installation, use its actual admission tier; neither source kind nor Port Contract Identity establishes tier. Use the full IDs returned by the existing Ports, not names or short references. Paste ordinary Markdown in Ticket bodies, Channel messages, Document comments, or Document bodies. No Port schema changes are needed. About and Configuration use `/_/about` and `/_/configuration` on the same Package authority.

Use `/documents/<document-id>` with the full 64-lowercase-hex `id` from `document.list` or `documentId` from `document.create`. A heading adds `#<slug>`; copy it from the editor when possible. Slugs use NFKC and lowercase heading text, letters/numbers/combining marks/hyphens/underscores, whitespace collapsed to hyphens, and at most 128 Unicode scalars before unique numbered suffixes. Empty bases become `section`. Duplicate headings and heading edits can change slugs. A missing slug opens the Document at the top. Renaming or moving the Document preserves its ID. Filesystem sync preserves the href, not whole-document bytes.

Examples for an illustrative full ID: [Document](cloudless://team.cloudless.documents.team/documents/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) and [Release notes](cloudless://team.cloudless.documents.team/documents/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#release-notes).

## Discover and read

document.list with {{}} returns Collections and Documents in Order Key order, at most {MAX_PAGE} entries per page. A page can be shorter to fit the {payload_kib} KiB Port value bound. While next is present, pass it as after to read the following page; a missing next means the listing is complete. With collectionId, the page holds only that Collection's Documents. Each Collection has id, name and archived. Each Document has id, collectionId, title, folder (empty at Collection root), archived and body: available, pending or unavailable. Only an available body has a version. IDs are 64 lowercase hexadecimal characters. Titles need not be unique, so use an ID returned by document.list, not a guessed title.

document.markdown takes documentId and returns the body as Canonical Markdown with the version it was exported at. documents.pending means this Installation holds records for the Document that it cannot open yet; read again later. documents.unavailable means a conflict or a failed import stopped the body, or its version needs more than {MAX_VERSION_IDS} IDs to carry; it does not mean the Document is empty. documents.too_large means the response would exceed the {payload_kib} KiB Port value bound.

documents.changed is a live-only invalidation that may coalesce, with no initial event or replay. It names at most {MAX_PAGE} changed Documents in documentIds; without documentIds, list again. Read again on receipt and after reconnecting.

## Create

document.create takes collectionId, title and optionally folder, and creates an empty Document. The title is 1 to {MAX_TITLE} characters, with no control characters and no leading or trailing whitespace. The Collection must exist and must not be archived. The response is documentId and version, always the genesis version.

folder is a relative slash-separated path, normalized to NFC, at most {MAX_FOLDER_SEGMENTS} segments and {MAX_FOLDER_BYTES} UTF-8 bytes. Empty means Collection root. Empty internal segments, dot or dot-dot segments, absolute paths, backslashes and control characters are refused with documents.invalid_folder before creating anything. Omitted or empty folder appends only create; a non-root folder appends create then place as the same authorized Person or Agent. A failed second append can leave an empty root Document and is outcome-uncertain, even if Core refuses that append with documents.principal_not_bound. Never retry the whole create automatically: list and reconcile first. Folders are metadata, not independent entities; moving between Collections preserves the folder.

To give the new Document content, call document.revise with that documentId, baseVersion set to the returned version, and the complete Markdown you want. Create then revise is two commands. If the revise is refused, the empty Document remains: revise it again, against a fresh read, rather than create another. A revise straight after a create can report documents.pending until the body is open; read it with document.markdown and revise again.

## Organize Documents and Collections

Each of these commands writes one record as the Host-derived actor and keeps every ID: links, bodies and Comments follow the Document. None takes a version; concurrent changes converge on every Installation. List again to see the result.

document.rename takes documentId and title, with the same title rules as create. document.move takes documentId and collectionId and moves the Document to that Collection, keeping its folder; the destination must exist and must not be archived (documents.collection_archived). document.place takes documentId and folder, with the same folder rules as create, and places the Document in that folder of its Collection; an empty folder is the Collection root. To move a Document to another Collection and folder, call document.move, then document.place. document.archive and document.restore take documentId: an archived Document stays listed with archived true, keeps its body and can be restored.

collection.create takes name, 1 to {MAX_NAME} characters with no control characters and no leading or trailing whitespace, and returns collectionId. If the same author already created a Collection with that name, it returns that existing Collection, even if it was since renamed or archived, so list before you create one. collection.rename takes collectionId and name. collection.archive and collection.restore take collectionId. An archived Collection keeps its Documents, but document.create and document.move refuse it until it is restored.

## Folders and mapped files

Folder paths are shared Document metadata; mapped disk roots and recursion consent belong to each Installation. New mappings include eligible nested lowercase .md files. Existing mappings stay flat until the local Member previews and confirms Enable subfolders. Before consent, existing root files keep their body association and new foldered Documents wait rather than flattening into root files. Ports do not configure mappings.

Hidden paths are valid folder metadata but are not synced to disk. A mapping refuses hidden, unsafe or unrepresentable paths without changing the Document's folder. An unambiguous file move preserves identity only when its bytes are unchanged; an edit combined with a move, or an on-disk move across mappings, does not guarantee identity. Use document.move, or the in-app Move to Collection control, for an identity-preserving Collection move.

Deleting a subtree archives its Documents only when the mapping can safely scan it and eligible readable files remain elsewhere. Deleting the only populated subtree instead marks the mapping unavailable and archives nothing. Restore recreates files and missing parents. Repeated archive after restore by the same author remains an accepted limitation; do not depend on it.

Forward migrations preserve bodies and file associations but prevent older builds from opening the upgraded local database. Older peers on their own databases still exchange ordinary body edits; they ignore placement until upgrade re-evaluates their retained records. No redelivery is required.

## Revise against a version

document.revise takes documentId, baseVersion and markdown. markdown is the whole Document as you want it, revised from the Markdown that document.markdown exported at baseVersion. Read first, change that text, and pass the version you read as baseVersion. Version tokens are opaque: never construct or change one.

Tables are structured. document.markdown returns each table in canonical form: a header row such as `| a | b |`, a delimiter row of `---`, `:--`, `:-:` or `--:` for each column (no alignment, left, center or right), then the body rows. A pipe inside a cell is written `\|`, and every row is padded with empty cells to the widest row. Edit a table by changing its rows, cells or delimiter row in your revision. The Provider merges a table cell by cell, so edits that others made to other cells survive. A cell holds one line of text with bold, italic, strikethrough, code and links; there are no merged cells. A table is kept verbatim when it has inline HTML in a cell, a cell beyond the header width, or more than {max_table_cells} cells: document.markdown returns its source unchanged, and you edit it as Markdown.

Task list items are carried: write `- [ ] ` for an open item and `- [x] ` for a done item, in bullet or ordered lists. `[X]` is written as `[x]`, and spaces after the marker are dropped. YAML front matter at the start of the body is returned between `---` lines; edit the YAML between them. Spaces after a delimiter are dropped, blank lines at the start and end of the YAML are dropped, and a YAML line that would close the front matter early gets a leading space. HTML blocks are kept verbatim.

Reference definitions do not survive a revision: a link that uses one becomes an inline link, a table kept verbatim keeps its lines and gets a paragraph after it that holds the targets, and a definition that no link uses is dropped. Write inline links such as [text](https://example.com), not reference definitions: a reference can lose its target.

The Provider merges your revision from its base into the current body. Unchanged blocks are untouched, changed blocks are edited in place, and edits other Members or Agents made since the base survive. The result can therefore differ from your Markdown, so read again before the next revise. changed false means the revision changed nothing and no record was written. normalised true means your Markdown was not Canonical Markdown and was normalised before the merge. The returned version is the one your own revision left the Document at; it may include concurrent edits.

One revise is one record of at most {update_kib} KiB of changes. A larger change is refused with documents.revision_too_large: split it into several revises, each against the version the previous one returned. A body may hold at most {text_kib} KiB of text; a revision that grows it further is refused with documents.document_too_large. documents.schema_violation means the Markdown cannot be held in a Document body. documents.base_unavailable means the base is unknown here or is not a token from this Provider: read again and revise against the new version. documents.unknown_document names a Document that does not exist here.

## Host-derived authorship

Every command, document.create, document.revise, the 1.5 organizing commands, comment.add, comment.resolve and comment.reopen, acts as the Host-derived actor: this Installation Person, or the Workspace Agent the calling Package Instance is bound to. Never supply an actor, author, signer or Principal in a request. An Agent's record names the Agent's signing key as its author, and Core signs it with that key or refuses. A Person from another Installation is refused with documents.actor_unauthorized. Queries and events accept any Host-derived actor.

## Comments

A Comment is Markdown on a Document, with an optional quoted excerpt and an optional parent Comment on the same Document; a reply to a reply makes a nested thread. A mention such as @Name is plain text in the Markdown: read it from there.

comments.changed is a payload-free wake whenever a Comment anywhere in the Workspace is added, resolved or reopened. It may coalesce and has no initial event or replay, so read comment.changes on receipt and after reconnecting.

comment.changes returns at most {MAX_COMMENT_CHANGES} changes in revision order. Call it first with {{}} for a baseline: the current epoch and head with no events. Save epoch and continuation, then pass them as epoch and after; pass both or neither. Each event has revision, id, kind (add, resolve or reopen) and status. A ready event carries the Comment: id, documentId, parentId, author, markdown, quote, resolved and createdAt. A pending event's text is not open yet: keep the cursor before it and read again from there. A batch can stop before highWater to fit the {payload_kib} KiB Port value bound; continue from continuation until it reaches highWater. Save only a cursor whose Comments you have handled, and skip revisions and Comment IDs you have already handled. resyncRequired true means the epoch changed or after is past the head: do not act on Comments from before it; save the returned epoch and continuation as the new baseline.

comment.thread takes commentId and returns the Document's documentId and title, and the whole thread holding that Comment: the root first, then every nested reply in creation order, at most {MAX_THREAD_COMMENTS} Comments. A thread too large for the Port value bound drops its oldest replies after the root and sets truncated. Read the Document itself with document.markdown when you need it.

comment.list takes documentId and returns that Document's Comments newest first, threads included, at most {MAX_COMMENT_PAGE} per page and fewer to fit the {payload_kib} KiB Port value bound. While nextCursor is present, pass it as cursor for the following page; documents.invalid_cursor means the cursor is not from this listing. A Comment whose text is not open yet is left out.

comment.add takes documentId, markdown (1 byte to {markdown_kib} KiB), and optionally quote (at most {quote_kib} KiB) and parentId, and adds the Comment as the Host-derived actor. To answer a Comment, reply with its ID as parentId. documents.unknown_comment means the parent is unknown or on another Document. The response is commentId. Every accepted add makes a new Comment. Never automatically retry an uncertain comment.add: read the thread and look for your Comment first.

comment.resolve and comment.reopen take commentId and resolve or reopen that Comment as the Host-derived actor. Read the thread to see its resolved state.

## Errors and repeatability

The Host validates closed schemas and its own authority before dispatch. A Provider refusal arrives as provider_error with details.provider.code, details.provider.retryable and bounded details.provider.details. Inspect outcomeUncertain as well as the code.

document.create refuses an unknown Collection with documents.unknown_collection, an archived Collection with documents.collection_archived, and an invalid title with documents.invalid_title. documents.invalid_folder refuses an invalid folder before append. documents.principal_not_bound on the first append means Core does not sign for this Agent now and nothing was written. These pre-create refusals are certain; any failure after create, including principal_not_bound on place, is uncertain. documents.capability_unavailable carries causeCode in Provider details. documents.storage_failed, documents.deferred and documents.rejected can follow a committed record, so treat them as uncertain when outcomeUncertain is set.

The 1.5 commands refuse an unknown target with documents.unknown_document, documents.unknown_collection or documents.unknown_comment, an invalid title, name or folder with documents.invalid_title, documents.invalid_name or documents.invalid_folder, before anything is appended. Any failure after the append is requested, other than principal_not_bound, is uncertain.

runtime.guide, document.list, document.markdown, comment.changes, comment.thread and comment.list are read-only and repeatable, but their results can change. Treat document.revise as not repeatable: after an uncertain revise, read the Document and decide from what it holds. document.create is not repeatable: every accepted create makes a new Document, so a retry duplicates it. A repeated place writes another record with the same effect. A rename, move, archive, restore, resolve or reopen that the same author already made has no effect when repeated, even after someone changed it back, so read the result. A repeated collection.create by the same author returns the same Collection. Never automatically retry an uncertain command, including outcome_unknown after a timeout, Provider exit or an invalid response. List and reconcile first: look for the Document by Collection, folder and title before you create it again, and read it before you revise it again.
"#,
        payload_kib = PORT_PAYLOAD_BYTES / 1024,
        update_kib = MAX_UPDATE / 1024,
        text_kib = MAX_TEXT_BYTES / 1024,
        markdown_kib = MAX_MARKDOWN / 1024,
        quote_kib = MAX_QUOTE / 1024,
        max_table_cells = MAX_TABLE_CELLS,
    );
    json!({ "markdown": markdown })
}

#[cfg(test)]
mod internal_link_tests {
    use super::*;

    #[test]
    fn guide_documents_full_id_links_and_actual_admission() {
        let markdown = response()["markdown"].as_str().unwrap().to_owned();
        assert!(markdown.contains("cloudless://team.cloudless.documents.team/"));
        assert!(markdown.contains("actual admission tier"));
        assert!(markdown.contains("current Workspace"));
        assert!(markdown.contains("/_/about"));
        assert!(markdown.contains("/_/configuration"));
        assert!(markdown.len() < 32768);
    }

    #[test]
    fn guide_describes_structured_tables_task_lists_and_front_matter() {
        let markdown = response()["markdown"].as_str().unwrap().to_owned();
        assert!(!markdown.contains("Tables, YAML front matter and HTML blocks are kept verbatim"));
        assert!(markdown.contains("Tables are structured."));
        assert!(markdown.contains("`| a | b |`"));
        assert!(markdown.contains("`:--`, `:-:` or `--:`"));
        assert!(markdown.contains(&format!("more than {MAX_TABLE_CELLS} cells")));
        assert!(markdown.contains("cell by cell"));
        assert!(markdown.contains("`- [ ] `"));
        assert!(markdown.contains("`- [x] `"));
        assert!(markdown.contains("YAML front matter at the start of the body"));
        assert!(markdown.contains("HTML blocks are kept verbatim."));
        assert!(markdown.contains("a table kept verbatim keeps its lines"));
    }
}
