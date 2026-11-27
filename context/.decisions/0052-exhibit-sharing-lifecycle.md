# 0052 — Exhibit publication, local history, and Snapshot lifecycle

**Status:** accepted (2026-11-27)
**Refines:** ADR 0028 (uncertain append recovery), ADR 0030 (operation-specific Agent authority), ADR 0034 (Exhibit Content Views), and ADR 0051 (Package-owned blob retention policy).

## Context

Exhibits combines private ongoing work with explicitly shared results. Draft updates use shipped Ports with closed request/result shapes. The current store retains only the latest manifest, even though it increments a revision counter. A Person needs every successful revision available until Draft deletion and must be able to share one selected state without publishing intermediate revisions.

Shared history has three separate concerns: immutable content, Workspace-wide archive, and Installation-local byte retention. Combining them would make hiding content delete it, or make local removal affect other Members.

Core record identity is derived from signed canonical bytes. Repeating the same author/target archive payload returns the same record, so deliberate repeat actions need operation identities. Current Principal lookup excludes former members and cannot alone validate the authors of historical Snapshots.

## Decision

### Draft history stays local

Each successful Draft update commits a complete immutable revision manifest and advances the current head in one local transaction. Revisions retain author, timestamp, operation kind, files, and source lineage. SHA-256-addressed plaintext files are shared across revisions and Drafts. No revision history is replicated.

Migration retains each existing Draft's current revision with its existing number. The UI identifies the earliest available revision and does not promise recovery of already discarded history.

Restore copies an old revision into a new current revision. It does not rewind the counter or erase intervening revisions. New restore and continuation operations require guarded target-head state and use an internal Draft incarnation to distinguish deletion/recreation. History pagination is tied to an exact incarnation and revision high-water mark.

Keep one current Draft per Exhibit ID. Continuing a Snapshot creates a local Draft, or explicitly replaces the current head as a new revision with an expected-head guard. It never silently destroys the existing Draft's history. A different Exhibit ID starts a new shared lineage when subsequently published.

### Deletion removes the entire Draft, not published history

Deleting a Draft atomically removes its head and all local revision manifests. Existing Person and bound-Agent deletion permissions remain. The Person UI explains that the whole local history will be removed.

Close affected Content Views and prevent new opens before reporting deletion complete. Host reads re-check token validity before returning after a close. Previously delivered renderer bytes cannot be retracted. A pending publication must resolve before deletion can complete.

Files with no remaining local revision or operation references retain the existing 24-hour grace, then become eligible for collection at activation or the hourly collection pass. Failed cleanup is retried and never reported as reclaimed space. Another Draft and published Snapshots remain intact. Secure erasure and backup erasure are not promised.

### Only a Person publishes a Snapshot

Snapshot creation is a dedicated Exhibits UI operation, not a Port. An external consumer with a Person actor does not thereby gain publication authority. The Backend derives the local Person signer from trusted context.

Capture an exact immutable revision, base/root, author, and random operation identity in durable local publication intent. Import every selected file to Core under an operation retention owner before appending the manifest. Persist exact canonical record bytes before append. Later Draft updates cannot change the operation.

Retry an uncertain publication with the same canonical bytes, nonce, and author. Use qualified replay and the generation fence from ADR 0028 before concluding that an append was absent. An incomplete replay leaves the operation unresolved. A deliberate later share has a new identity, even if its content is unchanged.

A successful append means locally committed, not delivered to every Member. Establish the Snapshot retention owner before releasing the operation owner. Keep immutable revision lineage distinct from the Draft's last acknowledged publication cursor.

### Historical attribution is not current permission

Add a bounded `resolve_author` query to `teamarness.principals` 1.1. It resolves up to 256 signing keys from accepted canonical Person/Agent anchors, including revoked Principals. Each result is resolved with Principal ID and kind, unknown, or ambiguous. Existing current-roster and lookup operations are unchanged.

The query supports both Person and Agent authors. It confers no current membership or signing permission. Core's existing record-admission and current append-authority rules remain authoritative. Missing anchors defer domain validation; ambiguous key claims fail closed.

Exhibits accepts a Snapshot record only from a resolved Person author. Archive records may come from either a Person or an Agent. Leaving the Workspace does not erase otherwise valid historical records. Never substitute today's roster or an author-declared timestamp for historical attribution.

### Immutable Snapshot identity and ancestry

The Snapshot's identity is its Record ID. First Snapshots omit root/base and become their own root. Later Snapshots name an earlier base and that base's root with the same Exhibit ID. Validate signer/author equality, canonical path order, file bounds, entry presence, ancestry, and the base's preceding Order Key. Missing dependencies wait; invalid domain records are quarantined without discarding unrelated history.

Use a compact versioned binary manifest with raw fixed-width hashes. At the existing 1,000-file and 128-byte-path bounds, reserve at most 1,024 bytes for non-file fields and 202 bytes per file. The 203,024-byte upper bound fits Core's 262,144-byte canonical limit. The real encoder and enclosing process frames must prove those limits in tests.

All siblings within a root remain accessible. Greatest Order Key defines historical newest. Greatest Order Key among unarchived Snapshots defines the default visible result. Timestamps do not choose a winner.

Independent first shares with the same Exhibit ID retain separate roots and visible identity-conflict labels. Archive does not resolve that conflict. A Draft continued from a conflicted root must use a new Exhibit ID to publish; that publication starts a new root. Keep its source provenance locally rather than emitting an invalid renamed child whose ID differs from its base.

