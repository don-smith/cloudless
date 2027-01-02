# Package author guide

A Cloudless Package is a directory of files, not a Rust library or a dynamic ABI. Build the complete Package Directory in your own repository, test it as a Personal Package installed from the Shell, then give the same declared bytes to the Cloudless application build. For a supported starter project, run `npm run create:package -- --output <directory> --identity <reverse-dns-id> --display-name <name>` from a Cloudless checkout. The generator creates a foundation outside the Cloudless workspaces and vendors the current Rust and TypeScript SDK source with exact lockfiles. Generated SDK copies have no supported in-place upgrade yet.

Cloudless supports `aarch64-apple-darwin`, and ships a Rust Backend SDK and a TypeScript UI SDK. The Package Process Protocol is language-neutral, but no other production Backend SDK exists yet.

## Package Directory

The directory root contains `cloudless.package.json`. The manifest points to one target Backend, one ESM UI entrypoint, optional UI assets, and one UI contract. A Package Directory has this shape:

```text
cloudless.package.json
backend/
  cloudless-example-package-aarch64-apple-darwin
ui/
  index.js
  contract.json
  probe.svg
```

You own executable packaging. Ship a self-contained executable for every declared target. Cloudless does not install Node, Python, shared libraries, language runtimes, or Package dependencies. It starts the exact admitted Backend path without a command shell and uses the Package Data Directory as its working directory.

Do not use symlinks. Every manifest path must be normalized relative UTF-8 with no empty, `.`, `..`, absolute, or backslash segment. Compute each declared byte size and lowercase SHA-256 digest after the final build. Any later byte change invalidates admission until Cloudless admits the directory again: select **Reload** on the Package page, or restart Cloudless.

## Package Manifest

The normative schema is [`contracts/packages/v1/schemas/manifest.schema.json`](../contracts/packages/v1/schemas/manifest.schema.json). Admission also applies stricter semantic checks described in [`contracts/packages/v1/README.md`](../contracts/packages/v1/README.md).

A version 1 manifest declares:

- `identity`, a lowercase reverse-DNS Package Identity;
- a strict Semantic Version in `version`;
- `presentation.displayName`, and optionally `presentation.description`, `presentation.author`, and `presentation.homepage`;
- one Package Process Protocol major and minor range;
- Backend files with exact target, path, size, and digest;
- the ESM entrypoint, assets, and UI contract, and optionally `ui.views`;
- every required versioned Semantic Capability;
- optional Package-owned metadata under reverse-DNS `extensions` keys.

The optional presentation fields describe the Package to the people who install it. The Host publishes them in its Package catalog. Admission refuses a manifest when one of them breaks its bound:

- `description`: 1 to 1024 characters, no leading or trailing whitespace, and no control characters except line feeds.
- `author`: 1 to 128 characters and no control characters.
- `homepage`: an absolute `https://` URL of at most 2048 characters.

```json
"presentation": {
  "displayName": "Emojart",
  "description": "Generates emoji art for a Workspace.",
  "author": "Example Author",
  "homepage": "https://example.com/emojart"
}
```

Source, trust, override policy, installation paths, and data paths do not belong in the manifest. Keep registration metadata outside the Package Directory.

The current application selects exactly one `aarch64-apple-darwin` Backend. The Backend executable implements [`contracts/package-process/v1`](../contracts/package-process/v1/README.md). It must keep reading control frames while work runs, honor lifecycle requests, and exit when stdin closes. Rust authors can use [`cloudless-package-sdk`](../crates/cloudless-package-sdk/README.md).

## UI contract and module

The UI contract is a closed JSON document:

```json
{
  "schemaVersion": 1,
  "$defs": {},
  "requests": {
    "example.read": {
      "request": { "type": "object", "additionalProperties": false },
      "response": { "type": "object" }
    }
  },
  "subscriptions": {
    "example.changes": {
      "request": { "type": "object", "additionalProperties": false },
      "event": { "type": "object" }
    }
  }
}
```

Every request has separate request and response schemas. Every subscription has separate request and event schemas. Operation names use lowercase dotted segments. Only local `#/$defs/...` references are accepted. Remote references, dynamic references, cycles, unknown descriptor fields, schemas deeper than 64 levels, and contracts over 16,384 schema nodes fail admission.

The contract file may use at most 1 MiB. Each generic request, response, subscription request, or event may use at most 256 KiB of encoded JSON and 64 levels. A contract may declare at most 128 requests, 128 subscriptions, and 256 operations total.

Build one UTF-8 ESM entrypoint of at most 8 MiB. Declare at most 64 static assets, each at most 8 MiB. The entrypoint, assets, and contract may total at most 32 MiB. Do not emit undeclared chunks or remote imports.

Export `mount(context)`. The context provides a fresh Shadow Root inside the Package UI Frame, Package and Workspace presentation, the view to show, theme token names, the UI host version, and a mount-scoped typed client. Return an idempotent unmount function. `context.client` gives requests, cancellation, ordered subscriptions, and post-listener acknowledgement; `@cloudless/package-ui-sdk` supplies the types and the optional CSS kit.

### Settings view

Every Package UI has a main view. A Package can also offer a settings view:

1. Add `"views": ["settings"]` to the `ui` object of the manifest. `views` is optional. In version 1, `"settings"` is its only value, and it can appear once.
2. In `mount(context)`, read `context.view`. It is `"main"` or `"settings"`. Render your settings when it is `"settings"`.

```json
"ui": {
  "entrypoint": { "path": "ui/index.js", "size": 0, "sha256": "..." },
  "assets": [],
  "contract": { "path": "ui/contract.json", "sha256": "..." },
  "views": ["settings"]
}
```

```ts
export async function mount(context: PackageMountContext): Promise<PackageUnmount> {
  if (context.view === "settings") return mountSettings(context);
  return mountMain(context);
}
```

On mount contract 3, a main-view context may offer `context.navigation.openSettings(): void`.
Call it from your settings control to request **only this Package's Configuration in this Workspace**:

```ts
settingsButton.disabled = context.navigation === undefined;
settingsButton.addEventListener("click", () => context.navigation?.openSettings());
```

Feature-detect the optional object. Older Hosts and unavailable destinations omit it; show an
update/unavailable explanation instead of trying Tauri, parent DOM access, or an invented route.
Settings mounts omit it too. It is a fire-and-forget intent, not a completion promise: navigation
may destroy the calling frame. The Shell coalesces pending clicks, derives identity and generation
from the live mount, and rechecks Workspace, lifecycle, declaration and the application-update
gate before routing. A stale mount cannot navigate a later Workspace. If Configuration disappears,
the Shell explains its unavailability rather than opening About silently. Existing routing owns
unmount/request/subscription cleanup, the page header/tabs and focus. No Backend operation,
Tauri command, URL selector, Semantic Capability or frame permission is added.

The Package page always offers **Configuration**. When declared settings are runnable, this tab mounts the settings view in the current Workspace, below the Shell's page header and tabs. Otherwise it shows Shell-owned status and applicable management controls, without starting unavailable settings. Selecting **About** or leaving the page unmounts it. Both views use the same Backend, client, and UI contract.

A manifest with another value, or with `"settings"` twice, fails admission with `manifest_malformed` and a pointer such as `/ui/views/0`. When the Shell asks for a view the manifest does not declare, the Host refuses the mount with `ui_view_not_declared`. A UI that declares no views can ignore `context.view`, because it is always `"main"`. In tests, `createTestMountContext({ root, client, view: "settings" })` from `@cloudless/package-ui-sdk/testing` builds a settings context. The view defaults to `"main"`.

### Internal Link author contract

Mount contract 4 supplies the Host-derived `context.package.tier` and optional `context.links`. The desktop frame runtime implements this interface. Feature-detect the optional interface; a version number alone does not advertise handler support. Existing UIs need no linking handler to mount. `navigation.openSettings()` keeps its target-free semantics.

