# Stable releases and application update recovery

For a local preview and a short testing sequence, start with [Test application updates before a release](test-application-updates.md).

## Status and boundaries

**Released; the auto-update workstream closed by Don's acceptance on 2026-11-02.** Stable `v0.1.0`, `v0.1.1` and `v0.1.2` are published. The [v0.1.2 workflow](https://github.com/don-smith/cloudless/actions/runs/41496653240) passed full native checks, production signing, complete artifact qualification and authenticated publication. The anonymous feed and installed bundle independently report `0.1.2`. Don reports successful installed updates from `0.1.0` to `0.1.1`, then to `0.1.2` through Check again, download and Restart now; he accepts the new footer updater interface.

Releases up to `v0.2.0` predate the rename to Cloudless (see History in the README). The first Cloudless release is `v0.3.0`: a clean break, signed with the same updater key. An installed pre-rename `v0.2.0` reaches this repository's feed through GitHub's redirect, but the `v0.3.0` asset URLs fail its path check, so it reports an update error and changes nothing. Install `v0.3.0` from its DMG instead.

This closes the controlled single-user delivery outcome, not every broader qualification gate below or a new whole-range formal Verify. Backup restoration, exact Identity/argument/process-group continuity, complete persisted-content comparison and all-Backend health were not independently audited. The ordinary local bundle rebuild/smoke was deferred, not passed. Don/maintainer owns these follow-ups and signing-key custody. The earlier Host deadline finding and later Documents `StaleMount` remain unresolved, separate from the successful releases. Fixtures, app/DMG builds and `CI=true` (Finder cosmetics only) do not establish unobserved Gatekeeper or continuity checks. Failed checks must not be bypassed, and probe/disposable-key artifacts must not be published.

Source, Actions, releases and metadata use **one public repository**, `don-smith/cloudless`. Discovery is anonymous at `https://github.com/don-smith/cloudless/releases/latest/download/latest.json`; application URLs are pinned to `releases/download/vX.Y.Z/`. No client login, PAT or embedded credentials are required. Ordinary local use remains available offline. The first updater-enabled release must be installed manually; old binaries cannot acquire an updater remotely.

The stable workflow builds native Apple Silicon macOS and an x86_64 Linux AppImage on Ubuntu 24.04. Use one version and one tag for both. Ubuntu 24.04 and Arch-based desktops are the initial Linux qualification targets; a green build alone is not installed-update evidence. Updater cryptographic signatures authenticate both bytes and version. macOS **ad-hoc signing** is not Developer ID signing or notarization; those, other targets, native menus/tray, per-Package updates and one-hour adoption remain deferred. No TUF freeze protection, threshold signing, automatic key revocation, transactional rollback or generic unsaved Package UI draft flushing is promised.

## Maintainer setup — separate deployment approval required

1. Review source **and repository history** for public disclosure, including old secrets/private material, before making the existing repository public. This tooling is not a disclosure audit and never changes repository settings.
2. Protect `main`: require the `checks` job (it passes only when the full suite passed on macOS and Linux), review/integration policy and prevent force pushes/deletion. Stable tag source must be reachable from protected `main`. Establish tag rulesets targeting `v*` that prevent tag updates/deletion, restrict creation to authorized maintainers, and have no routine bypass. Do not move a failed tag: correct source with a newer version.
3. Create protected environment **`release`**, restrict deployment refs to stable release tags, require maintainer approval, and review environment bypass/admin policy. Don explicitly selects a solo-maintainer exception for initial releases: `don-smith` reviews and approves his own release runs. Keep administrator deployment bypass disabled. A separate approver and prevention of self-approval remain the preferred multi-maintainer setup. Both signed-build and publish require approval. Use repository-scoped `GITHUB_TOKEN`; restrict Actions defaults to read-only. Do not grant untrusted PRs signing secrets or write tokens. No `pull_request_target` source execution is used.
4. After approval, generate the production updater key using the pinned CLI's `npm run tauri signer generate -- --help` and its encrypted-key/password options in a private offline location, **not** in source or a shared build output. Maintain an encrypted offline backup and prove recovery privately. Never paste keys/passwords into logs, release assets, workstream evidence, or chat. This implementation did not generate or authorize a production key.
5. Store the encrypted key as environment secret `TAURI_SIGNING_PRIVATE_KEY` and password as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Set environment variable `CLOUDLESS_UPDATER_PUBLIC_KEY` to the reviewed public-key text (not a path). All shipped versions must retain this trust root; compare it independently before approving a build. Only the signing step receives private inputs. The public-key overlay is temporary and only the public key compiles into the app; there is no runtime trust-root override.
6. Review the exact action commits in the workflows for current advisories/availability before first production enablement. The repository uses JSON-subset YAML so contract tests parse the **actual workflow structure**, not a parallel policy. Checkout/setup-node use Node 24 action runtimes; artifact actions use Node 20 independently of the application Node pin. GitHub's `macos-15` image floats: every job records image version, OS, Xcode/SDK, Node/npm and Rust, and asserts native ARM. The Linux job records Ubuntu image metadata and the WebKitGTK build version. Do not claim a fixed image digest.

