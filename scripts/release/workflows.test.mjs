import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const pins = {
  checkout: "08c6903cd8c0fde910a37f88322edcfb5dd907a8",
  "setup-node": "a0853c24544627f65ddf259abe73b1d18a591444",
  "upload-artifact": "ea165f8d65b6e75b540449e92b4886f43607fa02",
  "download-artifact": "d3f86a106a0bac45b974a628896c90dbdf5c8093",
};
// JSON-subset YAML makes the actual complete workflow structure testable without
// a second parser dependency or regex-only security qualification.
const load = async (name) => JSON.parse(await readFile(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"));
function nativeJob(job, runner = "macos-15") {
  assert.equal(job["runs-on"], runner);
  assert.equal(job.env.CI, "true");
  for (const step of job.steps) {
    if (!step.uses) continue;
    const [action, sha] = step.uses.split("@");
    assert.equal(sha, pins[action.slice("actions/".length)]); assert.equal(sha.length, 40);
    if (action === "actions/checkout") assert.deepEqual(step.with, { ref: "${{ github.sha }}", "persist-credentials": false });
    if (action === "actions/setup-node") assert.deepEqual(step.with, { "node-version": "24.20.0" });
  }
  assert.ok(job.steps.some((step) => step.run?.includes("rustup toolchain install 1.99.1 --profile minimal --component rustfmt --component clippy")));
  assert.ok(job.steps.some((step) => step.run === "node scripts/release/ci.mjs"));
  assert.ok(!JSON.stringify(job).includes("--target"));
  assert.ok(!/actions\/cache|rust-cache/.test(JSON.stringify(job)), "release jobs never restore a build cache");
}
function checksJob(job) {
  assert.deepEqual(job.permissions, { contents: "read", actions: "read", "pull-requests": "read" });
  assert.ok(!JSON.stringify(job).includes("secrets.")); assert.equal(job.environment, undefined);
  // The release proves the PR's full-suite run instead of re-running it. npm ci
  // and npm run build leave the build state npm run check used to leave before
  // cargo build, tauri build and qualification.
  const order = ["npm ci", "npm run build", "cargo build --workspace --locked", "npm run tauri build -- --bundles app,dmg -- --locked"]
    .map((command) => job.steps.findIndex((step) => step.run === command));
  assert.ok(order.every((at, index) => at > 0 && (index === 0 || at > order[index - 1])), `release checks order: ${order}`);
  assert.ok(job.steps.findIndex((step) => step.run?.includes("build.mjs --disposable")) > order.at(-1));
}
const RUST_CACHE = "Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0"; // v2.9.3
const PROOF_TREE = "github.event_name == 'pull_request' || startsWith(github.ref, 'refs/heads/ci/')";
const MAIN_PUSH = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
const LINUX_DEPS = "sudo apt-get update && sudo apt-get install -y --no-install-recommends libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev libxdo-dev libfuse2t64 patchelf squashfs-tools xvfb xauth dbus-x11 python3-xlib";
const runs = (job) => job.steps.filter((step) => step.run).map((step) => step.run);
const usesCache = (job) => job.steps.some((step) => step.uses?.startsWith("Swatinem/rust-cache@") || step.uses?.startsWith("actions/cache"));
function pinnedSteps(job, checkoutRef) {
  for (const step of job.steps.filter((step) => step.uses)) {
    if (step.uses.startsWith("Swatinem/rust-cache@")) {
      assert.equal(step.uses, RUST_CACHE);
      assert.deepEqual(step.with, { "shared-key": "workspace" }, "one cache key for suite and cache-warm; rust-cache adds OS, toolchain and Cargo.lock");
      continue;
    }
    const [action, sha] = step.uses.split("@");
    assert.equal(sha, pins[action.slice("actions/".length)]);
    if (action === "actions/checkout") assert.deepEqual(step.with, { ref: checkoutRef, "persist-credentials": false });
    if (action === "actions/setup-node") assert.deepEqual(step.with, { "node-version": "24.20.0" });
  }
}
function rustJob(job) {
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { os: ["macos-15", "ubuntu-24.04"] } });
  assert.equal(job["runs-on"], "${{ matrix.os }}");
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job.env.CI, "true");
  const steps = runs(job);
  assert.ok(steps.includes("rustup toolchain install 1.99.1 --profile minimal --component rustfmt --component clippy\nrustup override set 1.99.1"));
  const linux = job.steps.find((step) => step.run === LINUX_DEPS);
  assert.equal(linux?.if, "runner.os == 'Linux'", "the Linux leg installs the linux-build GTK/WebKit packages");
  const cache = job.steps.findIndex((step) => step.uses?.startsWith("Swatinem/rust-cache@"));
  const firstCargo = job.steps.findIndex((step) => /\bnpm run (check|build)\b|\bcargo\b/.test(step.run ?? ""));
  assert.ok(cache > 0 && cache < firstCargo, "cache restores before any build");
}
// Verifies: TEAM.DEL-R04
test("PRs and ci/** run the full suite on macOS and Linux behind the protected checks aggregator", async () => {
  const workflow = await load("checks");
  assert.deepEqual(workflow.on, { pull_request: {}, push: { branches: ["main", "ci/**"] } });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  // A PR's newer push cancels its older run. Each main push gets its own group so a
  // burst of pushes never replaces a pending run and drops a commit's proof-audit.
  assert.deepEqual(workflow.concurrency, { group: "checks-${{ github.event.pull_request.number || (github.ref == 'refs/heads/main' && github.sha) || github.ref }}", "cancel-in-progress": "${{ github.event_name == 'pull_request' }}" });
  assert.deepEqual(Object.keys(workflow.jobs), ["suite", "checks", "proof-audit", "cache-warm"]);
  const suite = workflow.jobs.suite;
  assert.equal(suite.if, PROOF_TREE);
  assert.equal(suite.name, undefined, "GitHub names the legs suite (macos-15) and suite (ubuntu-24.04)");
  rustJob(suite);
  pinnedSteps(suite, "${{ github.event.pull_request.head.sha || github.sha }}");
  assert.equal(runs(suite).at(-1), "npm run check");
  const checks = workflow.jobs.checks;
  assert.equal(checks.name, undefined); assert.equal(checks.strategy, undefined);
  assert.equal(checks.needs, "suite");
  assert.equal(checks.if, `always() && (${PROOF_TREE})`);
  assert.equal(checks["runs-on"], "ubuntu-24.04");
  assert.deepEqual(checks.permissions, {});
  assert.equal(checks.steps.length, 1);
  assert.deepEqual(checks.steps[0].env, { SUITE: "${{ needs.suite.result }}" });
  assert.equal(checks.steps[0].run, 'test "$SUITE" = success');
  for (const job of Object.values(workflow.jobs)) assert.equal(job.environment, undefined);
  assert.ok(!JSON.stringify(workflow).includes("secrets."));
  assert.ok(!JSON.stringify(workflow).includes("continue-on-error"));
  assert.ok(!JSON.stringify(workflow).includes("pull_request_target"));
});
test("the checks aggregator fails unless every suite leg succeeded", async () => {
  const { run } = (await load("checks")).jobs.checks.steps[0];
  for (const [result, status] of [["success", 0], ["failure", 1], ["cancelled", 1], ["skipped", 1], ["", 1]]) {
    assert.equal(spawnSync("sh", ["-c", run], { env: { SUITE: result } }).status, status, `suite ${result || "(empty)"}`);
  }
});
test("push to main audits the proof and warms the cache without running tests", async () => {
  const workflow = await load("checks");
  const audit = workflow.jobs["proof-audit"];
  assert.equal(audit.if, MAIN_PUSH);
  assert.equal(audit["runs-on"], "ubuntu-24.04");
  // proof reads /commits/{sha}/pulls, so it needs pull-requests: read.
  assert.deepEqual(audit.permissions, { contents: "read", actions: "read", "pull-requests": "read" });
  assert.equal(audit.concurrency, undefined, "proof-audit is never queued behind another main push");
  pinnedSteps(audit, "${{ github.sha }}");
  assert.deepEqual(audit.steps.map((step) => step.uses?.split("@")[0] ?? step.run), ["actions/checkout", "actions/setup-node", "node scripts/release/cli.mjs proof --sha ${{ github.sha }}"]);
  assert.deepEqual(audit.steps.at(-1).env, { GITHUB_TOKEN: "${{ github.token }}" });
  const warm = workflow.jobs["cache-warm"];
  assert.equal(warm.if, MAIN_PUSH);
  // Only the long cache-warm serialises across main pushes; a newer pending warm may
  // replace an older one because the cache only needs the latest tree.
  assert.deepEqual(warm.concurrency, { group: "checks-cache-warm-${{ matrix.os }}", "cancel-in-progress": false });
  rustJob(warm);
  pinnedSteps(warm, "${{ github.sha }}");
  const steps = runs(warm);
  for (const command of ["npm ci", "npm run build", "cargo test --workspace --locked --no-run", "cargo clippy --workspace --all-targets --all-features --locked"]) assert.ok(steps.includes(command), `cache-warm runs ${command}`);
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.equal(usesCache(job), id === "suite" || id === "cache-warm", `${id}: cache only on suite and cache-warm`);
    if (!job.if?.includes("refs/heads/main")) continue;
    for (const command of runs(job)) {
      assert.ok(!/\bnpm (run )?(check|test)\b/.test(command), `${id} runs no suite: ${command}`);
      for (const cargo of command.match(/cargo test[^\n]*/g) ?? []) assert.ok(cargo.includes("--no-run"), `${id} runs no Rust tests: ${cargo}`);
    }
  }
});
 test("fast checks cover formatting, guards, types, lint and UI without native builds", async () => {
  const { scripts } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const commands = scripts["check:fast"].split(" && ");
  for (const command of [
    "npm ci", "npm --workspace @cloudless/package-ui-sdk run build", "cargo fmt --all --check",
    "node scripts/check-exact-pins.mjs", "node scripts/check-core-module-graph.mjs",
    "node scripts/check-error-context.mjs", "node scripts/check-test-sleeps.mjs",
    "node scripts/check-protocol-bounds.mjs", "node scripts/check-loopback-tests.mjs",
    "npm run lint", "npm run typecheck", "node --test scripts/release/*.test.mjs", "npm test --workspaces",
  ]) assert.ok(commands.includes(command), `fast checks include ${command}`);
  assert.ok(!scripts["check:fast"].match(/cargo (build|test|clippy)|npm run (check|build)\b|tauri|--disposable/));
  assert.ok(scripts.check.includes("cargo clippy --workspace --all-targets --all-features --locked -- -D warnings"));
  assert.ok(scripts.check.includes("cargo test --workspace --locked"));
});
// Verifies: TEAM.DEL-R04, TEAM.DEL-R05
 test("stable jobs use reviewed pins, exact guards/dependencies, protected environment and secret isolation", async () => {
  const workflow = await load("release");
  assert.deepEqual(workflow.on, { push: { tags: ["v*"] } }); assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(workflow.jobs), ["checks", "linux-build", "signed-build", "publish"]);
  const guard = "github.event_name == 'push' && github.repository == 'don-smith/cloudless' && startsWith(github.ref, 'refs/tags/v') && github.event.deleted == false";
  for (const [name, job] of Object.entries(workflow.jobs)) {
    nativeJob(job, name === "linux-build" ? "ubuntu-24.04" : "macos-15"); assert.equal(job.if, guard);
    const preflight = job.steps.findIndex((s) => s.run === 'node scripts/release/cli.mjs preflight --tag "$TAG"');
    assert.ok(preflight > 0);
    for (let at = 0; at < job.steps.length; at++) {
      const step = job.steps[at];
      if (JSON.stringify(step).includes("secrets.")) {
        assert.equal(name, "signed-build"); assert.ok(at > preflight);
        assert.equal(step.run, "node scripts/release/build.mjs --production --with-linux");
        assert.deepEqual(Object.keys(step.env).sort(), ["CLOUDLESS_UPDATER_PUBLIC_KEY", "TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]);
      }
    }
    assert.ok(!JSON.stringify(job.env).includes("secrets."));
    if (name !== "checks") assert.equal(job.environment, "release");
    assert.equal(job.permissions.actions, "read", `${name}: preflight reads checks.yml runs and jobs for the release proof`);
    assert.equal(job.permissions["pull-requests"], "read", `${name}: preflight reads /commits/{sha}/pulls for the release proof`);
    for (const step of job.steps) {
      assert.ok(!/\bnpm (run )?(check|test)\b|\bcargo test\b/.test(step.run ?? ""), `${name}: the release runs no tests: ${step.run}`);
    }
  }
  checksJob(workflow.jobs.checks);
  assert.deepEqual(workflow.jobs["linux-build"].permissions, { contents: "read", actions: "read", "pull-requests": "read" });
  assert.deepEqual(workflow.jobs["signed-build"].needs, ["checks", "linux-build"]);
  assert.deepEqual(workflow.jobs["signed-build"].permissions, { contents: "read", actions: "read", "pull-requests": "read" });
  assert.deepEqual(workflow.jobs.publish.needs, ["checks", "signed-build"]);
  assert.deepEqual(workflow.jobs.publish.permissions, { contents: "write", actions: "read", "pull-requests": "read" });
  assert.deepEqual(workflow.jobs.publish.concurrency, { group: "cloudless-stable-publication", "cancel-in-progress": false });
  assert.equal(JSON.stringify(workflow).match(/secrets\./g).length, 2);
});
// Verifies: TEAM.DEL-R04, TEAM.DEL-R05
 test("native validators are built before every artifact qualification path", async () => {
  const release = await load("release");
  const jobs = [
    ["stable checks", release.jobs.checks, "build.mjs --disposable"],
    ["signed build", release.jobs["signed-build"], "verify:release-artifacts"],
    ["publish", release.jobs.publish, "release:publish"],
  ];
  for (const [name, job, qualifier] of jobs) {
    const qualifyAt = job.steps.findIndex((step) => step.run?.includes(qualifier));
    assert.ok(qualifyAt >= 0, `${name}: qualification step must exist`);
    for (const command of [
      "cargo build --locked -p cloudless-desktop --example qualify-update",
      "cargo build --locked -p cloudless-package-contract --bin cloudless-package-validate",
    ]) {
      const buildAt = job.steps.findIndex((step) => step.run?.split("\n").includes(command));
      assert.ok(buildAt >= 0 && buildAt < qualifyAt, `${name}: build ${command} before qualification`);
      assert.ok(!JSON.stringify(job.steps[buildAt]).includes("secrets."), `${name}: validator builds need no signing secrets`);
    }
  }
});
// Verifies: TEAM.DEL-R05
 test("only same-run allowlisted distribution is transferred; validators rebuild before publication", async () => {
  const workflow = await load("release");
  const upload = workflow.jobs["signed-build"].steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
  assert.deepEqual(upload.with, { name: "qualified-stable-distribution", path: "${{ steps.inputs.outputs.assets }}", "if-no-files-found": "error", "retention-days": 3 });
  const steps = workflow.jobs.publish.steps;
  const download = steps.find((s) => s.uses?.startsWith("actions/download-artifact@"));
  assert.deepEqual(download.with, { name: "qualified-stable-distribution", path: "target/release/distribution" });
  assert.ok(steps.some((s) => s.run?.includes("cargo build --locked -p cloudless-desktop --example qualify-update")));
  assert.ok(steps.some((s) => s.run?.includes("cargo build --locked -p cloudless-package-contract --bin cloudless-package-validate")));
  assert.ok(steps.at(-1).run.startsWith("npm run release:publish --"));
  const ci = await readFile(new URL("./ci.mjs", import.meta.url), "utf8");
  assert.ok(ci.includes('[...assetNames(tag, true), "qualification.json"]'));
  const linux = workflow.jobs["linux-build"];
  assert.deepEqual(linux.permissions, { contents: "read", actions: "read", "pull-requests": "read" });
  assert.ok(!JSON.stringify(linux).includes("secrets."));
  assert.equal(linux.steps.at(-1).with.path, "${{ steps.inputs.outputs.linux_assets }}");
  assert.equal(workflow.jobs["signed-build"].steps.find(s => s.uses?.startsWith("actions/download-artifact@")).with.name, linux.steps.at(-1).with.name);
  assert.ok(!JSON.stringify(workflow).includes("continue-on-error"));
  assert.ok(!JSON.stringify(workflow).includes("pull_request_target"));
});
// Verifies: TEAM.DEL-R04
test("the Windows workflow builds and tests with reviewed pins and no secrets", async () => {
  const workflow = await load("windows");
  assert.deepEqual(workflow.on, { pull_request: {}, push: { branches: ["ci/**"] } });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(workflow.jobs), ["installer", "tests"]);
  const keys = new Set();
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job["runs-on"], "windows-2025");
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.equal(job.environment, undefined);
    assert.ok(job.steps.some((step) => step.run?.startsWith("rustup toolchain install 1.99.1 --profile minimal --component rustfmt --component clippy\n")));
    for (const step of job.steps.filter((step) => step.uses)) {
      if (step.uses.startsWith("Swatinem/rust-cache@")) { assert.equal(step.uses, RUST_CACHE); keys.add(step.with["shared-key"]); continue; }
      const [action, sha] = step.uses.split("@");
      assert.equal(sha, pins[action.slice("actions/".length)]);
      if (action === "actions/checkout") assert.equal(step.with["persist-credentials"], false);
    }
  }
  assert.deepEqual([...keys], ["windows-installer", "windows-tests"]);
  for (const forbidden of ["secrets.", "continue-on-error", "pull_request_target"]) assert.ok(!JSON.stringify(workflow).includes(forbidden), forbidden);
});