Addresses use `cloudless://<full-package-identity>.<team|personal>/<path>[#fragment]` in the current Workspace. Use the actual admission tier, never `source` or Port Contract Identity. A local Team override stays Team. Wrong-tier addresses never redirect to the opposite tier. Addresses contain no Workspace ID and grant no access to destination data.

A Package owns all paths except the reserved first segment `_`. The Shell owns `/_/about` and `/_/configuration`.

The Package root, `cloudless://<full-package-identity>.<team|personal>/` with exactly one trailing slash and no fragment, is also a valid address (ADR 0055). It names your main view with no target. The Shell applies the usual identity, tier and availability checks, then opens the main view with `initialTarget` null, so your UI restores its own remembered selection and layout. Your handler never receives an empty target, and the frame bridge refuses an empty target from `setCurrentResource` and `copyLink`, so you do not report or copy the root yourself. Shell pages such as `cloudless://shell/home` use the reserved authority `shell`; the SDK parser rejects them and a Package never handles them. Use stable full IDs and preserve published path meanings across implementation changes. The bundled resource vocabulary is:

| Package | Resource path |
|---|---|
| Backlog | `/tickets/<full-ticket-id>` |
| Documents | `/documents/<full-document-id>[#heading-slug]` |
| Conversations | `/channels/<channel-id>` or `/channels/<channel-id>/messages/<message-id>` |
| Exhibits | `/snapshots/<full-snapshot-id>` (exact shared Snapshot, never latest or a local-only Draft) |