Persist received shared records as sealed envelopes and rebuild plaintext shared manifests through the record capability. Local continuation deliberately creates a plaintext Draft. Do not introduce a second plaintext shared-content journal.

### Archive is a shared identified operation

Any authorized current Member, including a bound Agent, may archive or unarchive an individual Snapshot. Ports use the Host-derived actor and Core's existing signing authority. UI actions use the local Person. No actor claim in a payload confers authority.

An archive record carries target Snapshot ID, desired archive boolean, author, and a random operation ID. Each deliberate action has a new identity. Retries preserve the same identity and canonical bytes. Greatest accepted Order Key for the target decides its archive state. Duplicate, reversed, and target-late delivery converge.

Archive neither mutates content nor changes sibling state or retention. It is not shared deletion. Archived Snapshots remain inspectable and may be continued without unarchiving. A subsequent new Snapshot starts unarchived.

Show archived is an Installation/Workspace-local viewer preference, hidden by default. All-archived roots are omitted from the default list with an explicit Show archived affordance. Directly opened archived content remains visible with a label.

### Local retention is independent

A retained Snapshot owns its Core blob descriptors. Projection fetches content eagerly only for Snapshots totaling at most 8 MiB. Larger content is fetched when opened or explicitly restored. The Package starts eagerly so projection and small-content fetch do not depend on a visible UI.

Local Remove preserves the manifest, shared history, and archive state. It closes that Snapshot's views, releases its owner, and stops that owner's demand. Other Snapshot owners and active reads keep their bytes. A removed Snapshot shows Restore rather than silently refetching on open.

Local Draft revisions hold verified plaintext copies, not references that depend solely on evictable Core ciphertext. Removing Core content therefore cannot damage a Draft. Deleting local plaintext cannot delete a published Snapshot's retained ciphertext.

Restore reacquires retention and durable fetch demand. If no current peer provides the bytes, report unavailable honestly and retry after peer arrival. Neither immutable metadata nor successful publication guarantees that a holder will remain online.

### Preserve existing Ports

Add history, exact-revision reads, restore, Snapshot list/read, continuation, archive, local remove/restore, and shared-state invalidation in Exhibits Ports 1.3. Preserve every shipped 1.2 request, response, event, and referenced definition unchanged. Keep `file.write` and `file.text`.

New mutating operations use operation IDs and guarded target state where required. Persons and bound Agents may browse/restore revisions, continue Snapshots, and manage archive/local retention. Queries do not trigger fetch. There is no Snapshot-create Port. UI and wire responses remain paged and bounded; callers re-query after invalidation or reconnect.

## Rejected alternatives

- **Automatically publish revisions or allow Agent publication:** conflicts with the accepted separation between private work and Person-controlled sharing.
- **Drop old revisions to bound disk:** contradicts the promise to retain every successful revision until Draft deletion. Refuse new work on storage failure instead.
- **Immediate physical deletion:** breaks the existing grace contract without improving logical deletion semantics.
- **Current-roster-only author checks:** invalidate history when its author leaves and cannot distinguish unavailable attribution from an invalid author.
- **Archive records with author and target only:** collapse repeated deliberate actions under content-derived record identity.
- **Author-only archive or requiring unarchive before continuation:** rejected in favor of Workspace collaboration and independent local continuation.
- **One list union replacing current Draft results:** breaks closed shipped Port shapes. Add operations instead.
- **Rename a child while retaining its old base:** conflicts with the same-ID ancestry invariant. Start a new root while retaining local provenance.

## Consequences

- The Package owns domain lifecycle and local intent. Core knows only generic records, principals, and retained blobs.
- Eager startup replaces Exhibits' on-demand policy. Update the applicable Package requirements, ontology, author guidance, and roadmap with implementation.
- Local history and retained content have potentially unbounded lifetime storage. There is no silent pruning policy.
- Archive permissions include Agents; publication permission does not. Documentation and tests must distinguish those operations.
- Existing Draft consumers remain compatible. New Packages require principals 1.1, blobs 1.0, and content-views 1.1; older Hosts refuse those requirements clearly.
- DELTA-015 remains open with its existing Backlog destination. Sharing does not claim network-isolated rendering.

## Evidence

- `packages/exhibits-package/backend/src/store/mod.rs` currently replaces Draft manifests and applies 24-hour cleanup grace. Its migration and Ports define the shipped baseline.
- `packages/exhibits-package/ports.json` and `crates/teamarness-package-contract/src/port_contract.rs` establish closed-schema compatibility.
- `crates/teamarness-core/src/synchronization/mod.rs` establishes content-derived record identity, canonical bounds, and duplicate append behavior.
- `packages/documents-package/backend/migrations/0001_documents.sql` supplies the sealed-inbox projection precedent. Its archive constructors/projection and DELTA-023 establish why deliberate actions need identities.
- `crates/teamarness-package-sdk/src/capabilities/principals.rs`, Core `runtime/workspaces.rs`, and `membership/projection.rs` distinguish current lookup from retained canonical anchors.
- ADRs 0028, 0030, 0044, and 0045 establish recovery, actor derivation, and external Person-authorized consumers.
- **Evidence limits:** source inspection and static size reasoning only. No new behavior, migration, authority rule, crash path, or UI flow is implemented or verified at proposal time.

### Provenance (non-versioned)

Workstream `exhibit-sharing`, accepted amended Scope AC1–AC12, compatibility research, and `design/20261127T152220Z_exhibit-sharing.md`. Don selected Member-wide archive including Agents, newest-unarchived defaults, continuation from archived content, exposed local operations, and historical-author lookup on 2026-11-27. Person-only publication remains the accepted Scope policy.
