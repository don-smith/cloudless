import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHECKS_WORKFLOW, REQUIRED_JOBS } from "./proof.mjs";
import { githubAdapter, fixtureGithubAdapter } from "./github.mjs";
import { assertEnvironment, releaseEvent, runReleaseCli } from "./cli.mjs";

// Verifies: TEAM.DEL-R04, TEAM.DEL-R05
 test("real GitHub adapter resolves annotated tags, paginates assets and scopes write paths", async () => {
  const requests = [];
  const api = githubAdapter({ token: "fixture-token", fetcher: async (url, options) => {
    requests.push([url, options]);
    if (url.includes("/git/ref/")) return Response.json({ object: { type: "tag", sha: "b".repeat(40) } });
    if (url.includes("/git/tags/")) return Response.json({ object: { type: "commit", sha: "a".repeat(40) } });
    if (url.includes("assets?")) return Response.json(url.endsWith("page=1") ? Array.from({ length: 100 }, (_, id) => ({ id })) : [{ id: 101 }]);
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({});
  } });
  assert.equal(await api.tagSha("v1.0.0"), "a".repeat(40)); assert.equal((await api.assets(1)).length, 101);
  await api.upload(1, "latest.json", Buffer.from("{}")); await api.publish(1, { draft: false, prerelease: false, make_latest: "true" }); await api.deleteAsset(2);
  assert.ok(requests.some(([url, options]) => url.startsWith("https://uploads.github.com/repos/don-smith/cloudless/") && options.method === "POST"));
  assert.ok(requests.every(([, options]) => options.redirect === "manual" && options.headers.Authorization === "Bearer fixture-token"));
  assert.throws(() => api.deleteAsset("../1"), /Invalid GitHub object ID/);
});
// Verifies: TEAM.DEL-R05
 test("asset readback redirects never forward authentication and enforce actual byte caps", async () => {
  const calls = [];
  const api = githubAdapter({ token: "fixture-token", fetcher: async (url, options) => {
    calls.push([url, options]);
    return calls.length === 1 ? new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/asset" } }) : new Response("abc");
  } });
  assert.deepEqual(await api.download({ id: 1 }, 3), Buffer.from("abc")); assert.equal(calls[1][1].headers.Authorization, undefined);
  const bounded = githubAdapter({ token: "fixture-token", fetcher: async () => new Response("abcd") });
  await assert.rejects(bounded.download({ id: 1 }, 3), /bound/);
});
// Verifies: TEAM.DEL-R05
 test("unsafe redirects, loops, errors and malformed responses are fatal and redacted", async () => {
  for (const location of ["http://release-assets.githubusercontent.com/a", "https://evil.test/a", "https://user:secret@release-assets.githubusercontent.com/a", "https://release-assets.githubusercontent.com:444/a", "https://release-assets.githubusercontent.com/a#fragment"]) {
    const api = githubAdapter({ token: "fixture-token", fetcher: async () => new Response(null, { status: 302, headers: { location } }) });
    await assert.rejects(api.download({ id: 1 }, 100));
  }
  let calls = 0;
  const loop = githubAdapter({ token: "fixture-token", fetcher: async () => { calls++; return new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/a" } }); } });
  await assert.rejects(loop.download({ id: 1 }, 100)); assert.equal(calls, 6);
  const failed = githubAdapter({ token: "fixture-token", fetcher: async () => new Response("private response", { status: 500 }) });
  await assert.rejects(failed.repository(), (error) => !error.message.includes("private response") && !error.message.includes("fixture-token"));
});
// Verifies: TEAM.DEL-R04
 test("environment requires exact tools and native host; malformed release events fail closed", () => {
  const env = { node: "24.20.0", platform: "darwin", arch: "arm64", rust: "release: 1.99.1\nhost: aarch64-apple-darwin\n" };
  assert.doesNotThrow(() => assertEnvironment(env));
  for (const change of [{ node: "24.19.0" }, { arch: "x64" }, { platform: "linux" }, { rust: "release: 1.96.0\nhost: aarch64-apple-darwin\n" }]) assert.throws(() => assertEnvironment({ ...env, ...change }));
  assert.equal(releaseEvent({}, {}).deleted, true);
});
// Verifies: TEAM.DEL-R05
 test("fixture adapter is structurally read-only and cannot be selected for publication", async () => {
  const api = fixtureGithubAdapter({});
  for (const method of ["createDraft", "deleteAsset", "upload", "publish"]) await assert.rejects(api[method](), /read-only/);
  await assert.rejects(runReleaseCli(["publish", "--tag", "v0.1.0", "--fixture", "no-file"]), /Invalid release arguments/);
  await assert.rejects(runReleaseCli(["preflight", "--tag", "v0.1.0", "--dry-run"]), /Invalid release arguments/);
});
// Verifies: TEAM.DEL-R04
 test("proof reads are bounded GET requests to the repository's commit, PR, run and job records", async () => {
  const requests = [], sha = "a".repeat(40);
  const api = githubAdapter({ token: "fixture-token", fetcher: async (url, options) => {
    requests.push([url, options]);
    if (url.includes("/attempts/")) return Response.json({ jobs: url.endsWith("page=1") ? Array.from({ length: 100 }, (_, n) => ({ name: `job ${n}` })) : [{ name: "checks" }] });
    if (url.includes("/actions/workflows/")) return Response.json({ workflow_runs: [{ id: 1 }] });
    if (url.endsWith("/pulls?per_page=100")) return Response.json([{ number: 31 }]);
    return Response.json({ sha, commit: { tree: { sha: "e".repeat(40) } }, parents: [{ sha: "b".repeat(40) }] });
  } });
  assert.deepEqual(await api.commit("aaaaaaa"), { sha, tree: "e".repeat(40), parents: ["b".repeat(40)] });
  assert.deepEqual(await api.commitPulls(sha), [{ number: 31 }]);
  assert.deepEqual(await api.checksRuns(sha), [{ id: 1 }]);
  assert.equal((await api.runJobs(5, 2)).length, 101);
  assert.deepEqual(requests.map(([url]) => url.replace("https://api.github.com/repos/don-smith/cloudless", "")), [
    "/commits/aaaaaaa?per_page=1", `/commits/${sha}/pulls?per_page=100`,
    `/actions/workflows/checks.yml/runs?head_sha=${sha}&per_page=100&page=1`,
    "/actions/runs/5/attempts/2/jobs?per_page=100&page=1", "/actions/runs/5/attempts/2/jobs?per_page=100&page=2",
  ]);
  assert.ok(requests.every(([, options]) => options.method === "GET" && options.redirect === "manual"));
  for (const bad of [() => api.commit("../x"), () => api.commitPulls("aaaaaaa"), () => api.checksRuns("main"), () => api.runJobs(5, 0)]) await assert.rejects(bad(), /Invalid/);
  const endless = githubAdapter({ token: "fixture-token", fetcher: async () => Response.json({ workflow_runs: Array.from({ length: 100 }, () => ({})) }) });
  await assert.rejects(endless.checksRuns(sha), /exceeds bound/);
});
// Verifies: TEAM.DEL-R04
 test("cli proof uses a fixture without tools or event state, proves or refuses with the reason", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cloudless-proof-")), sha = "1".repeat(40), path = join(directory, "fixture.json");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = { id: 9, path: CHECKS_WORKFLOW, event: "push", status: "completed", conclusion: "success", run_attempt: 1, head_sha: sha, repository: { full_name: "don-smith/cloudless" }, head_repository: { full_name: "don-smith/cloudless" } };
  const fixture = { commits: { [sha]: { tree: "e".repeat(40), parents: [] } }, runs: { [sha]: [run] }, jobs: { "9/1": REQUIRED_JOBS.map((name) => ({ name, status: "completed", conclusion: "success" })) } };
  await writeFile(path, JSON.stringify(fixture));
  const log = t.mock.method(console, "log", () => {});
  const proof = await runReleaseCli(["proof", "--sha", "1111111", "--fixture", path]);
  assert.equal(proof.proven, true); assert.match(log.mock.calls[0].arguments[0], /^Release proof: tree eeeeeee passed run 9 attempt 1/);
  fixture.jobs["9/1"] = fixture.jobs["9/1"].filter((job) => job.name === "checks");
  await writeFile(path, JSON.stringify(fixture));
  await assert.rejects(runReleaseCli(["proof", "--sha", sha, "--fixture", path]), /no-qualifying-run[\s\S]*missing suite \(macos-15\), suite \(ubuntu-24\.04\)/);
  for (const args of [["proof"], ["proof", "--sha", "main"], ["proof", "--sha", sha, "--tag", "v0.1.0"], ["proof", "--sha", sha, "--dry-run"], ["preflight", "--tag", "v0.1.0", "--sha", sha]]) await assert.rejects(runReleaseCli(args), /Invalid/);
});