### Job permissions and transfers

| Job | Permission | Environment / secrets |
|---|---|---|
| PR and `ci/**` `suite` legs, `checks` | `contents: read` (`checks`: none) | full suite on macOS and Linux; no environment or signing secrets |
| main `proof-audit` | `contents: read`, `actions: read`, `pull-requests: read` | runs `cli.mjs proof` for the pushed commit; no tests |
| main `cache-warm` | `contents: read` | builds Rust dependencies into the cache on both OSes; no tests |
| stable checks | `contents: read`, `actions: read`, `pull-requests: read` | read-only preflight with release proof; build/default bundle + disposable artifact qualification; no tests |
| linux-build | `contents: read`, `actions: read`, `pull-requests: read` | Ubuntu 24.04 x86_64; production public key only, disposable signing key for qualification |
| signed-build (needs checks and linux-build) | `contents: read`, `actions: read`, `pull-requests: read` | protected `release`; private key/password **only** in Build and sign step |
| publish (needs checks + signed-build) | `contents: write`, `actions: read`, `pull-requests: read` | protected `release`; **no signing secrets**; public key and same-repository token only |

Every release job runs `preflight`, which reads workflow runs and jobs and the PRs associated with a commit for the release proof; that is the only use of `actions: read` and `pull-requests: read`.

Checkout always uses event SHA with `persist-credentials: false`. The release workflow uses no build cache; only the PR `suite` legs and main's `cache-warm` use the pinned Rust dependency cache. Linux transfers the exact AppImage and a receipt containing its SHA-256, source revision and the fingerprint of the updater public-key packet read from the built client. The Mac signing job compares that fingerprint with the reviewed signing configuration and checks the same-run Linux receipt and signs the image with the existing key and release version, without executing the image. The signed build uploads exactly six public files plus `qualification.json`; no signing files, runtime data, logs, executables, arbitrary `target/` directory or cache is transferred. Download uses only the named artifact from the **same workflow run**, not a supplied run ID or fork. Publisher rebuilds the pinned native verifier and Package validator from that same trusted checkout, never trusting an uploaded executable.

Publish uses one cross-version concurrency group, `cloudless-stable-publication`, with `cancel-in-progress: false`. GitHub can replace a pending run; concurrency is not a guaranteed queue. Rerun a dropped run if still needed; delayed/backfill versions fail the strict increasing-version check. Manual maintainers must not race or bypass this policy by changing tags/drafts/assets outside the workflow.

## Validation cadence

The full suite runs once, on the pull request. Main and the release do not run it again: they check that the exact tree already passed.

- During development, run focused checks for the change (`AGENTS.md` lists them), or `npm run check:fast` (formatting, source guards, lint, typechecks, release-tool tests and UI workspace tests; it does not compile or test Rust). Run `npm run check` for the full suite. See Checks in the README.
- **Pull requests** run `npm run check` on `macos-15` and `ubuntu-24.04` (the `suite (macos-15)` and `suite (ubuntu-24.04)` jobs), checked out at the PR head commit. The `checks` job always runs after them and passes only when both legs pass. Branch protection requires `checks`. A new push to the PR cancels the run in progress.
- **Pushes to `ci/<name>`** run the same `suite` legs and `checks`. Use this to prove an exact commit that has no PR run, then delete the branch. This is not a publication route.
- **Pushes to `main`** run no tests. `proof-audit` runs `node scripts/release/cli.mjs proof` for the pushed commit, and `cache-warm` builds the Rust dependencies into the cache on both OSes. Each `main` push gets its own run, so `proof-audit` runs for every commit; only `cache-warm` waits for the previous push's warm.
- **A stable tag** runs no tests and uses no cache. Every release job's `preflight` proves the tag's tree first and refuses the release without proof. The release `checks` job runs `npm ci`, `npm run build` and `cargo build --workspace --locked`, then the default bundle build and disposable signed-artifact qualification. Production signing, same-run artifact transfers, authenticated readback and separate publication approval are unchanged.

