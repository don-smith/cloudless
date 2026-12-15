import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fixtureGithubAdapter } from "./github.mjs";
import { CHECKS_WORKFLOW, REQUIRED_JOBS, decideProof, describeProof, describeRefusal, provenSuite } from "./proof.mjs";

const repo = "don-smith/cloudless";
const TREE = "e".repeat(40), OTHER_TREE = "f".repeat(40);
const TAG = "1".repeat(40), BASE = "2".repeat(40), HEAD = "3".repeat(40);

const run = (overrides = {}) => ({
  id: 100, path: CHECKS_WORKFLOW, event: "pull_request", status: "completed", conclusion: "success", run_attempt: 1, head_sha: HEAD,
  repository: { full_name: repo }, head_repository: { full_name: repo }, ...overrides,
});
const pull = ({ number = 31, head = HEAD, headRepo = repo, base = "main" } = {}) => ({
  number, base: { ref: base, repo: { full_name: repo } }, head: { sha: head, repo: headRepo ? { full_name: headRepo } : null },
});
const jobs = (changes = {}) => REQUIRED_JOBS.filter((name) => changes[name] !== null)
  .map((name) => ({ name, status: "completed", conclusion: changes[name] ?? "success" }));

// The tag commit squashes a PR: one parent on another tree, and the PR head
// (same tree) carries the passing pull_request run.
function world() {
  return {
    commits: { [TAG]: { tree: TREE, parents: [BASE] }, [BASE]: { tree: OTHER_TREE, parents: [] }, [HEAD]: { tree: TREE, parents: [BASE] } },
    pulls: { [TAG]: [pull()] },
    runs: { [HEAD]: [run()] },
    jobs: { "100/1": jobs() },
  };
}
const prove = (data) => provenSuite({ api: fixtureGithubAdapter(data), sha: TAG, repo });
const rejections = (result) => result.rejections.map((rejection) => rejection.reason);

