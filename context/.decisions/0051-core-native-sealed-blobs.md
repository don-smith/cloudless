# 0051 — Core-native sealed blobs and additive blob Content Views

**Status:** accepted (2026-11-27)
**Refines:** ADR 0009 (Core synchronization), ADR 0017 (Content Key custody), ADR 0018 (capability versioning), ADR 0021 (scheduling fairness), and ADR 0034 (Content Views).

## Context

Immutable Package records carry bounded metadata, but a Package can present multi-file content of up to 64 MiB with individual files up to 16 MiB. Putting those bytes on the record log forces every Member to replicate them and prevents useful local content removal.

Core owns one Iroh Endpoint/Router, canonical membership authorization, and one Content Key per Package/Workspace scope. Packages own domain policy and local storage. The Host serves Content Views without involving a Backend for each content request. Its existing file-source vocabulary is closed, and ADR 0018 does not permit expanding a closed vocabulary within a capability major.

File identity, encryption, transfer, and retained ownership must survive restarts. The system must preserve referenced bytes rather than reclaim them because a caller disappeared or a transfer timed out.

## Decision

### Core owns scoped ciphertext

Add `teamarness.synchronization.blobs` 1.0. Core stores sealed files in its private directory and durable metadata in its existing SQLite database. It adds no separate Endpoint, storage engine, or Package-held keys.

The grant fixes the Package and Workspace. A Package may import a file through `put`, replace a durable retention owner's desired descriptors through `retain`, remove an owner through `release`, query bounded `status` results, and `read` at most 512 KiB of verified plaintext. Status invalidations are coalescible; callers re-query after reconnect. The Host resolves Package-relative import paths to safe regular-file handles and verifies declared size and SHA-256. Core never accepts an arbitrary caller-controlled filesystem path.

Retention owners are opaque scoped names. The Package assigns their domain meaning. A put attaches its result to an owner before returning. Releasing an owner cancels only its demand and deletes bytes only when no other owner or active read lease needs them. Desired retention survives Package generation changes. Recovery may conservatively keep extra bytes but cannot infer that an absent caller released them.

Core status distinguishes absent, waiting for key, queued, fetching, present, unavailable, and failed. Unavailable describes the current peer search, not permanent loss. Durable demand retries after peer arrival and backoff. Disk and integrity failures remain distinct from unavailable peers.

### Random sealing and local reuse

Each blob uses the scope's existing Content Key authority. Blob work cannot mint a competing scope key. Content Key ID identifies the sole current generation; Membership Epoch is not a cryptographic generation. Key rotation remains outside this decision.

A versioned envelope binds its format, scope digest, Content Key ID, plaintext length, 64 KiB segment size, and random 16-byte nonce prefix. Segment nonces append the segment index. Derive separate sealing and local-reuse keys under the Content Key with domain-separated keyed BLAKE3. Keep those keys in zeroizing Core buffers.

Seal each segment with XChaCha20-Poly1305. The existing primitive has no associated-data parameter, so each segment's authenticated plaintext includes a digest binding the entire envelope header, segment index, and plaintext segment length. Even an empty file has an authenticated segment. Reject reordered, truncated, extended, wrong-scope, wrong-key, or unknown-version envelopes.

The blob ID is BLAKE3 of the complete encoded envelope, including its header. Promotion to present requires the complete envelope hash, all authenticated segments, declared size, and expected plaintext SHA-256 to match. Temporary or partial files are never served.

A private keyed plaintext index reuses locally known verified content, including fetched content. Randomly sealed independent copies can have different IDs. This is not convergent encryption or global deduplication. An index hit with absent or corrupt bytes is not a successful put.

Use temporary files, verified writes, fsync, atomic rename, and explicit database reconciliation for crash recovery. Collection uses retryable durable state. Slow hashing and filesystem work run outside Core's runtime mutex. Serving does not create a persistent Host plaintext cache.

### Bounded transfer through the existing network seam

Register `teamarness/blobs/1` through the generic protocol-registration seam. Derive the remote Installation from its authenticated connection. Check local and remote current membership, scope quarantine, and protection origin before disclosing possession, before each bounded transfer frame, and before final promotion. Agent keys are not network peers.

Repeat authorization during transfer. A locally observed revocation stops further work; it cannot recall delivered bytes or previously held Content Keys. Membership disagreement uses existing membership demand, not a second membership protocol.

Transfers are resumable by encoded-byte offset and bounded by the existing session shape: at most 1 MiB per frame, 8 MiB of payload per session, and a 30-second session deadline. Rehash the complete result before promotion. Add blob jobs to fair class selection before the scheduling cap, after membership precedence, under the existing shared inbound/outbound limits. Preserve progress for records and key demand. Do not add an independent unbounded blob session pool.

