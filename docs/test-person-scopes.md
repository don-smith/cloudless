# Verify Person-scoped Package data

Don owns M1 and M2. Use named, disposable, private profiles only. Record platform,
exact revisions and observed outcomes, not IDs, invitation material, keys, data
paths, private content or raw command output. The fixture is not bundled or published.

## Builds and local operator

Use Rust 1.99.1 and Node 24.20.0. For M2 the **baseline** is exactly
`2c37578fa3714c3f158a05397cf96dc86cf74e80` (PR #38); the **candidate** is the exact
full Phase 4 commit in the Implement checkpoint handed to Verify. For M1 all
profiles use that candidate. Record `git rev-parse HEAD` in each clean checkout
before building. Never open a migrated candidate directory with the baseline.

Use separate revision-matched packaged desktop builds, or the [debug build and
frontend instructions in the README](../README.md#development). Debug binaries
for different revisions both expect port 1420; do not run one against the other's
assets. Use separate packaged builds for simultaneous mixed-desktop observation,
or run one revision through its headless build and the other through its matching
native desktop. For the local operator, build the matching native headless
application in each checkout ([headless setup](headless/README.md#build-one-native-application)):

```sh
npm ci
# TARGET is aarch64-apple-darwin or x86_64-unknown-linux-gnu for the native host.
npm run build:app -- --app headless --target "$TARGET"
APP="$PWD/target/cloudless-applications/headless/$TARGET/cloudless-headless"
```

Use the desktop for native create, invite, link and removal. To run a fixture
operation on a desktop profile, close that desktop process, then use the
**same revision's** `"$APP" --data-dir "$DATA" serve` in a separate terminal on
that profile. Stop headless before reopening the profile in the desktop. Never
open one data directory in two processes. Holders on other profiles may stay up.

Build and assemble the fixture **only** in the candidate checkout. Set `PACKAGE_DIR`
to a new absolute path that does not yet exist:

```sh
cargo build -p cloudless-system-tests --bin person-scope-fixture --locked
node scripts/prepare-person-scope-fixture.mjs "$PACKAGE_DIR" "$PWD/target/debug/person-scope-fixture"
PACKAGE=org.independent.person-scope-proof
"$APP" --data-dir "$DATA" packages inspect --directory "$PACKAGE_DIR"
printf '%s\n' '{"acceptedRisks":["filesystem","network","process"]}' |
  "$APP" --data-dir "$DATA" packages install --directory "$PACKAGE_DIR" --package "$PACKAGE" --input -
```

Repeat inspection and explicit consent for each candidate fixture profile. Set
`DATA` and `WORKSPACE` to that profile's absolute directory and disposable
Workspace ID. This function refreshes the contract digest and takes one JSON
value on stdin (see [operator requests](headless/README.md#admit-and-configure-a-personal-package)):

```sh
proof() {
  local operation="proof.$1" digest
  digest=$("$APP" --data-dir "$DATA" package schema --workspace "$WORKSPACE" \
    --package "$PACKAGE" --operation "$operation" | jq -er .contractDigest) || return
  "$APP" --data-dir "$DATA" package request --workspace "$WORKSPACE" \
    --package "$PACKAGE" --operation "$operation" --contract-digest "$digest" --input -
}
printf '%s\n' '{}' | proof list
```

Use the result's `scopeId` as `SCOPE` and a blob descriptor as JSON `BLOB`. Keep
them in the disposable procedure, not its evidence. For example:

```sh
# Persist this synthetic creation token for the exact retry in this disposable profile.
printf '%s\n' '{"creationToken":"42424242424242424242424242424242"}' | proof create
jq -nc --arg id "$SCOPE" '{scopeId:$id,text:"synthetic blob"}' | proof put
# Set BLOB from the put result's blob. Include it in the replicated record.
jq -nc --arg id "$SCOPE" --argjson blob "$BLOB" '{scopeId:$id,text:"synthetic row",blob:$blob}' | proof append
jq -nc --arg id "$SCOPE" '{scopeId:$id}' | proof replay
# On the reader, use BLOB from the replayed record, not from the writer's local files.
jq -nc --arg id "$SCOPE" --argjson blob "$BLOB" '{scopeId:$id,blob:$blob}' | proof retain
jq -nc --arg id "$SCOPE" --argjson blob "$BLOB" '{scopeId:$id,blob:$blob,offset:0,maxBytes:32}' | proof read
```

`proof discover` takes `{}` and declares durable catalog interest; `changed` says
re-list, not caught up. Re-run passive `list`, `replay`, or `read` to observe
convergence. `replay` shows at most eight local fixture records; an empty or
partial result is not proof of absence. Do not automatically replay a mutation
with an uncertain outcome. Omit `scopeId` for a Workspace `append` or `replay`.

## M1 — current runtime

1. Use profiles `ps-manager`, `ps-owner`, `ps-sibling` and `ps-fresh`. Create a
   Workspace as Manager, invite Owner as another Person, then link Sibling as
   Owner's device using **Members → Add a device** and **Link this device** (see
   [device pairing](test-device-pairing.md)). Leave Manager stopped. On Owner,
   create the scope, put the synthetic blob and append its descriptor as above.
2. Link Fresh to Owner via the native flow. With no scope ID supplied to Fresh,
   use `discover`, `list`, then `replay`, `retain`, and `read` to observe the scope,
   record and actual retained bytes. Ensure a reachable authorized holder is running.
3. Restore Manager. Create a different fixture scope there, discover, and verify
   the list contains only Manager's scope. Use `append` without a selector on
   Manager and `replay` without one on Owner to verify Workspace sharing.
4. With a surviving holder, remove Sibling in the native Members view. Observe
   acceptance on the serving profile. Append a different synthetic record and
   put a different blob in the already known scope. Verify Fresh receives them
   and Sibling receives nothing new (its Instance may no longer accept requests).
   This is not an erasure check. The deterministic automated gates cover
   transport work already staged when removal is accepted.

## M2 — mixed runtime

1. Use separate `ps-baseline` and `ps-candidate` data directories. Link the exact
   baseline as a sibling of the candidate fixture owner using the native flow.
   Send one bundled Documents or Conversations update in each direction over
   the unchanged Workspace route, and read each at the opposite peer.
2. Restart the candidate on its **own** directory. Observe persisted private
   fixture data still available on the candidate and a supported sibling. Do not
   install the 1.2 fixture on baseline. The automated mixed-route capture, not a
   missing baseline listing, proves that a private dial never falls back.

Native outcomes do not replace hosted `suite (macos-15)`, `suite (ubuntu-24.04)`
and aggregate `checks` on the integration tree. Loopback tests do not qualify
relays, NAT, or the native observations above.