### Release proof

A tree is releasable when GitHub's own workflow-run and job records show that it passed the full suite (ADR 0058). Check whether a commit is releasable before you tag it:

```sh
node scripts/release/cli.mjs proof --sha <sha>
```

The command is read-only. It uses `GITHUB_TOKEN`, or `gh auth token` when that is not set, and needs no native toolchain or clean checkout. It prints the proving run and any earlier failed attempts and exits 0, or prints the reason and exits 1. `preflight` applies the same rules.

The rules:

- **Tree-bound.** The candidates are the commit, its parents, and the head commits of same-repository PRs into `main` that GitHub associates with the commit. Only candidates with exactly the commit's tree count. A squash or merge commit is therefore proven by its PR head's run when the trees match.
- **Same repository.** The run must be a `.github/workflows/checks.yml` run whose repository and head repository are `don-smith/cloudless`. Fork heads and fork runs never count.
- **Event.** The run's event must be `pull_request` or `push`. `workflow_dispatch` and others do not count.
- **Latest attempt passing.** The run's latest attempt must have concluded `success`, with `suite (macos-15)`, `suite (ubuntu-24.04)` and `checks` each `success`. A skipped job counts as a failure. Check-runs, commit statuses and artifacts are not evidence.
- **Earlier failures are reported.** A re-run that passed is accepted, and every earlier failed attempt on the same tree is printed with its failed jobs. Read them before you approve the release.

### Gate before tagging

Do not tag until the `proof-audit` job is green for the exact `main` commit you will tag. It uses the same code path and token permissions (`contents: read`, `actions: read`, `pull-requests: read`) as release `preflight`. A failing preflight burns an immutable tag, so a red or missing `proof-audit` must be fixed first. If a commit has no `proof-audit` result, run `node scripts/release/cli.mjs proof --sha <sha>` locally or re-run the workflow. The first `main` push after the run-once CI change is the gate for the next release (v0.3.2).

### Recover a missing proof

If `proof` refuses a commit:

- When the PR run failed and the failure was not caused by the change, re-run that PR run. A passing later attempt is accepted, and the earlier failure is reported.
- When no qualifying run exists for the tree (for example, a commit pushed to `main` directly, or a run that predates the `suite` legs), push that exact commit to a `ci/<name>` branch, wait for `checks` to pass, run `proof` again, then delete the branch.
- Never move or recreate a tag to work around a refusal. Fix forward with a higher version.

## Prepare and qualify a release

Use exact **Rust 1.99.1**, **Node 24.20.0**, committed lockfiles and native `aarch64-apple-darwin`. Prefer latest compatible tooling deliberately, with actual checks; discuss concrete breakage rather than silently retreat or blanket-refresh dependencies.

Before changing versions or starting another build, inspect `target/release/distribution`. Qualification intentionally rejects a prior version's DMG as an unexpected asset. Preserve the previous version's outputs in a new private archive directory **outside** the distribution directory. For a completed `v0.1.0` qualification, archive only these explicitly named files:

```sh
mkdir -m 700 /private/path/cloudless-v0.1.0-distribution &&
  mv -i target/release/distribution/Cloudless_0.1.0_aarch64.dmg \
    target/release/distribution/Cloudless.app.tar.gz \
    target/release/distribution/Cloudless.app.tar.gz.sig \
    target/release/distribution/latest.json \
    target/release/distribution/qualification.json \
    /private/path/cloudless-v0.1.0-distribution/
```

Use the actual prior version and a new archive path; if an earlier attempt was incomplete, explicitly name only the known files present. Stop and investigate any other entries rather than deleting them or bypassing the qualifier's allowlist. Confirm the named files are preserved in the archive and distribution is ready for the new version before proceeding. Do not use wildcards, recursive cleanup, or place signing material in either asset directory.