Page durable demand and bound local imports and temporary disk. Discarding resumable partial bytes under temporary-storage pressure is allowed; silently pruning retained complete content is not. Storage exhaustion refuses new work without damaging committed history. Shutdown retains ownership of blocking writes until they drain, even after an asynchronous waiter times out.

### Add an operation, not a vocabulary value

Content-views 1.1 adds `open_blobs` for an entry and a bounded list of blob IDs, paths, plaintext SHA-256 values, and sizes. Existing 1.0 `open` remains file-only and unchanged.

Both operations use one internal serving module with file and Core-blob adapters. They share the same close operation, URL shape, media allowlist, generation ownership, 32-view limit, and content bounds. Blob scope comes from the grant. Reads validate scope and content and re-check view validity before returning after a concurrent close. Already delivered bytes cannot be recalled.

The Shell's content scheme, policy, mount opt-in, and media-range behavior do not change. The Shell and Host remain unaware of Exhibits.

## Rejected alternatives

- **Record chunks:** replicate all bytes and defeat local eviction.
- **iroh-blobs with redb:** adds another storage engine and authorization integration surface. Existing bounded file sizes do not require that trade-off.
- **Convergent encryption:** exposes plaintext equality instead of limiting reuse information to the local keyed index.
- **Package-owned transport or keys:** bypasses Core's shared authorization and lifecycle responsibilities.
- **Raw eviction without retained owners:** can delete bytes another Snapshot or in-flight operation still needs.
- **Content-views 2.0 union source:** valid but imposes a previous-major migration for a use case that needs no mixed-source view. An additive operation preserves compatibility with less disruption.

## Consequences

- New blob-consuming Packages require blobs 1.0; blob views require content-views 1.1. Older Hosts refuse those requirements clearly. Existing file-only callers keep their contracts.
- Core gains durable content, demand, and ownership state, but no domain-specific Snapshot model.
- Retained content can grow without bound over its lifetime. Reuse reduces duplication, not the retention promise. Local removal can make a Snapshot unavailable if no peer retains it.
- ADR 0017's same-user trust model remains unchanged. Supported interfaces expose no raw keys, but this is not protection against malicious native code running as the same OS user.
- DELTA-015 remains open. Protected peer transfer does not prevent rendered content from using navigation or WebRTC to disclose data.

## Evidence

- `crates/teamarness-core/src/network/mod.rs` supplies the generic registration seam and shared Endpoint.
- `crates/teamarness-core/src/runtime/sync_receiver.rs` supplies repeated membership/quarantine checks and protection authority.
- `crates/teamarness-core/src/synchronization/{content_key.rs,mod.rs,limits.rs,worker.rs}` supplies key custody, the current XChaCha prefix-binding pattern, injectable bounds, and durable scheduling.
- `contracts/package-capabilities/v1/content-views.schema.json` and `crates/teamarness-package-host/src/content_views.rs` define the current closed file-only interface and Host verification.
- ADR 0018 establishes the closed-vocabulary compatibility constraint. ADRs 0020 and 0021 establish durable demand and fair pre-cap selection.
- **Evidence limits:** bounded source inspection only. Blob format vectors, crash recovery, real transfer, resource bounds, cryptographic review, and native rendering remain unimplemented and unqualified at proposal time.

### Provenance (non-versioned)

Workstream `exhibit-sharing`, accepted amended Scope, compatibility research, and `design/20261127T152220Z_exhibit-sharing.md`. Don selected additive `open_blobs` and two ADRs on 2026-11-27. Core-native storage and rejection of convergent encryption preserve the earlier Exhibits design.

## Additive refinement — 2026-11-28

Don accepted the bounded `exhibit-sharing` design correction `design/20261128T055426Z_explicit-blob-fetch-priority.md` and its linked execution amendment. Blobs 1.1 adds `{method:"prefer_fetch",owner}` returning the existing empty acknowledgment. The owner must already be retained in the grant's scope; preference cannot create ownership, infer it from descriptors, or resurrect a released owner. Duplicate unchanged preference coalesces. Frozen 1.0 and background retain(fetch=true) remain unchanged, and 1.0 grants reject the new operation. SDK calls require negotiated minor 1 without fallback.

Packages explicitly request preference before waiting/opening or copying verified bytes for continuation. Restore first reconciles retained state; locally removed content requires explicit Restore, never implicit reacquisition by open/continuation. Acknowledgment is scheduling intent, not presence, replication or peer receipt. Passive status/read/open_blobs never enable fetch. Content-views remains owner-free 1.1, with no new owner vocabulary. Generation retirement drains admitted preference/import/release work after waiter cancellation. The original ciphertext, retention, transport, authority and Shell-policy decisions above are unchanged. New Exhibits requires blobs 1.1; later Package/system phases qualify those explicit action call sites.