Use the [SDK Internal Link reference](../packages/cloudless-package-ui-sdk/README.md#internal-links-mount-contract-4) for types, grammar, formatting, and bounds. Its pure parser decodes once without browser URL normalization. Addresses are bounded to 8 KiB and are never shortened; copy labels are bounded to 512 UTF-8 bytes, collapse line breaks, and escape Markdown delimiters.

Register one `links.onNavigate` handler and return its cleanup during unmount. If `initialTarget` is non-null, suppress remembered selection and let only the handler open it. Complete when a target presentation is committed, including loading or domain failure, not when remote content arrives. Observe cancellation or controller generations before committing asynchronous results. The runtime bounds work to one active handler and one latest pending target with a 10-second deadline; a timeout is recoverable navigation failure, not not-found.

Report committed selection through `setCurrentResource({ target, label })`, or null when none is linkable. Clear the old value during replacement. Known metadata with pending content can remain linkable. Use `copyLink` for an own-resource action, such as a per-row or per-heading control built with `createInlineCopyLink` (see [Panels, remembered state and inline copy links](#panels-remembered-state-and-inline-copy-links)); the Shell supplies identity and tier from the mount and returns clipboard success or failure. `follow` is a void intent because navigation can destroy its own frame.

The Shell toolbar offers **Copy link**, and its address bar shows the same address. With a reported Current Resource, Copy link copies it. On your main view with no Current Resource, it copies your Package root, labelled with your display name. About and Configuration supply their own addresses. Copy link is disabled, as “No link to copy”, only where there is no address. Clipboard success or failure is announced, and link failures appear in the notification row below the toolbar. Every accepted Current Resource report can become a step in the Shell's per-Workspace Back and Forward history: a report that only changes the fragment replaces the current step, so report a heading fragment freely, but do not report transient selections you would not want as history steps. On macOS, ⌘L and ⌘K pressed inside your frame reach the Shell's Go menu and focus the address bar, unless your Package handles the key and calls `preventDefault()`; for example, the Documents editor's ⌘K adds a link in an editable Document.

The Shell owns routing, fresh availability, mount lifetime, and clipboard authority. The Package validates path vocabulary and presents loading, unknown, unavailable, or operational failures without redirecting to a default resource. Preserve existing edits and drafts. Rendering performs no availability lookups. Admit the app scheme at both Markdown parser and sanitizer boundaries, then attach the SDK's sanitized-anchor activation helper. Keep ordinary editor clicks as editing and use the editor's modifier policy for activation. Do not fall back to browser navigation, Tauri, or parent DOM access.

Preserve an internal Markdown destination exactly, including its escape spelling. Recognize `cloudless:` without validating the whole address during rendering: malformed app addresses must reach Shell feedback when selected, not an external opener. Internal anchors have no `_blank` target. Call the activation helper's cleanup before replacing rendered content and during disposal. The bundled `markdown.ts` modules expose `renderMarkdownInto` examples for Ticket bodies, Channel messages, and Document comments; their view adapters pass `context.links.follow` without querying any destination.

Documents also preserves internal hrefs in its editor link marks. Ctrl/Cmd-click and Ctrl/Cmd-Enter follow the link; plain clicks edit. Document targets open at the top, while heading fragments scroll after the body is ready. A missing fragment also opens at the top. These actions change no collaborative body content.

Documents derives heading slugs in presentation order: NFKC, locale-independent lowercase, Unicode letters, numbers, and combining marks plus hyphens and underscores, whitespace collapsed to hyphens, and edge hyphens trimmed. Bases are limited to 128 Unicode scalars, trimmed again, and fall back to `section`. Duplicate slugs receive the first unused `-1`, `-2`, and subsequent suffix, including collisions with literal numbered bases. Heading edits and reordering can change these locations. A collapsed cursor in a heading reports `Document title — heading text`; a range or cursor elsewhere reports the Document. Blur preserves that selection for Shell copying. No slug attributes are stored or exported.

Ticket, Document, and Snapshot IDs are full 64-character lowercase hexadecimal Record IDs. Channel and Message IDs are 32-character lowercase hexadecimal IDs. Non-Document bundled paths reject fragments. Provider guides contain literal Team-tier examples using existing Port result fields, with an actual-admission caveat for Personal installations. Port schemas and Agent/gateway Packages are unchanged.

Exhibits reports an exact shared Snapshot even when its bytes are pending or locally removed. A local Draft reports only the confirmed `snapshotId` on the exact displayed history entry, never an older publication cursor. Replacement, local-only revisions, uncertain publication, missing targets, and unsupported paths clear copying. Links issue no publish, continue, archive, or restore command.

The private frame protocol is 6 and the author mount contract is 4. URI meaning is independent of both versions. The production bridge tests cover cross-Package rendered-link activation and non-bundled custom paths; Documents browser scenarios use an editor test runtime, not that production bridge. Native clipboard, modifier activation, iframe/popup non-navigation, Message viewport, two-Installation Snapshot behavior, and guide-and-ID Agent construction require separate native observations.

### Panels, remembered state and inline copy links

Use the UI SDK's panel layout for side panels, so your Package behaves like the bundled ones (ADR 0056). The [SDK reference](../packages/cloudless-package-ui-sdk/README.md#panels) is authoritative for the exact options, classes and bounds.

- **`createPanelLayout({ root, left, main, right, state, onChange })`** builds zero or more left panels, one main view and zero or more right panels. Install the CSS kit with `installPackageUiKit(context.root)` first. Each `PanelSpec` has an `id`, a `title`, its `content`, and default, minimum and maximum widths, plus optional `defaultCollapsed` and header `actions`. A side panel collapses to a strip that expands when any part of it is clicked, and resizes by pointer, by Arrow keys in 16 px steps, and back to its default by Home or double-click. Call `dispose()` in your unmount.
- **Narrow frames.** Below 760 px of layout width, expanded side panels overlay the main view instead of squeezing it, and Escape inside an overlay collapses it. When two panels on the same side, or a left and a right panel, could cover the whole main view, collapse the other one in `onChange`, as Backlog and Documents do.
- **`PanelLayoutState`** is plain JSON, `{ [panelId]: { width, collapsed } }`. `onChange` gives you the whole state after a person changes it; a drag reports once, when it ends. `restore(state)` applies a remembered state that arrives after mount without calling `onChange`. The layout stores nothing itself.

A Package UI has no browser storage, and the Shell replaces its frame on every Package switch. To keep a layout, a selection or a draft across a switch, ask: *what must survive a Package switch?* Keep that state in your own Backend's memory through your own UI operations, such as `example.ui_state.get` and `example.ui_state.put`, and add the layout to their schema as an optional `layout` property. The [SDK reference](../packages/cloudless-package-ui-sdk/README.md#panels) has the `panelLayout` schema to copy.

- **`createRememberedState({ load, save, debounceMs, maxBytes })`** wires those operations to a debounced, size-bounded saver. `load()` returns the remembered state or `null` and never rejects. `update(state)` saves once changes pause, 300 ms by default, and refuses a state larger than `maxBytes`. Keep `maxBytes` within your Backend's bound. Call `close()` in your unmount, before the client goes away, so a change made just before a switch is saved.
- **Restore order.** Restoration is asynchronous. A layout change the person made before the remembered one arrived wins over it. A non-null `context.links.initialTarget` wins over a remembered selection, but restore the remembered layout anyway.
- **Lifetime.** Backend memory survives a Package switch but not a Package Process or application restart. Persist only what must survive a restart in your Package Data Directory.

For a per-row or per-heading copy action, use **`createInlineCopyLink({ label, indicator, copy, key, ... })`**. It is faint at rest and fully visible on hover, on focus and while it confirms success. Add `INLINE_COPY_HOST_CLASS` to the row so hovering anywhere on the row reveals it. Its `copy` callback calls `context.links.copyLink(...)`; feature-detect `context.links` and show no control without it. Conversations Messages and Documents headings use it.

The [Package template](../templates/package-foundation/v1/AGENTS.md) starts with one left panel, Items, beside the main view, and remembers its layout through `<namespace>.ui_state.get` and `<namespace>.ui_state.put`. A Package generated from an older template keeps its vendored SDK until its author re-vendors it; there is no automatic SDK update.

### Package UI frame restrictions

The Shell runs each Package UI Mount in its own sandboxed frame with an opaque origin. Inside it:

- `localStorage`, `sessionStorage`, IndexedDB, and cookies are unavailable.
- `fetch`, XHR, and WebSocket are denied by the frame's policy. All data goes through `context.client`.
- Tauri commands, Tauri globals, the Shell's DOM, and other Packages are unreachable.
- There are no popups, no `window.open`, and no `alert`, `confirm`, or `prompt`.
- A `position: fixed` overlay covers the Package pane, not the window.
- Navigating the frame away faults the mount.
- Nested frames are denied unless your Package declares `cloudless.content-views`; see [Show content in a nested frame](#show-content-in-a-nested-frame).
- Any uncaught error or unhandled rejection anywhere in the frame is a UI fault, not only one attributed to your module.
- The `__cloudless/` path of the resource URL is reserved for the Shell-owned frame document, stylesheet, and runtime. A declared asset under that path is shadowed.
- WebAssembly can run: the frame's policy allows `'wasm-unsafe-eval'` and nothing more (ADR 0015 in the Context Collection of Cloudless Documents). Ship the module's bytes in your entrypoint or a declared asset; you cannot fetch it. `eval` and `new Function` stay refused, and workers stay denied. A runaway module freezes the Shell as runaway JavaScript does.
- Some controls misbehave under the frame policy (Backlog #9646). Creating a `<select>` element makes WebKit report a `style-src-attr` violation, so use buttons or a listbox built from other elements. Chromium does not fire `submit` in the sandboxed frame, so make every form act on its button's click and keep `submit` only as a fallback.

### Theme and Package-owned composition

The UI SDK's [Package UI theme and CSS kit guide](../packages/cloudless-package-ui-sdk/README.md) is authoritative for the exact 12 semantic token names and the optional class-based kit. The Shell sends token values across the frame bridge and the frame runtime defines them on the frame document root. Use the tokens inside your Shadow Root so System, Light, and Dark changes apply without a Package event.

A Package owns its complete internal composition, including its Package-owned header, secondary navigation, forms, state feedback, and domain content. The Shell owns Workspace and Package selection, the mount, inherited token values, and generic recovery; do not copy Shell navigation into a Package. The optional `installPackageUiKit(root)` helper supplies only common controls, fields, validation, notices, panels, flow, and visible focus. It uses a constructed stylesheet in the Shadow Root's `adoptedStyleSheets`. Retain its cleanup callback and invoke it from your idempotent unmount function.

The kit also includes opt-in page-structure classes whose values mirror the Shell's screens: `cloudless-page`, `cloudless-page--readable`, `cloudless-page-header`, `cloudless-eyebrow`, `cloudless-page-title`, `cloudless-page-subtitle`, `cloudless-section`, and `cloudless-section-title`. Use them when a Package page should read like a Shell screen:

```html
<main class="cloudless-page cloudless-page--readable">
  <header class="cloudless-page-header">
    <h1 class="cloudless-page-title">Milestones</h1>
    <p class="cloudless-page-subtitle">Track what the team is shipping next.</p>
  </header>
  <section class="cloudless-section">
    <h2 class="cloudless-section-title">Current milestone</h2>
  </section>
</main>
```

The frame document policy rejects runtime inline `<style>` elements and `style` attributes. Package-owned styling must respect that policy too. Use a separate constructed `CSSStyleSheet` in the Package Shadow Root, and remove only that sheet during unmount. Do not fall back to inline styles, nonces, hashes, `data:` styles, or `blob:` styles if constructed stylesheets are unavailable.

The Package UI Frame loads admitted resources through `cloudless-package://`. The loader accepts only `GET` and `HEAD` for exact admitted paths. It rejects traversal, encoded separators, query selectors, stale tokens, undeclared files, changed cache bytes, and MIME changes. Responses disable sniffing and storage. Package code never receives the mount token or a source, cache, or data path.

## Validate without the GUI

`cloudless-package-validate` applies Package Admission's Package Manifest and UI contract rules, and answers with the same verdict the Package Host reaches. A generated project runs it as `npm run validate` for the project it is in, and `npm run validate:dist` for the assembled Package Directory, where `--smoke` also launches the Backend through handshake, a ping, activation and disposal.

```sh
# The project you are editing: placeholders and unbuilt artifacts are tolerated.
cargo run -p cloudless-package-contract --bin cloudless-package-validate -- source .
# An assembled Package Directory: exact bytes, sizes, digests, and a Backend smoke launch.
cargo run -p cloudless-package-contract --bin cloudless-package-validate -- directory dist/<identity> --smoke
```

A failure names the rule that failed and where, for example `error[ui_contract_violation/ui_contract.reference_not_local] ui-contract.json#/requests/...`. `--json` prints the same verdict as data. Exit 0 is admitted, 1 is refused, 2 is a usage error. In this repository, `npm run validate:packages` validates every bundled Package's source and staged directory.

## Package conventions

A Rust Backend registers typed handlers on a `Router` and lets the SDK own the protocol:

| Hook | When it runs | What it owns |
|---|---|---|
| activation | `lifecycle.activate`, and `lifecycle.recover` for a replacement generation | builds the state every handler shares |
| `on_suspend` | before the Instance is suspended | stops background work; the state is kept |
| `on_resume` | when a suspended Instance is recovered in the same process | restarts what suspend stopped |
| `on_dispose` | when the state is discarded | releases what the state holds |

`main.rs` stays thin: `#[tokio::main] async fn main() -> ExitCode { my_package::router().run().await }`.

Name a Package error code after your Package — `emojart.storage_failed` — and mark it `retryable` only when repeating the same request may succeed. The SDK owns the codes that are not about your product: `package.not_active`, `package.unknown_operation`, `package.unknown_subscription`, `package.invalid_payload`, `package.blocking_task_failed`, `package.capability_not_granted`, and `cancelled`.

Anything that blocks — files, SQLite, hashing, a directory walk — belongs in `ctx.blocking(...)`, which moves it off the async runtime and hands the closure a cancellation token. The token fires when the caller cancels, when the request deadline passes, and when the Instance is suspended or disposed. A handler that blocks the runtime stalls every other request, including the host's health probe.

`backend/tests/` drives the Backend through `cloudless_package_sdk::testing`: activate, request, subscribe, suspend, recover, dispose and shutdown against a real temporary Package Data Directory, with no hand-built frames. `assert_router_matches_contract` proves the router and `ui-contract.json` declare the same operations.

In the UI, `adoptPackageStyles(context.root, css)` adopts one Package-owned stylesheet and returns the cleanup your unmount calls.

## Package errors in the UI

A Package Backend's error reaches the Package UI unchanged: its stable code, its retryability, and up to 4 KiB of bounded `details`, beside the Cloudless code that says what Cloudless did with the failure.

```ts
import { describePackageError, isAbortError, packageErrorCode } from "@cloudless/package-ui-sdk";

try {
  await client.request("emojart.save", { recipe });
} catch (error) {
  if (isAbortError(error)) return;                  // the mount went away
  if (packageErrorCode(error) === "emojart.storage_failed") retryLater();
  else show(describePackageError(error));           // never includes details
}
```

`isPackageRequestError(error)` narrows an unknown rejection; `error.packageError` is `null` when Cloudless owns the failure. A subscription's `onTerminated` is called once with the Package's terminal error, or `null` when the Package completed the stream; neither recovers the mount by itself. Show a code, not raw `details`: details are your data, not display text.

Generate the UI's request types from the contract with `cloudless-contract-types --contract ui-contract.json --out ui/src/contract.generated.ts --type-name PackageContract`, commit the result, and call through `typedPackageClient<PackageContract>(context.client)`. The UI then cannot name an operation, or build a payload, the contract does not describe, and a stale generated module fails `npm run typecheck`.

## Consume a Package Port

Declare `cloudless.package-ports` 2.0 and each contract identity, version range, Port name, and kind in `consumedPorts`. A Provider declares its independently versioned `portContract` file and SHA-256 digest. The [Port declaration reference](../contracts/package-ports/v1/README.md) lists the bounds and schemas. The Host resolves one Provider per contract at admission, limits each grant to the declared ports in the calling Workspace, and does not let you select an actor or signer. A persisted Provider stays selected when it participates in a feasible graph, irrespective of discovery order or recent calls. A dense contested dependency component can instead be refused with `port_graph_search_limit` after 4,096 search states; inspect the authoring catalog, fix invalid declarations or reduce competition, and reopen the Host. Unrelated Packages continue.

Which Providers you can reach depends on your admission tier (ADR 0036). A Team Package sees Team Providers only. A contract that only a Personal Package provides is unavailable to it: its declared row reports `available:false`, and a call fails with `port_unavailable`. A Personal Package sees Team and Personal Providers. A Personal Provider that keeps running after it loses one of its own required Ports is not served: no consumer is routed to it, and Agent discovery does not offer it until the dependency returns. [Local Package registration](local-package-registration.md#understand-the-two-tiers) describes the tiers.

In Rust, find the granted token through `activation.initialization().capability("cloudless.package-ports")`, then construct `ports::PortClient` with `activation.capabilities().clone()` and that token. Pass `ports::PortAccess::Declared`, the contract identity, and the contract major to `command`, `query`, `live_query`, or `subscribe_event`. Use `declared_contracts()` to list bounded summaries and `describe(PortAccess::Declared, contract, metadata_sha256)` to reconstruct complete validated schemas and reachable definitions. See the [2.0 wire reference](../contracts/package-capabilities/v1/README.md#cloudlesspackage-ports-20). Discovery does not start a Provider or require a binding. Subscribe explicitly before querying your initial page. Treat `messages.changed` from Conversations as a live, coalescible invalidation with an empty payload. A display can refresh `message.page` after an event. A Consumer that must process each newly delivered Message should declare Conversations 1.2 `message.changes`: save the initial page's epoch/revision, then query `{channelId, epoch, after, limit?}` after notification or reconnection. Process revision-ordered changes and acknowledge only an examined prefix; continue bounded batches when behind, and retain unresolved pending content for safe query retry. Do not treat a Message's display position or timestamp as delivery progress. A changed epoch reports `resyncRequired`; choose an explicit recovery policy rather than replaying side effects. The Agent Package stops on invalid saved continuity and never retries an already settled reply.

Its `message.post` command (Conversations 1.1) signs as the Host-derived actor: the local Installation Person, or the Workspace Agent your Package is bound to through `cloudless.agent-binding` (see [Act as a Workspace Agent](#act-as-a-workspace-agent)). Its `channel.list` query returns the Channels you may post to. Documents 1.1 `document.revise` and 1.2 `document.create` accept the same two actors, so a bound Agent's revision or new Document is signed with the Agent's key; Core's refusal surfaces as `documents.principal_not_bound`. Documents 1.2 also has a `runtime.guide`, so a bound Agent uses it only after its harness enables it (ADR 0064, ADR 0038). The version a revise returns may include concurrent edits, so read again before revising. For a non-object Provider event, use `EventSender::send_port_value` rather than `send`; the Port router wraps every Provider response/event for Package Process 1.0 and the Host validates the original JSON value, including an object that resembles the reserved transport shape. The SDK Port client returns the original response or event value. A non-Rust Provider or Consumer must handle the reserved Port transport envelope documented in [Package Process 1.0](../contracts/package-process/v1/README.md). Port Contract majors are independent of Package Process 1.0 and package-ports 2.0. If your command durably commits before a later local step fails, return `BackendError::new(...).with_outcome_uncertain(true)`; the SDK sends `outcomeUncertain:true` and disables retry. Never retry an `outcomeUncertain` command automatically. The test-only SDK Consumer in `tests/system/src/bin/conversations_port_consumer.rs` exercises this sequence without a UI mount.

Conversations 1.3 adds `runtime.guide`, an ordinary query with request `{}` and a bounded `{markdown}` response. Declare it to retrieve complete guide metadata and read the Provider's recovery instructions through the same generic client. Its five existing operation shapes stay unchanged. The [Conversations Package reference](../packages/conversations-package/README.md) lists limits and the distinction between the page schema's 64-item ceiling and the Backend's 32-row cap. Adding this guide makes Conversations agent-facing: bound-Agent access is now default-denied even through declared Ports. Use `agent_contracts()` and `describe(PortAccess::Agent, ...)` for complete metadata after binding. Person-authored declared consumption remains supported. Conversations 1.4 adds `channel.create` and `message.around` without changing earlier operations; like every new Port, they start off for bound Agents until enabled one by one.

When successful opening must mean listening, use process 1.1 and the explicit
confirmed SDK methods: `CapabilityClient::subscribe_confirmed` or
`PortClientV3::{live_query_confirmed,subscribe_event_confirmed}`. The Host confirms
the Provider listener and its Consumer registration before returning success,
without consuming a first value. Existing methods remain enqueue-only. A legacy
1.0 Provider or an existing unconfirmed event upstream returns
`capability_version_unsupported`; do not silently downgrade. Rebuild older
Providers with the compatible SDK and declare 1.1 support. New generated manifests
allow 1.0–1.1, and the Host selects the highest common minor at admission and launch.
A Provider handler must register listeners and initialize change-filter baselines
before returning its `EventSubscription`. Ready proves setup, not durable history
or replay. See the [process reference](../contracts/package-process/v1/README.md#confirmed-stream-setup-11).

For local diagnosis, `PackageHost::observe_ports()` and `Package::observe_ports()` provide bounded receivers. Acquire the Host receiver before making calls. Match a Consumer process scope and `p:` ID to the Host's assigned Provider `h:` ID; a shared event upstream has multiple Consumer scopes. A slow receiver reports `Lagged` and does not block routing. Neither receiver carries payloads or proves a write committed. To log the Conversations Provider's SDK observations during development, start its Backend with `CLOUDLESS_CONVERSATIONS_PORT_DIAGNOSTICS=1`. The resulting structured lines go to the Host's private rotated stderr files under `packages/logs/`; normal operation emits no Port observations. These files are not an in-app diagnostics API. Do not copy Message text, actor identity, grants, keys, or records into your own diagnostics.

## Discover Ports as the local Person

Declare `cloudless.package-ports` 3.0 and use `ports_v3::PortClientV3::from_initialization`. Do not construct the major-2 client over a major-3 grant. `PortAccessV3::Person` requires an unbound Instance and current local Workspace Person; neither an Agent Package nor a model configuration is needed. The Host derives the Person and refuses actor, Workspace, and Provider selectors. Agent access still requires a binding and never falls back to Person.

Read one `available(Person, cursor)` page at a time, within your operation's budgets. Summaries identify the Provider separately from the contract, guide eligibility, current offered major, saved selected major, complete metadata digest, and an opaque route revision. An admitted guide-less Provider appears with `GuideEligibility::Missing` but cannot be enabled. Team callers see Team Providers only; Personal callers see both tiers. Graph-rejected Providers are not offered.

Keep `PortContractRef { access, contract, major, route_revision }` from the observed row. Use it for `describe`, `enable`, guide reads, and ordinary calls. `disable(access, contract)` needs no live Provider or revision. Person choices default empty and persist separately from Agent choices; an Agent choice never becomes Person permission. No capability grant or selector leaves the Package through this API.

Treat `port_catalog_changed` as a refusal, not permission to replay work. Metadata may be rediscovered within a bounded operation; never automatically retry a tool call. `port_actor_mode_invalid`, `person_not_current`, and `port_guide_required` explain Person refusals. A read-only external product must still deny commands and streams itself. Current tests cover initial Person queries, schemas, isolation, durable choices and compatibility; authority-transition and stream stress qualification is phase 2, not implied by this reference.

## Act as a Workspace Agent

A Workspace Agent is a Principal with a Core-custodied signing key and a Steward (ADR 0023). A Package acts as one through an Agent Binding: Installation-local Core state, keyed by Workspace and Package Identity, that names the one Agent this Package Instance acts as. Declare `cloudless.agent-binding` 1.0 and, to notice removals and renames, `cloudless.principals` 1.0. The [capability reference](../contracts/package-capabilities/v1/README.md) lists the methods `current`, `candidates`, `bind`, and `unbind`. The grant fixes your Package and Workspace, so a request never names a Package and you cannot read or change another Package's binding. `candidates` lists only the Agents this Installation stewards; `bind` on another Person's Agent fails with `agent_not_stewarded`, and `bind` on an unknown Principal fails with `agent_not_found`.

In Rust, build `capabilities::agent_binding::AgentBinding::from_initialization(activation.initialization(), activation.capabilities().clone())` and call `bind(principal_id)`. Once bound, two things change (ADRs 0030 and 0064). Guide-bearing contracts default to `port_not_enabled` even when declared; declaring a Port cannot bypass a disabled selection. Call `PortClient::agent_contracts()` to discover eligible guide-bearing contracts without starting Providers. Call `enable(contract, major)` to durably select a contract, then use `PortAccess::Agent` for commands, queries, live queries and events without individual `consumedPorts` entries. `disable(contract)` removes the selection, even if its Provider is missing. No-guide declared composition remains supported.

Agent discovery follows the same tiers. A Team Package that acts as an Agent never sees a Personal Provider: `agent_contracts()` does not list its contract, `describe` and `enable` fail with `port_unavailable`, and an Agent call fails with `port_not_enabled`. A Personal harness, such as the standalone Agent Package, discovers and can enable guide-bearing contracts from Team and Personal Providers.

Selections belong to your harness Package Identity and Workspace on this Installation, not to the bound Agent or Provider identity. They start empty and survive rebind, unbind, restart and reinstall under the same identities. Requests cannot select another scope or actor. An unbound Agent request refuses with `agent_not_bound`; it never uses Person authority. Repeating enable or disable is safe. A failed storage acknowledgement does not mean the selection stayed unchanged: reread discovery before deciding what to do next.

A summary's `major`, `minor`, description and metadata digest describe the current eligible offer. `enabledMajor` describes your saved choice, and `enabled` remains true even if that choice is unavailable. If a replacement offers major 2 while you saved major 1, discovery exposes the new metadata but reports `available:false`. Only explicit `enable(contract, 2)` changes the saved selection. A missing or nonconforming Provider leaves an unavailable retained row with no current metadata. A saved choice cannot rewrite an incompatible manifest declaration; use the appropriate access view and requested major.

Disable ends Agent-authorized live queries and events with `port_not_enabled`, including declared streams. Unbind or accepted Agent removal ends them with `agent_not_bound`; binding a different Agent uses `agent_binding_changed`. Repeating a bind to the same Agent can retain streams, but unbind followed by rebind always ends the old streams. Accepted bounded events may drain before the terminal; no new event is accepted after revocation. Other harnesses keep their subscriptions, even when they share the Agent and event upstream.

Provider suspend, exit, disposal or generation replacement ends affected streams with `provider_exited`. After recovery, reconnect explicitly and reconcile with fresh queries. Recovery does not revive old streams or replay commands. An already-authorized command keeps its original actor and certainty verdict. Disabling or rebinding does not prove that command failed; never automatically retry an uncertain command.

The [generic client](../tests/system/src/bin/generic_port_consumer.rs) is a test-only example with no Provider-specific adapter or `consumedPorts`. Its [system proof](../tests/system/tests/agent_port_discovery.rs) scripts Conversations through discovered schemas: explicit enablement, guide loading, subscribe-before-read, Agent-attributed posts, revision recovery after reconnect, revocation and restart retention. Run it with `cargo test -p cloudless-system-tests --test agent_port_discovery --locked`. It validates the complete reconstructed document and request/response values. Operation names and request values live in the test script, not in a Provider adapter.

Keep a selected contract's complete schemas, including `$defs`; do not turn events into callable request tools or mistake a query's event schema for a response schema. Load `runtime.guide` only after the Steward enables that contract. Subscribe before reading, retain acknowledged revision progress, and reconcile explicitly after reconnect. Never automatically retry an uncertain command.

The scripted proof does not qualify a model's schema dialect or tool quality. Rebuild the standalone harness with the current 2.0 declaration and canonical SDK sources, record its revision and vendor provenance, and qualify its own UI separately. The generated-project source remains `scripts/create-package.mjs`; do not patch an old generated SDK copy as if it were canonical. No current external build or Steward UI observation is implied by the repository tests or desktop bundle build.

- Every Port command and live query your Package makes carries `actor:{kind:"agent",principal,identity}` instead of the Person actor. The Host reads the binding at each dispatch; event subscriptions carry the Person. A Provider that accepts the Agent kind, such as Conversations 1.1 `message.post`, appends with that `principal`, so the record is signed with the Agent's key and every Installation attributes it to the Agent. A Provider that serves only Persons refuses the Agent kind with its own error code.
- Core signs a record-log 1.1 append that carries the Agent's `principal` for any Package Instance on this Installation, not only yours. The rule is: the Agent is a current Workspace Principal, its Steward's key group contains this Installation's key, and the Agent has at least one binding here. Anything else is `principal_not_bound`.

Core clears the binding when this Installation removes the Agent, and `current` answers `null` once the Agent is no longer current, including after a peer removes it. Re-read `current` on each `cloudless.principals` snapshot to notice removal and rename; the Agent's current name is also how Members address it. Bindings are never replicated, and no Shell control binds a Package. The optional standalone `team.cloudless.agent` Personal Package follows this pattern: Package-owned settings, a key file with mode `0600` in the Package Data Directory, and a mention-triggered reply loop over the Conversations Ports.

For a Provider, accept `ports::PortActor::Agent { principal, identity }` where your contract allows it and pass `principal` to `RecordLog::append_with_principal`; refuse the kind with your own code where it does not. Do not store bindings and do not select a signer from request content.

## Synchronize private data across one Person's Installations

Person scope is not the Personal Package admission tier. Declare `cloudless.synchronization.immutable-record-log` 1.2 and, for blobs, `cloudless.synchronization.blobs` 1.2. Both are additive (ADR 0063). Older grants keep their Workspace behavior and reject Person selectors. Never fall back to the Workspace API when a private handle cannot be obtained or a private operation is refused.

Create one scope for each independent root: generate and persist an opaque 16-byte token before `RecordLog::create_person_scope` (encode it as 32 lowercase hex characters), then save the returned `PersonScopeId` alongside your root. After an uncertain acknowledgment, use the exact same token on the same Installation; a different token or Installation starts a new creation. Core derives the owner; do not supply a Person, Workspace, or Agent selector. Creation works while the Workspace creator is offline. Workspace-scope first-key rules do not change.

Use `RecordLog::person_scope(id.clone())` for append/open/replay, and `Blobs::person_scope(id)` for put/retain/release/status/read and fetch preference in that same scope. Replay your blob descriptors from private records and bind retained fetches to their scope. Use a separate cursor per scope. Blob reads and status are passive; `content-views` cannot open Person blobs. To discover scopes on a new Installation, subscribe with `subscribe_person_scopes` and use bounded `list_person_scopes` pages. Pass the returned continuation unchanged. Initial and later `changed` notifications say to re-list, not that a key, replay prefix, or blob has arrived.

Non-owners do not receive private metadata or bytes, and Workspace traffic is unaffected. After a serving peer accepts removal it stops new disclosure; this is not erasure, key rotation, or protection against prior access, traffic analysis, or export by an authorized native Package. See the [1.2 contracts and limits](../contracts/package-capabilities/v1/README.md#person-scopes-record-log-and-blobs-12).

## Retain sealed file content

Declare `cloudless.synchronization.blobs` major 1, minor 1 for scoped imports, retention, transfer, status, reads and explicit fetch preference (ADR 0051). The [capability reference](../contracts/package-capabilities/v1/README.md#cloudlesssynchronizationblobs-11) defines the Workspace API and the additive 1.2 contract. Use SDK `capabilities::blobs::Blobs::from_initialization`; the grant fixes Workspace and Package Identity, never a caller Workspace, actor or Core path. Imports are relative to your Package Data Directory, regular files only, with size and SHA-256 checked.

Assign an opaque retention owner to each independently removable domain object or pending operation. Core atomically imports a verified file into its owner and replaces one owner's desired descriptor set on retain. Releasing an owner does not remove another owner's bytes. Persist desired state before reconciling Core ownership so a failed call conservatively retains extra content rather than deleting needed bytes.

Imports use the existing Content Key, never a Package-supplied key or a new key authority. Individual plaintext files are at most 16 MiB; range reads are at most 512 KiB. A missing or corrupt reuse-index candidate is not present. Retention can grow without a lifetime limit; temporary-space pressure refuses new work instead of pruning retained files. Removing the last local owner may make content unavailable elsewhere and does not promise secure erasure.

Core fetch intent survives restart. Missing content can be queued, fetching or unavailable after the current eligible-peer search; unavailable is not permanent loss. Offline peer observations do not erase demand, and a later authenticated connection wakes another pass. Storage/integrity/capacity failures are distinct. The largest envelope resumes over multiple 8 MiB sessions under the shared record/key/blob limits; temporary receiving files share the import cap. Releasing the last owner cancels demand without remote deletion. Queries and passive reads never create fetching or ownership. Use minor-1 `prefer_fetch(owner)` only for an already retained owner's explicit open, Restore or continuation. Retain with `fetch:true` stays background; no passive status/read/refresh/open_blobs request enables fetch. Persist/reconcile retention before preference. Removed sources require explicit Restore; do not silently reacquire on open or continuation. The empty acknowledgment is scheduling intent, not presence or replication. Minor 0 refuses preference; the SDK never falls back. Initial/coalesced invalidations mean bounded re-query (up to 256 descriptors), including after reconnect. Generations drain actual Core work even if the caller times out; reconcile desired ownership after an uncertain acknowledgment rather than assuming nothing happened.

For historical records, declare `cloudless.principals` minor 1 and call SDK `Principals::resolve_author` with up to 256 keys. Results preserve input order: resolved Principal ID/kind, unknown (retry after anchors arrive), or ambiguous (fail closed). Former Persons and Agents remain attributable; this grants no current append permission. Keep using current/lookup for the current roster.

## Show content in a nested frame

Use `cloudless.content-views` 1.0 to show web content your Package did not write, for example a set of HTML, CSS, script, image and media files that an Agent produced. The Host serves the files from your Package Data Directory and the Shell isolates them from your Package UI. Your Backend answers no request per file. The [capability reference](../contracts/package-capabilities/v1/README.md#cloudlesscontent-views-10) is normative for the request shape, path rules, bounds, error codes and media-type allowlist. ADR 0015 records the design.

Declare the family in the manifest:

```json
{ "identity": "cloudless.content-views", "major": 1, "minMinor": 0, "maxMinor": 0 }
```

The declaration is also your Package UI's only opt-in to nesting. The Host reports `nestedContent: true` on your UI mounts, and the Shell gives those mounts `frame-src cloudless-content:` in place of `frame-src 'none'`. No other frame policy changes. A Package that does not declare the family cannot frame content.

For verified Core content, negotiate content-views minor 1 and call `ContentViews::open_blobs` with `BlobContentFile {path,blob_id,sha256,size}` entries. It is owner-free and only accepts present content: request preference separately, wait via bounded blob status, then open. No persistent Host plaintext cache is created. File and blob views share the same token lifetime, close/read checks, media policy and 32-view cap. Native rendering qualification remains distinct from Host byte tests.

### Open a view and frame it

1. Store each file in your Package Data Directory, and keep its size and lowercase SHA-256.
2. Call `open` with the entry path and one `{path, sha256, size, source:{kind:"file", path}}` per file. `path` is the file's path inside the view. `source.path` is relative to your Package Data Directory.
3. Send the returned `url` to your Package UI and set it as a nested frame's `src`.
4. Call `close` with the returned `view` when nothing shows the view any more. `close` is idempotent.

In Rust, build `capabilities::content_views::ContentViews::from_initialization(activation.initialization(), activation.capabilities().clone())`; see the [Rust SDK](../crates/cloudless-package-sdk/README.md#semantic-capabilities).

A view holds 1 to 1,000 files, at most 16 MiB each and 64 MiB in total, with content paths of at most 128 bytes. The extension of each path chooses its media type from the allowlist, in lowercase only: `image.PNG` is refused. To refuse a file before you store it, with the verdict the Host would give, call `cloudless_package_contract::media_types` (`media_type_for_path`, `is_valid_content_path`, and the `MAX_CONTENT_*` constants).

Keep these rules in mind:

- Every `open` returns a new token and URL, even for the same files.
- The Host checks each file's size and SHA-256 on its first read. A file that changes after `open` is not served any more. To show changed files, open a new view.
- A process generation holds at most 32 open views. Opening a 33rd closes the least recently opened one, and every view closes when the generation ends. After a Backend restart, open the view again.
- An unknown or ended view, an unlisted path and a file that fails verification all return the same `404`.

### Nest the frame safely

Create the frame with `sandbox="allow-scripts"`, and set `sandbox` before `src`:

```ts
const frame = document.createElement("iframe");
frame.setAttribute("sandbox", "allow-scripts");
frame.setAttribute("referrerpolicy", "no-referrer");
frame.src = url;
```

The Shell's content policy carries the CSP directive `sandbox allow-scripts` on every response, so content keeps an opaque origin even without the attribute. Set the attribute anyway. Trust no message from the frame: install no `message` listener that acts on messages whose `source` is the content window. Content cannot reach your bridge, your DOM, the Shell or another Package.

Content can run inline scripts, script files, inline styles, stylesheets and WebAssembly. It cannot use `eval`, `new Function`, workers, plugins, forms or storage. A frame inside content cannot nest a further frame, because the content policy keeps `frame-src 'none'`. Subresources load only from `cloudless-content:`, `data:` and `blob:` URLs, and `fetch` reaches only `cloudless-content:`. The content policy does not yet control navigation or WebRTC, so content can reach the network. See Backlog #a8d1. Content frames, like Package UI Frames, can see `webkit.messageHandlers.ipc`; only the Tauri invoke key rejects their posts (ADR 0015).

The Exhibits Package (`packages/exhibits-package/`) follows this pattern. It reuses one frame across revisions and opens a new view when a newer revision arrives.

Exhibits Ports 1.3 adds local history without changing shipped 1.2 Ports. `draft.history` returns at most 64 summaries with `incarnation`, `head`, `earliestRevision` and `highWater`. Pass `nextBefore` as `before` to continue the same history prefix. `draft.revision.read` names an exact incarnation and revision and pages at most 256 files. These queries neither fetch nor publish content. `earliestRevision` is the earliest retained revision. Migration retains only the known manifest, and a Person can delete single earlier revisions on this Installation, so earlier revision numbers might be unavailable and the history can have gaps. After `exhibits.not_found` for a revision, re-read `draft.history`.

`draft.restore` requires `incarnation`, `sourceRevision`, `expectedRevision` and a fresh 32-hex `operationId`. It creates a new head and preserves intervening revisions. Retry an uncertain restore with exactly the same payload and actor; the receipt returns the original revision, including after deletion, without recreating a Draft. Changed-payload reuse fails with `exhibits.operation_conflict`. An old incarnation cannot address a recreated Draft. Legacy `draft.update` still has optional `expectedRevision`; even a successful no-op retains a revision.

Exhibits Ports 1.4 adds `draft.revision.delete`, the Port form of the UI request: it takes `exhibitId`, `incarnation`, an earlier `revision`, `expectedRevision` (the current head) and a fresh `operationId`, and binds its receipt to the Host-derived actor. It also adds the publication Ports described under shared history. No 1.3 Port changes.

The Backend UI contract also exposes history, exact revision read/open, restore and guarded `draft.delete`. The Person UI presents exact revision history, guarded restore, deletion of one earlier revision and confirmed full-history deletion. Deletion removes all local history, closes affected Content Views and preserves other Drafts and published content. Older views remain valid across ordinary updates. Unreferenced plaintext keeps its 24-hour grace and is collected at activation or hourly; failed cleanup is retried. Retained history can grow without bound. Neither deletion nor collection promises secure erasure or backup erasure.

Exhibits also starts eagerly to project shared Snapshot history without a UI mount. It requires record-log 1.1, principals 1.1, blobs 1.1 and content-views 1.1. Its sealed inbox and cursor commit before stream credit; shared titles/paths/manifests are rebuilt in memory through authenticated open, not stored as a second plaintext journal. Local Drafts remain plaintext and private.

`snapshot.list` pages at most 64 summaries and exposes each root, conflict, archive, locally-removed, historical-newest and default-visible flag. `nextBefore` binds the exact filters and projected `highWater`; a state change refuses continuation, so restart the query after `snapshots.changed` or reconnect. `snapshot.read` pages at most 256 files from an exact Snapshot Record ID, including archived or locally removed manifests. Neither query fetches or changes ownership. The UI-only `snapshot.preferences` persists Show archived locally; a list's `showArchived` overrides it for that query only. Historical attribution uses accepted Person/Agent anchors even after removal; Snapshot records require Persons, archive records accept either kind. Conflicting operation identities are quarantined, not mistaken for new deliberate actions.

Projection retains valid Snapshot owners and requests background fetch only at totals ≤8 MiB. It never calls `prefer_fetch`, never re-enables removed policy during replay, and retries failed reconciliation durably. Larger retained Snapshots have no projection-created fetch demand. Backend commands and Person workflow controls are implemented; native/manual qualification remains separate. `snapshot.publish` derives the local Person. Ports 1.4 also exposes it, with `snapshot.publication.status`, `snapshot.publication.pending` and `snapshot.publication.cancel`, to the Installation Person and bound Agents; an Agent's share is still signed and attributed as the Installation Person, because Snapshot records require a Person. It captures an exact immutable incarnation/revision with a caller operation ID, durable nonce/lineage and exact canonical bytes. Later Draft edits stay private. `snapshot.publication.pending` finds unresolved work by Exhibit ID after restart; status/cancel use its operation ID. Status exposes captured/ready/admitted/committed/complete/cancelled and a bounded error code when work fails. Only pre-admission work can cancel. Deletion refuses unresolved publication. A lost append reply stays unresolved until positive replay or fenced replacement with complete from-start replay/opening. Operation ownership protects imports until Snapshot ownership is reconciled. Completion means local commitment, not replication.

`snapshot.archive` is a Person/Agent Port command with a new operation ID for each deliberate boolean change; exact retries preserve bytes. `snapshot.continue` explicitly prefers a retained source and copies complete verified plaintext before committing a private Draft/revision. expectedRevision 0 without incarnation creates; guarded replacement preserves history. Archived sources are allowed. Renaming starts a new shared root and keeps local provenance; conflicted same-ID continuations must be renamed before sharing. Exact successful receipts cannot recreate a deleted Draft.

`snapshot.remove/restore` persist Installation-local policy with identified receipts. Removal closes only that Snapshot's views before owner release. Failed closure/release leaves safe over-retention and durable recovery. Owner reconciliation and foreground actions serialize; delayed retries cannot override newer policy. Restore reconciles retention before explicit prefer_fetch. UI-only `snapshot.open` also prefers a retained owner before verified open_blobs; it can return pending status without a URL. Passive `snapshot.status` reports ready, locallyRemoved and bounded aggregate state/reason counts; unavailable/no_peer is not failed/storage/integrity/capacity. No current holder is not permanent loss: durable demand can complete when a holder returns. Removed sources require explicit Restore before open/continuation. Archive does not release content or resolve root conflicts; all-archived roots have no default. Availability is not guaranteed by metadata or a scheduling acknowledgment. Backlog #a8d1 remains open.

### Person sharing workflow

The main Exhibits UI lists each Exhibit once. Expanding it shows its local revisions and the Snapshots shared to it, newest first by edit time; a revision this Installation shared is listed once, marked shared, with **Open the shared copy** for the blob-backed Snapshot. Independent first shares of one Exhibit ID appear as versions named by who shared them. The UI shows Member names from the principals capability (UI responses only; Port responses are unchanged), a short fingerprint for an unnamed Member, and never full signing keys or Snapshot IDs. Actions are icon buttons with accessible names. Current Draft viewing follows head changes; selecting an earlier revision pins that exact incarnation/revision until the latest revision is selected again. **Restore as latest revision** creates a new head without discarding intervening history. **Delete this revision** (UI-only `draft.revision.delete`) removes one earlier revision from this device; the latest revision is the Draft and cannot be deleted this way, and a shared copy stays with the team. Shared Snapshots record the revision's author-asserted edit time (Snapshot record kind 3) for ordering only. The expanded Exhibits and the selection survive remounts through the UI-only in-memory `view.state` and reset when the app closes. **Create Draft from share** continues a shared Snapshot into the same Exhibit. **Share this revision** captures precisely that selection, never all local history. Pending sharing survives remount, offers **Check again** and only pre-admission **Cancel sharing**, and blocks deletion/new sharing. A failed action's **Retry** preserves its payload and operation ID; selecting a new object never lets the old reply replace the new viewer.

Shared history keeps every concurrent result and conflicting root visible. **Default** identifies the newest unarchived Snapshot within that root, not a cross-root winner. Authors who left the Workspace show as "Former member", and a current Member without a name shows as `Person · <fingerprint>`. **Show archived** persists only on this Installation; hiding archived entries never closes a directly selected archived Snapshot. Archive/unarchive is shared and available to authorized Persons and bound Agents through Ports. Continuation from an archived retained source does not unarchive it. **Create Draft from share** continues into the same Exhibit, capturing an existing Draft's incarnation and head so its history is kept. To resolve a root conflict, use **Continue under a new name**: the typed name becomes the new Exhibit's title (UI-only `title` on `snapshot.continue`) and its ID is derived from it. A Draft already shared into a conflicting root cannot be shared again under the same Exhibit ID.

Removed sources show **Download to this device** before open/continuation, without silently requesting bytes. Download acknowledges scheduling, not presence; **Check availability** is passive, and selecting a Snapshot opens its content once it is available on this device. Unavailable current peers can recover when a holder returns; storage/integrity/capacity failure is different. Local Remove may leave identical bytes under other owners/read leases and never removes peer copies or local Draft plaintext. Full Draft deletion confirms loss of every local revision, preserves Snapshots/other Drafts, and keeps the 24-hour unreferenced-file grace. Retained history can grow without bound; neither action is secure erasure or backup erasure. Protected transfer does not close Backlog #a8d1's navigation/WebRTC disclosure risk.

Source-built native smoke fixtures exercise Person UI publication, blob-backed relative navigation/JS/WASM, media seek and isolation in disposable data only. Linux pure fixture tests do not establish WKWebView enforcement, peer receipt, inter-machine transport or Mac qualification; those remain explicit Verify observations.

## Capabilities and local data

Declare only the capabilities you call. Cloudless provides Workspace context, canonical membership with membership transitions and historical membership checks, Workspace Principals, the Agent Binding, content views, domain-separated signing, and the immutable record log for Package-defined synchronized records. Each is a capability **family** with a version: a Package declares a family and the versions it accepts, and the Host grants one. Grants bind one Package Identity, Workspace, Installation, and process generation. A Package cannot substitute another Workspace, Package or actor; only synchronization 1.2 can explicitly select an accessible Person scope. Private keys, Core database handles, Core types, raw secret bytes, and Iroh handles never cross this interface.

The `initialize` frame grants an absolute Package Data Directory, which the SDK gives an activation hook as `Activation::data_directory()`. Your Backend owns that directory's files, schema, and migration policy. The directory remains bound to Installation, Workspace, and Package Identity across Package source changes, versions, process generations, disposal, and application restarts. Cloudless does not inspect, migrate, back up, or delete Package-owned data.

## What can change under you

Three things cross the Package boundary, and each carries its own version.

| Line | Version today | What it covers |
|---|---|---|
| Package Process Protocol | 1.0–1.1 | the frame set, the lifecycle operations, the `initialize` handshake |
| Semantic Capability family | one per family, for example the record log's | that family's request and event shapes, bounds, vocabularies, and error codes |
| Package UI bridge | `uiHostVersion` 4 | the mount contract your `mount(context)` is given. Version 4 adds actual `package.tier` and optional `links`; version 3 added optional `context.navigation.openSettings()`; version 2 added `context.view`. Earlier UIs keep working |

A capability is negotiated at activation: you declare a family and the versions of it you accept, the Host offers a major and a range of minors, and the highest minor both accept is granted. Within a major, a minor only adds — new optional request fields, new event kinds you may ignore, wider bounds. Nothing is removed or narrowed, and a value added to a closed vocabulary such as the record log's `availability` states is a new major, not a minor, so your Package never has to interpret a state it does not know.

A capability family the Host does not provide is an unavailable capability, not a version error. A **new** family — document-oriented synchronization, say — is added beside the existing ones. It changes no existing family, no lifecycle operation, no protocol version, and no UI contract, so a Package that does not declare it is unaffected.

When a breaking change eventually lands, it comes with a deprecation window: the Host supports the previous major alongside the new one for one release cycle, the Package Catalog reports which Packages still use a superseded major, and these docs and `npm run validate` warn you before the Host refuses. Package-ports 2.0 and 3.0 now coexist (ADR 0064), with no removal scheduled in this workstream. Supported major-2 declarations produce the nonfatal `capability.superseded_major` author warning, also shown on the generic Package page. Existing 2.0 consumers need no rebuild; major-1 consumers still fail negotiation without a compatibility dispatcher (ADR 0064). Warnings never enter process grants or major-2 responses. Other seams retain ADR 0018's intended policy. An additive mount-contract change, such as `context.view` in version 2, raises `uiHostVersion` without a window, and this table says what each version adds. See ADR 0018.

## Trust limits

A Package Backend is trusted native code. It has the current user's ambient filesystem, network, and process authority. Process supervision handles ordinary exits, deadlines, graceful shutdown, and conservative orphan cleanup. It is not a sandbox and does not contain hostile code or deliberately evasive descendants.

A Package UI runs in a sandboxed frame with an opaque origin, so it reaches neither the Shell's DOM nor any Tauri command, and it has no storage and no network. Frame isolation separates realms, DOM, storage, and Tauri access; it does not separate threads, so a Package UI that blocks its thread freezes the Shell, and it places no limit on what the Package Backend can do. Review both Backend and UI code before trusting a Package.

The sandbox also forbids submitting forms, and the frame's policy blocks it again. Forms still work as an interface: the frame delivers one `submit` event when a submit button is pressed, when Enter in a field presses that button, or when you call `requestSubmit()`, and nothing is ever sent. Give each form a submit button and handle its `submit` event. This is the same on every platform.

## Bundled and local Package Source kinds

`packages/backlog-package/` is checked-in Backlog source. The application builder turns it into the bundled `team.cloudless.backlog` Package Directory under `packages/team.cloudless.backlog/`. A generated learner project such as `team.cloudless.emojart` remains installation-local: you install it from the Shell, which writes the owner-only registration file. Package Source values `bundled` and `local` remain canonical technical source data; the Shell presents them as `Team` and `Personal`. `Team` and `Personal` are UI aliases, not trust verdicts, and do not define registration scope or imply Workspace enablement, synchronization, sharing, networking, or collaboration.

## Local development loop

1. Run `npm run validate` after every contract or manifest change.
2. Build the final Backend executable, ESM entrypoint, declared assets, and UI contract in the Package repository.
3. Assemble the Package Directory and write final sizes and SHA-256 digests into `cloudless.package.json`. `npm run build` does both and validates the result.
4. Install the Package Directory from the Shell: open Workspace settings with the toolbar gear, then on the **Packages** tab select **+** (**Add Personal Package**), choose the folder, check the preview, and select **Trust and install**. It starts without a restart. [Local Package registration](local-package-registration.md) describes the flow, the Package page, and the hand-written registration file.
5. Confirm the Package UI's display-safe readiness labels and exercise requests, subscriptions, restart, and data continuity. The Package page offers **Restart**, **Pause**, and **Resume**, and a **Configuration** tab with runnable settings or management/status. The **Packages** tab of Workspace settings offers Recover Backend and Dispose only for a Package Instance that needs recovery. Use development logs for protocol diagnostics rather than adding identifiers, trust enums, lifecycle enums, or process generations to normal Package UI.
6. Rebuild in place when needed, then select **Reload** on the Package page. Reload admits the new bytes in every Workspace and keeps the Package Data Directory. There is no source watch: Cloudless admits new bytes only when you reload or restart it.

## Promotion to application distribution

Promotion changes distribution metadata, not Package-owned code or contracts. Give the release Package Directory to an application maintainer. The maintainer adds one reviewed entry (source directory and Cargo Backend package) to `packages/bundled-packages.json`, the single list of bundled Packages, and runs `node scripts/bundled-packages.mjs --write` to regenerate the matching Tauri resource and external-binary configuration; `npm test` fails if they diverge. The builder remains the only writer of `packages/application-packages.v1.json`; it stages and verifies every declared byte, size, and digest. Package authors do not edit that generated index or copy Tauri resources by hand. Run `npm run build:application-packages`, then remove the local registration (**Remove** or **Remove override** on the Package page) and restart Cloudless to confirm the bundled source uses the same Package Data Directory.

Signing and notarization, Gatekeeper remediation, other operating systems, remote Package fetching, Package updates, source watching, enablement policy, and synchronization engines remain outside the current delivery claims.