For Linux end-user verification, download `Cloudless_X.Y.Z_amd64.AppImage` from the [stable release assets](https://github.com/don-smith/cloudless/releases/latest), mark it executable, and keep it in a writable directory. Launch it with a disposable `--data-dir`, create a Workspace and a Backlog item, close and reopen it. For an installed A→B test, leave the image at the same path, choose **Restart now** when B is ready, then verify the version and the same Backlog item. Do not point a test at a production Workspace.

Linux checks the installation identity at startup and again before replacement. The [pinned AppImage runtime](../scripts/release/appimage-runtime/README.md) reports two open descriptors: its backing image and its mount root. The desktop checks both against the running mount and the writable installation file through `/proc`. An extracted application, a different copy of the image, or an unreadable descriptor leaves managed updates disabled. This check does not need the newer `fuse_connection` kernel field.

For the Linux build half, run `npm ci` and `node scripts/release/linux-image.mjs` on the pinned Ubuntu toolchain with the workflow’s system dependencies and Docker Buildx. If the builder cannot run Docker, set `CLOUDLESS_APPIMAGE_RUNTIME` to an exact copy of the [reviewed runtime](../scripts/release/appimage-runtime/README.md). Both paths enforce the same SHA-256 pin. Do not supply a production private key. The script builds an AppImage, installs signed bytes into a temporary fixture with the official updater, and checks the four final Package trees and Backend handshakes. CI also launches, closes, and reopens a copy under Xvfb. This checks startup and normal closure, not Package UI rendering or a public-feed A→B upgrade. The protected run embeds the reviewed production public key. `scripts/release/appimage-tools.mjs` verifies the SHA-256 of AppRun, linuxdeploy, the output plugin, and the AppImage runtime in a fresh build cache. If an upstream asset changes, review the new tool before updating its pin; do not skip verification. For a local Mac-only fixture use the commands below; they are not a mandatory duplicate of the hosted release gate before every PR. For ordinary development, use focused checks or `npm run check:fast` instead. The hosted full suite runs on the PR, and the release proves it.

```sh
node scripts/release/version.mjs set 0.1.1
node scripts/release/version.mjs check --tag v0.1.1
npm run check
cargo build --workspace --locked
CI=true npm run tauri build -- --bundles app,dmg
# Local disposable key, private temporary generation/output, removed even on failure:
CI=true node scripts/release/build.mjs --disposable --public-key-out /private/path/disposable-public-key.txt
```

The disposable wrapper builds the normal production configuration and qualifies the actual DMG/archive/signature and every Package. It retains only the public key at the supplied path. Never distribute this temporary trust root as production. The default local bundle is update-Disabled; the release configuration explicitly enables production policy and ad-hoc signing. Missing/malformed public-key configuration fails non-debug production builds. Do not re-sign or edit the final app: Backend signing occurs **before** Package digests are generated. No stripping/signature repair is allowed.

Commit the deliberate desktop-only version change through the normal approved source integration process. Independent Package versions must not change. On clean source, revalidate/requalify artifacts so `qualification.json` has the exact committed `sourceSha` and `workingTreeDirty: false`:

```sh
npm run verify:release-artifacts -- --directory target/release/distribution --tag v0.1.1 --public-key /private/path/disposable-public-key.txt
```

No local command above publishes. The qualifier accepts only `target/release/distribution`; `--collect` collects the exact build outputs and generates metadata, and optional `--notes FILE` permits at most 4 KiB of plain text. Without `--collect`, existing bytes are qualified again. For either invocation with `--with-linux`, retain `target/release/linux-distribution/linux-qualification.json`; qualification compares the distributed AppImage itself with the native receipt. The hosted publisher instead checks the authenticated same-run combined record during readback. It checks every Package/Backend, signatures, hashes/modes/ARM, manifest/version/identifier, safely extracted archive and readonly mounted DMG whole-tree correspondence. The pinned official updater verifies both macOS target entries and the signed announced version. Nonzero checks are fatal.

Public assets are exactly:

- `Cloudless_X.Y.Z_aarch64.dmg`
- `Cloudless.app.tar.gz`
- `Cloudless.app.tar.gz.sig` (complete signature text)
- `Cloudless_X.Y.Z_amd64.AppImage`
- `Cloudless_X.Y.Z_amd64.AppImage.sig`
- `latest.json`: `darwin-aarch64` and `darwin-aarch64-app` still point to the original Mac archive. `linux-x86_64` and `linux-x86_64-appimage` point to the AppImage and its own signature. Existing Mac clients ignore the additional keys.

`qualification.json` is a **CI-only** same-run source/digest record, never a public release asset. Signing files, logs and runtime data are forbidden in the distribution directory.

### Read-only validation / local fixture dry-run

```sh
node scripts/release/cli.mjs --help
npm run release:publish -- --tag v0.1.1 --public-key /private/path/public-key.txt --dry-run --fixture /private/path/github-fixture.json
```

Publication dry-runs require the complete combined distribution from `--collect --with-linux`, not a Mac-only disposable fixture.

The fixture is bounded JSON with fields `event` (`name: "push"`, `repository: "don-smith/cloudless"`, `ref: "refs/tags/v0.1.1"`, exact commit `sha`, `deleted: false`), `repository` (`full_name`, `private: false`, `visibility: "public"`, `fork: false`), `main` (`protected: true`), `tagSha` (same commit), `ancestor: true`, `releases` (GitHub-shaped release history; `[]` for first release), and the release proof records:

- `commits`: `{ "<sha>": { "tree": "<tree sha>", "parents": ["<sha>"] } }` for the tagged commit and every parent or PR head it names. A unique SHA prefix finds an entry.
- `pulls`: `{ "<sha>": [PR] }`, GitHub-shaped PRs for a commit (`number`, `base.ref`, `base.repo.full_name`, `head.sha`, `head.repo.full_name`).
- `runs`: `{ "<sha>": [run] }`, `checks.yml` workflow runs by head SHA (`id`, `path`, `event`, `head_sha`, `run_attempt`, `status`, `conclusion`, `repository.full_name`, `head_repository.full_name`).
- `jobs`: `{ "<runId>/<attempt>": [job] }`, the jobs of each run attempt (`name`, `status`, `conclusion`).

This adapter is structurally read-only. For `publish` it is allowed **only** with `--dry-run`; `node scripts/release/cli.mjs proof --sha <sha> --fixture FILE` reads the same four proof fields, so you can check a fixture's proof on its own. It still requires clean source, exact record/digests and real native qualification of actual local files. It does not prove real GitHub protections, API access or hosting. Dirty-source records fail even in dry-run.

Without `--fixture`, dry-run reads the real CI event file/environment and `GITHUB_TOKEN`; it makes no GitHub mutations. `node scripts/release/cli.mjs preflight --tag vX.Y.Z` uses the same read-only policy before secrets/build. Only canonical stable tag pushes in the exact public non-fork repository, resolved to the clean checkout SHA with version agreement and protected-main ancestry, are accepted. `workflow_dispatch`, PR and fork events are not publication routes.

After separate integration/tag/publication approval, use the reviewed version/source on protected main, check it, create `git tag vX.Y.Z <approved-source-SHA>` and push only that tag. Those remote operations are **not authorized by this runbook alone**. Approve environment jobs only after inspecting source, checks, key identity and prerequisite manual evidence. The workflow invokes `npm run release:publish -- --tag "$TAG" --public-key "$RUNNER_TEMP/cloudless-public-key.txt"`; do not supply an arbitrary destination or use a PAT.

## Draft failures, reruns and immutable publication

A draft records exact `target_commitish` and public `Source-SHA` provenance. A same-SHA rerun may delete/replace **draft** assets, then uploads only the six files and downloads every byte with CI authentication. Digest, metadata, complete bundle/Package qualification and official signature verification must pass on the downloaded archive. The CI token is never forwarded to release storage redirect hosts. Missing/extra files, bad digests/signatures, wrong SHA or public destination fail closed.

Immediately before publication, the job rechecks resolved tag/SHA, protected-main ancestry, required asset identities/sizes, and **all paginated published non-draft/non-prerelease canonical stable versions**. The candidate must exceed their greatest version. Empty history is allowed. Publishing `draft: false`, `prerelease: false`, `make_latest: "true"` is the **final mutation**; nothing uploads or rewrites metadata afterward.

- Upload/readback/verifier failure leaves an unadvertised draft and previous latest unchanged. Inspect evidence; correct the defect rather than retry until green. Same-source transient draft failure may be deliberately rerun.
- Wrong-source drafts fail; investigate, do not rewrite provenance to force acceptance.
- Published assets/metadata are immutable by workflow policy. Same tag with different bytes/SHA cannot overwrite. Use a strictly higher version for corrections, never backfill or downgrade latest.
- If the final response was lost, a rerun reads and fully qualifies matching already-published bytes and returns `already-published` **without mutations**. Newer releases do not make an exact response-loss recognition overwrite anything.
- On key loss, recover the encrypted backup privately. Without it, old trust roots cannot accept a newly signed key. A planned trust-root transition needs an old-key-authenticated release when possible and separate review. On compromise, halt publication, protect/rotate CI credentials and investigate; manual reinstall from a separately authenticated new trust root may be necessary. No automatic revocation or compromise recovery is promised.

## Manual bootstrap, terminal recovery and A→B qualification

**Record each gate separately.** Don reports the local preview and packaged update-probe completed on 2026-11-01. The subsequent ordinary local bundle rebuild/smoke is deferred by his decision to proceed to controlled hosted release and installation testing. Remaining release-style, hosted, Gatekeeper and installed A→B observations are pending, not inferred from the probe. Local green is not AC2 public publication or AC7 installed continuity. Do not delete an existing data directory to repair an update; use FileVault and encrypted backups. Before testing with an existing Installation, make and privately verify an encrypted backup. Evidence must not include identity values, invitations, database dumps, user paths or keys.

1. **H1, Don:** Run `npm run verify:packaged-app` from an Accessibility-authorized terminal on final ordinary and release-style bundles. Record every bundled Backend launch and graceful process-group exit. Build/run the disposable Ready-state isolation probe exactly as README describes (`--features ui-isolation-probe --config src-tauri/tauri.probe.conf.json`, then `npm run verify:packaged-app -- --update-probe`); require all four Package-origin update attempts rejected with zero handler entry and positive main control. Observe keyboard access, Later/retained affordance, Updating/recovery layout. Probe/default Disabled fixtures alone are not real WKWebView evidence. Rebuild ordinary artifacts afterward.
2. **H2, maintainer/Don after setup and separate deployment approval:** Exercise a nonsecret PR/fork path and inspect actual permission/secret isolation. Deliberately approve trusted stable-tag build/publish. Confirm anonymous feed, DMG/archive/signature, exact source/target/version, stable/latest status and version-pinned URLs. A failed draft must leave previous latest unchanged. Do not corrupt an advertised release to test failure. Controlled qualification publication is necessary for the following real public-feed test, not proof already obtained.
3. **H3, Don:** With two strictly increasing approved public versions A and B under the same production trust root, download A's DMG, open it, copy `Cloudless.app` to a writable installed location and launch **the copy**, not the mounted DMG or a translocated app. Record actual Gatekeeper/quarantine behavior; ad-hoc signatures do not eliminate it. Do not disable system protections globally. Use disposable private data and encrypted backup, never a valuable Installation.
4. Persist a Workspace and representative content in Reference/Conversations and Documents where supported. Compare identity/Workspaces/content locally without dumping values. Run the scenario once with default data selection and again with an explicit absolute `--data-dir`. Record old app digest and all Backend PIDs/process groups.
5. Publish B only with approval. In A, observe launch acquisition plus one actual due periodic/resume check (six-hour policy; unobserved intervals are not passes). Ready follows verification, not a progress callback. Choose Later; keep using Workspace/Package controls, retain a ready affordance, and verify unchanged bundle digest/no restart. Quit and relaunch once: pending bytes are session-only and must verify again.
6. Choose Restart now, knowing unsaved UI-only edits may be discarded. Observe frames removed and Updating rendered **before** terminal work. Require old app/Backend groups gone, B relaunched with original args/data selection, identical Installation Identity/Workspaces/persisted Package content and fresh healthy Backends. Reopen B and verify persisted content again. Known unrelated Documents deltas remain separate, not relabeled as updater passes.
7. Launch offline: normal use must work and background failures stay nonmodal. On a disposable read-only/unwritable location, require Disabled or honest terminal recovery, never success. Deterministic failure tests are not permission observations.

Before consent, offline/host/transfer/signature failures leave the running app usable; Check again is coalesced/rate-limited. After consent, cleanup uncertainty/timeout or installation failure cannot return to Running. Use recovery Quit only when owned cleanup/install settles; do not retry installation in place. If a preserved old-bundle location is shown, inspect it locally without logging paths. On macOS, copy Cloudless from the official release DMG to a writable installed location. On Linux, download the official x86_64 AppImage, mark it executable and replace the installed file while Cloudless is closed. Keep the existing data directory on either platform. If replacement succeeded but relaunch failed, manually open the installed app with the original `--data-dir` selection. There is no promised automatic rollback. Escalate any data/process/isolation failure before general distribution or passing Verify.
