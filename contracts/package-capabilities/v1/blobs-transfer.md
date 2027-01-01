# Core blob transfer 1

`cloudless/blobs/1` is a Core-private protocol on the existing authenticated Iroh Endpoint/Router, not a Package capability operation. No keys, paths or raw transport handles cross the Package boundary. The [envelope format](blobs-format.md) is unchanged.

All integers below are unsigned big-endian. A packet is a u32 length followed by exactly that many bytes. Zero lengths and lengths above the current phase bound are refused before allocation. A session carries one requested encoded range.

## Opening and authority

The opening packet (at most 1 KiB, five-second deadline) contains:

- version u8 = 1;
- Workspace ID, 16 bytes;
- Package length u16 and 1–256 ASCII bytes, excluding reserved record scopes;
- Blob ID, 32 bytes; expected plaintext SHA-256, 32 bytes;
- plaintext size u64, at most 16 MiB; encoded resume offset u64;
- accepted membership version, 32 bytes; Content Key ID, 32 bytes.

The remote Installation comes from the authenticated connection, never a request identity. Both Installations must be current Installation Members. The scope must not be quarantined, and its existing Content Key must match the accepted creator origin. Membership version and key identity must match the request. These checks repeat for every frame and the receiver's final metadata commit. Membership mismatch requests the existing membership protocol. Agent keys are not peers.

Before disclosing possession, the holder authenticates its complete indexed envelope. Partial files cannot be holders. The response is one of:

- one byte `0`: refused (no possession distinction among unauthorized membership, scope, origin or key);
- one byte `1`: missing, only after successful authorization;
- byte `2`, encoded total u64, echoed offset u64, session payload u64: have.

The encoded total must equal the exact envelope size implied by the descriptor. Offset cannot exceed it. Payload must equal `min(total - offset, 8 MiB)`. An authorized zero-payload request at the end still cannot promote unverified local bytes.

## Frames and completion

Each data packet is encoded offset u64 followed by bytes. The entire packet is at most 1 MiB. Each frame must fill `min(remaining session payload, 1 MiB - 8)` bytes; this canonical framing bounds count as well as bytes (at most nine data frames at the production session budget). Offsets must be contiguous and exactly equal the durable receiving offset. The session has at most 8 MiB encoded payload and a 30-second deadline, including a 15-second connect deadline. No budget was raised for the largest 16,789,602-byte envelope: it needs three sessions.

The holder finishes its send stream after the advertised range. The receiver requires EOF, refusing both truncation and extension before promotion. It synchronizes each write before committing its offset. Only the complete expected envelope, full Blob ID, authenticated segments, scope/key, size and plaintext SHA-256 can promote to present. The receiver acknowledges with a one-byte `1` packet and finishes its stream; the holder requires that acknowledgement and EOF. Refused/missing responses use the same acknowledgement to avoid dropping the response before delivery.

## Durable demand and resource ownership

Retain with `fetch=true` declares background demand; desired owners and resume tokens survive restart. Foreground preference is a separate scoped Core semantic scheduling detail, only for an already retained owner, not an additional blobs 1.0 wire method. Queries and passive reads do not request fetching. Owner replacement/release fences old tokens; another owner's demand survives, and last release cancels active work. One receiver lease per descriptor excludes competing holders' writes, including blocking callbacks whose waiter was cancelled.

Finite peer passes remember attempted descriptors. Unknown/reachable alternate candidates remain eligible after another holder misses. Existing scheduler peer-unreachable observations exclude offline peers from the current pass without deleting their demand; a later successful authenticated record/key/membership connection makes them eligible again. A completed search without a holder is unavailable, not permanent loss. Storage, capacity and integrity failures remain failed. Resumable temporary files reserve space within the same 256 MiB cap as imports; retained complete content is not sacrificed for capacity.

Blob, record and key sessions share the existing four primary outbound permits and eight inbound/two-per-peer slots. The combined scheduler still dispatches at most four outbound jobs, gives membership precedence, uses existing peer backoff and selects fairly among records, keys and blobs before the 4,096-job cap. Blob selection alternates foreground/background when both exist and pages durable scopes/descriptors. Membership retains its existing separate eight-handler/one-per-peer ingress and extra outbound transport budget: these limits are not a new all-protocol aggregate cap.

Recovery truncates uncommitted tails, resets missing parts, retries cleanup and authenticates everything before publishing. Shutdown closes admission and drains owned blocking writes. Loopback qualification proves neither inter-machine relay behavior nor cryptographic audit or rendered-content network denial (Backlog #a8d1 remains open).