// Verifies: TEAM.DEL-R04
test("a passing pull_request run on a same-repository PR head with the tag's tree is proof", async () => {
  const result = await prove(world());
  assert.equal(result.proven, true);
  assert.deepEqual(result.candidate, { sha: HEAD, source: "pull", pull: 31 });
  assert.equal(result.runId, 100); assert.equal(result.attempt, 1); assert.equal(result.event, "pull_request");
  assert.deepEqual(result.earlierFailedAttempts, []);
  assert.match(describeProof(result)[0], /^Release proof: tree eeeeeee passed run 100 attempt 1 \(pull_request on 3333333, PR #31\)/);

  // A merge commit's second parent is the PR head: one candidate, labelled with its PR.
  const merge = world(); merge.commits[TAG].parents = [BASE, HEAD];
  const merged = await prove(merge);
  assert.deepEqual(merged.candidate, { sha: HEAD, source: "parent", pull: 31 });
  assert.match(describeProof(merged)[0], /\(pull_request on 3333333, parent, PR #31\)/);
});

// Verifies: TEAM.DEL-R04
test("a passing push run on the tag commit itself is proof", async () => {
  const data = world(); data.pulls = {}; data.runs = { [TAG]: [run({ id: 200, event: "push", head_sha: TAG })] }; data.jobs = { "200/1": jobs() };
  const result = await prove(data);
  assert.equal(result.proven, true);
  assert.deepEqual(result.candidate, { sha: TAG, source: "commit" });
  assert.equal(result.runId, 200); assert.equal(result.event, "push");
});

// Verifies: TEAM.DEL-R04
test("a fork head is never a candidate and a fork run never counts", async () => {
  const forkPull = world(); forkPull.pulls = { [TAG]: [pull({ headRepo: "someone/cloudless" })] };
  forkPull.runs = { [HEAD]: [run({ head_repository: { full_name: "someone/cloudless" } })] };
  const refused = await prove(forkPull);
  assert.equal(refused.proven, false); assert.equal(refused.reason, "no-run");
  assert.deepEqual(refused.excluded, [{ sha: BASE, source: "parent", reason: "tree-mismatch" }, { sha: HEAD, source: "pull", pull: 31, reason: "fork-head" }]);

  const forkRun = world(); forkRun.pulls = {}; forkRun.runs = { [TAG]: [run({ head_sha: TAG, head_repository: { full_name: "someone/cloudless" } })] };
  const result = await prove(forkRun);
  assert.equal(result.proven, false); assert.deepEqual(rejections(result), ["fork-run"]);
});

// Verifies: TEAM.DEL-R04
test("a run of another workflow path is not proof", async () => {
  const data = world(); data.runs[HEAD] = [run({ path: ".github/workflows/release.yml" })];
  const result = await prove(data);
  assert.equal(result.proven, false); assert.equal(result.reason, "no-qualifying-run"); assert.deepEqual(rejections(result), ["wrong-path"]);
});

// Verifies: TEAM.DEL-R04
test("a workflow_dispatch run is not proof", async () => {
  const data = world(); data.runs[HEAD] = [run({ event: "workflow_dispatch" })];
  const result = await prove(data);
  assert.equal(result.proven, false); assert.deepEqual(rejections(result), ["event"]);
});

// Verifies: TEAM.DEL-R04
test("a latest attempt without every required leg is not proof and names the missing legs", async () => {
  const data = world(); data.jobs["100/1"] = jobs({ "suite (macos-15)": null, "suite (ubuntu-24.04)": null });
  const result = await prove(data);
  assert.equal(result.proven, false); assert.deepEqual(rejections(result), ["missing-job"]);
  const message = describeRefusal(result);
  assert.match(message, /missing suite \(macos-15\), suite \(ubuntu-24\.04\)/);
  assert.match(message, /^No release proof for 1111111 \(tree eeeeeee\): no-qualifying-run/);
});

// Verifies: TEAM.DEL-R04
test("a skipped leg is not proof", async () => {
  const data = world(); data.jobs["100/1"] = jobs({ "suite (ubuntu-24.04)": "skipped" });
  const result = await prove(data);
  assert.equal(result.proven, false); assert.deepEqual(rejections(result), ["job-not-success"]);
  assert.match(describeRefusal(result), /suite \(ubuntu-24\.04\) skipped/);
});

// Verifies: TEAM.DEL-R04
test("a cancelled or unfinished run is not proof", async () => {
  for (const change of [{ conclusion: "cancelled" }, { status: "in_progress", conclusion: null }]) {
    const data = world(); data.runs[HEAD] = [run(change)];
    const result = await prove(data);
    assert.equal(result.proven, false); assert.deepEqual(rejections(result), ["run-not-success"]);
  }
});

// Verifies: TEAM.DEL-R04
test("a passing run on a commit whose tree differs from the tag's tree is not proof", async () => {
  const data = world(); data.commits[HEAD].tree = OTHER_TREE;
  const result = await prove(data);
  assert.equal(result.proven, false); assert.equal(result.reason, "no-run");
  assert.deepEqual(result.excluded, [{ sha: BASE, source: "parent", reason: "tree-mismatch" }, { sha: HEAD, source: "pull", pull: 31, reason: "tree-mismatch" }]);
});

// Verifies: TEAM.DEL-R04
test("a passing re-run counts and every earlier failed attempt on the tree is reported", async () => {
  const data = world();
  data.runs[HEAD] = [run({ run_attempt: 3 })];
  data.jobs = { "100/1": jobs({ "suite (macos-15)": "failure", checks: "failure" }), "100/2": jobs({ "suite (ubuntu-24.04)": "cancelled", checks: "failure" }), "100/3": jobs() };
  data.runs[TAG] = [run({ id: 90, event: "push", head_sha: TAG, conclusion: "failure" })];
  data.jobs["90/1"] = jobs({ "suite (ubuntu-24.04)": "failure", checks: "failure" });
  const result = await prove(data);
  assert.equal(result.proven, true); assert.equal(result.runId, 100); assert.equal(result.attempt, 3);
  assert.deepEqual(result.earlierFailedAttempts, [
    { sha: TAG, runId: 90, attempt: 1, failedJobs: [{ name: "suite (ubuntu-24.04)", conclusion: "failure" }, { name: "checks", conclusion: "failure" }] },
    { sha: HEAD, runId: 100, attempt: 1, failedJobs: [{ name: "suite (macos-15)", conclusion: "failure" }, { name: "checks", conclusion: "failure" }] },
    { sha: HEAD, runId: 100, attempt: 2, failedJobs: [{ name: "suite (ubuntu-24.04)", conclusion: "cancelled" }, { name: "checks", conclusion: "failure" }] },
  ]);
  const lines = describeProof(result);
  assert.equal(lines.length, 4);
  assert.equal(lines[2], "Earlier failed attempt: run 100 attempt 1 on 3333333: suite (macos-15) failure, checks failure");
});

// Verifies: TEAM.DEL-R04
test("no candidate with a checks.yml run is a named refusal", async () => {
  const data = world(); data.pulls = {}; data.runs = {};
  const result = await prove(data);
  assert.equal(result.proven, false); assert.equal(result.reason, "no-run"); assert.deepEqual(result.rejections, []);
  assert.match(describeRefusal(result), /no-run: no \.github\/workflows\/checks\.yml run on 1111111/);
});

// Verifies: TEAM.DEL-R04
test("decideProof is a pure function of gathered data", () => {
  const data = { repo, commit: { sha: TAG, tree: TREE, parents: [] }, commits: {}, pulls: [], runs: { [TAG]: [run({ event: "push", head_sha: TAG })] }, jobs: { "100/1": jobs() } };
  const before = structuredClone(data);
  assert.equal(decideProof(data).proven, true);
  assert.deepEqual(data, before);
  data.runs[TAG] = [run({ event: "push", head_sha: HEAD })];
  assert.deepEqual(rejections(decideProof(data)), ["head-mismatch"]);
});

// GitHub names an unnamed matrix job `<id> (<values>)`, or substitutes
// `${{ matrix.<key> }}` into an explicit name.
function expandedJobNames(workflow) {
  const names = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (typeof job.if === "string" && job.if.includes("refs/heads/main")) continue; // main-only jobs never prove a tree
    const matrix = job.strategy?.matrix;
    if (!matrix) { names.push(job.name ?? id); continue; }
    assert.ok(!matrix.include && !matrix.exclude, "contract expects a plain matrix");
    let combos = [{}];
    for (const [key, values] of Object.entries(matrix)) combos = combos.flatMap((combo) => values.map((value) => ({ ...combo, [key]: value })));
    for (const combo of combos) names.push(job.name
      ? job.name.replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, key) => combo[key])
      : `${id} (${Object.values(combo).join(", ")})`);
  }
  return names.sort();
}

test("matrix expansion names jobs the way GitHub does", () => {
  const workflow = { jobs: {
    suite: { strategy: { matrix: { os: ["macos-15", "ubuntu-24.04"] } } },
    named: { name: "lint on ${{ matrix.os }}", strategy: { matrix: { os: ["a"] } } },
    checks: { needs: "suite" },
    "proof-audit": { if: "github.event_name == 'push' && github.ref == 'refs/heads/main'" },
  } };
  assert.deepEqual(expandedJobNames(workflow), ["checks", "lint on a", "suite (macos-15)", "suite (ubuntu-24.04)"]);
});

test("REQUIRED_JOBS equals the job names checks.yml runs on a PR", { todo: "enabled in Phase 8 when checks.yml gains the suite matrix" }, async () => {
  const workflow = JSON.parse(await readFile(new URL("../../.github/workflows/checks.yml", import.meta.url), "utf8"));
  assert.deepEqual(expandedJobNames(workflow), [...REQUIRED_JOBS].sort());
});
