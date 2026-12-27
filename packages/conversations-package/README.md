# Conversations Package

Conversations owns Channels, immutable Markdown Messages, and their durable local projection. The Backend uses the generic immutable-record log for signing, protection, and synchronization. The Package UI is unchanged by runtime guidance.

## Public Port Contract 1.4

[`ports.json`](ports.json) declares `team.cloudless.conversations` 1.4. Version 1.3 added the ordinary read-only `runtime.guide` query to the five original operations. Version 1.4 adds `channel.create` and `message.around`. Neither minor changes the kinds or schemas of earlier operations:

- `runtime.guide`: closed empty request `{}`; closed response `{markdown: string}` with a 32,768-character schema bound. The actual encoded response, including its process envelope, is tested below 32 KiB.
- `channel.list`: at most 64 visible Channels, with `#general` first. Hidden Channels are excluded. There is no continuation.
- `message.page`: bounded reads with `epoch`, `revision`, pending rows, and `nextBefore`. The schema permits a limit of 1 to 64. The Backend caps each read at 32 raw rows and can shorten it further for the encoded-byte budget.
- `message.changes`: at most 32 revision-ordered changes, with `continuation`, captured `highWater`, and explicit `resyncRequired` on invalid continuity.
- `message.post`: 1 byte to 32 KiB of UTF-8 Markdown, signed as the Host-derived Installation Person or Workspace Agent. JSON Schema character counts do not replace the byte limit.
- `messages.changed`: empty, coalescible, live-only Workspace invalidation, with no initial event or replay.
- `channel.create` (1.4): takes `name` with the UI's Channel name rules and returns the new Channel's `{id, name}`. It is signed as the Host-derived Installation Person or Workspace Agent, like `message.post`. A duplicate name is kept with an ID suffix, as in the UI, so the returned name can differ from the requested one. Never retry an uncertain creation automatically.
- `message.around` (1.4): reads the same bounded window as the UI jump around `messageId`, newest first, with `message.page` fields plus `target`, `nextBefore` and `hasNewer`. It does not mark the Channel read. An unknown Message is refused with `conversations.unknown_message`. Agents use it to follow `cloudless://` Message links.

The runtime guide is generated from enforced Backend constants. It explains subscribe-before-read, acknowledged prefixes, pending and unavailable content, changed-epoch reconstruction, Host-derived authorship, Provider errors, and read repeatability. Port reads do not mark Channels read. A post can take effect even when its result is uncertain. Never retry an uncertain post automatically.

The [Port declaration reference](../../contracts/package-ports/v1/README.md) and [Package author guide](../../docs/package-author-guide.md#consume-a-package-port) describe generic consumption. A declared consumer can retrieve guide metadata without a binding. Bound-Agent access now defaults to `port_not_enabled`, including declared Ports, because the contract has a conforming guide. The Host implements durable enablement, generic Agent discovery and lifecycle revocation, with scripted repository coverage including Conversations. Independent Verify and external harness provenance, UI observations and model quality remain separate qualification.

## Internal links and history windows

Channel addresses use `/channels/<channel-id>`. Message addresses use `/channels/<channel-id>/messages/<message-id>`. Both IDs are full 32-character lowercase hexadecimal identities. Fragments are unsupported. The Shell reports the Channel as the Current Resource. Each rendered Message has a **Copy message link** button after its author and before Agent information. Its label uses the displayed author and Channel, not Message content.

An explicit link suppresses default Channel selection. A missing or hidden Channel stays not-found. A missing Message keeps its known Channel with **Message not found**. Pending history access and unavailable content remain distinct.

The Package-only UI operations `conversations.channel.jump` and `conversations.channel.window.page` keep their opaque continuations private. The public `message.around` Port shares the jump read but continues through `message.page`. Jump reads use indexed identity lookup and bounded neighboring Order Key ranges under one store lock and epoch/revision watermark. Requests allow limits from 1 to 64, but responses hold at most 32 raw rows. The existing 216 KiB history budget also bounds encoded rows. Payload shortening retains the target and a contiguous surrounding range.

Older and newer continuations are opaque, bounded tokens scoped to Channel, direction, and projection epoch. Clients pass them unchanged. An epoch reset requests a new jump, not a scan from the latest page. Live changes update the loaded range without bridging unloaded gaps or following the tail. **Load older messages** and **Load newer messages** extend the range. **Jump to latest** returns to ordinary head history. Navigation preserves Channel drafts.

Automated DOM tests cover scroll intent, transient highlighting, and reading-anchor preservation. Native visibility and viewport stability remain manual qualification.

## Build and validation

From the repository root:

```sh
npm run build:conversations
cargo test -p cloudless-conversations-package --locked
cargo test -p cloudless-package-host --all-features --locked --test package_ports_metadata
```

The normal build generates the staged Package Manifest's sizes and digests. Source manifest placeholders are not edited by hand. Backend tests invoke the actual public Port router, validate the guide against its admitted schema, pin recovery advice and limits, and compare the existing five operation shapes with their pre-guide structural fingerprint. Existing historical characterization tests remain in place.
