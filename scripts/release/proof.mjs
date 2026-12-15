// Release proof (ADR 0058): a tag's tree is releasable only when GitHub's own
// workflow-run and job records show a same-repository checks.yml run that
// passed the full suite on a commit with exactly that tree. Check-runs,
// statuses, artifacts and fork runs never count.

export const CHECKS_WORKFLOW = ".github/workflows/checks.yml";
// Pinned to checks.yml by the contract test in proof.test.mjs.
export const REQUIRED_JOBS = ["suite (macos-15)", "suite (ubuntu-24.04)", "checks"];
const EVENTS = new Set(["pull_request", "push"]);
const FULL_SHA = /^[a-f0-9]{40}$/;
const MAX_ATTEMPTS = 50;
const short = (sha) => String(sha).slice(0, 7);
const key = (runId, attempt) => `${runId}/${attempt}`;

// Candidates are the commit, its parents, and the heads of same-repository PRs
// into main that GitHub associates with the commit. Only those with the
// commit's tree survive; the rest are reported as excluded.
function candidatesOf({ repo, commit, commits, pulls }) {
  const seen = new Set([commit.sha]), candidates = [{ sha: commit.sha, source: "commit" }], excluded = [];
  const consider = (candidate) => {
    if (seen.has(candidate.sha)) return; seen.add(candidate.sha);
    if (commits[candidate.sha]?.tree === commit.tree) candidates.push(candidate);
    else excluded.push({ ...candidate, reason: "tree-mismatch" });
  };
  for (const parent of commit.parents) consider({ sha: parent, source: "parent" });
  for (const pr of pulls) {
    const candidate = { sha: pr.head?.sha, source: "pull", pull: pr.number };
    if (pr.base?.ref !== "main" || pr.base?.repo?.full_name !== repo) { if (!seen.has(candidate.sha)) excluded.push({ ...candidate, reason: "base-not-main" }); continue; }
    if (pr.head?.repo?.full_name !== repo) { if (!seen.has(candidate.sha)) excluded.push({ ...candidate, reason: "fork-head" }); continue; }
    const known = candidates.find((existing) => existing.sha === candidate.sha);
    if (known) known.pull ??= pr.number; // a merge commit's second parent is usually the PR head
    else consider(candidate);
  }
  return { candidates, excluded };
}

// Identity: whether a run is a same-repository checks.yml run for this exact
// candidate. Only such runs have their jobs read.
function identityRejection(run, sha, repo) {
  if (run.path !== CHECKS_WORKFLOW) return ["wrong-path", run.path];
  if (run.repository?.full_name !== repo || run.head_repository?.full_name !== repo) return ["fork-run", run.head_repository?.full_name ?? "unknown head repository"];
  if (!EVENTS.has(run.event)) return ["event", run.event];
  if (run.head_sha !== sha) return ["head-mismatch", short(run.head_sha)];
  return undefined;
}

function latestRejection(run, latestJobs) {
  if (run.status !== "completed" || run.conclusion !== "success") return ["run-not-success", run.conclusion ?? run.status];
  if (!latestJobs) return ["jobs-unavailable", `attempt ${run.run_attempt}`];
  const missing = REQUIRED_JOBS.filter((name) => !latestJobs.some((job) => job.name === name));
  if (missing.length) return ["missing-job", `missing ${missing.join(", ")}`];
  const failing = REQUIRED_JOBS.flatMap((name) => latestJobs.filter((job) => job.name === name && job.conclusion !== "success")
    .map((job) => `${name} ${job.conclusion ?? job.status}`));
  if (failing.length) return ["job-not-success", failing.join(", ")];
  return undefined;
}

const failedJobsOf = (attemptJobs) => attemptJobs
  .filter((job) => job.conclusion !== "success" && job.conclusion !== "skipped")
  .map((job) => ({ name: job.name, conclusion: job.conclusion ?? job.status }));

// Pure decision over gathered adapter data:
// { repo, commit: {sha, tree, parents}, commits: {sha: {tree}}, pulls: [PR],
//   runs: {sha: [workflow run]}, jobs: {"runId/attempt": [job]} }
export function decideProof({ repo, commit, commits, pulls, runs, jobs }) {
  const { candidates, excluded } = candidatesOf({ repo, commit, commits, pulls });
  const rejections = [], proofs = [], attempts = [];
  for (const candidate of candidates) {
    for (const run of runs[candidate.sha] ?? []) {
      const identity = identityRejection(run, candidate.sha, repo);
      if (identity) { rejections.push({ sha: candidate.sha, runId: run.id, attempt: run.run_attempt, event: run.event, reason: identity[0], detail: identity[1] }); continue; }
      for (let attempt = 1; attempt <= run.run_attempt; attempt++) attempts.push({ sha: candidate.sha, runId: run.id, attempt, jobs: jobs[key(run.id, attempt)] });
      const latest = latestRejection(run, jobs[key(run.id, run.run_attempt)]);
      if (latest) rejections.push({ sha: candidate.sha, runId: run.id, attempt: run.run_attempt, event: run.event, reason: latest[0], detail: latest[1] });
      else proofs.push({ candidate, run });
    }
  }
  const base = { sha: commit.sha, tree: commit.tree };
  if (!proofs.length) return { ...base, proven: false, reason: rejections.length ? "no-qualifying-run" : "no-run", candidates, excluded, rejections };
  // Prefer the most recent qualifying run when several exist.
  const { candidate, run } = proofs.reduce((best, next) => (next.run.id > best.run.id ? next : best));
  const earlierFailedAttempts = attempts
    .filter((entry) => !(entry.runId === run.id && entry.attempt === run.run_attempt))
    .flatMap(({ sha, runId, attempt, jobs: attemptJobs }) => {
      if (!attemptJobs) return [{ sha, runId, attempt, failedJobs: [{ name: "(jobs unavailable)", conclusion: "unknown" }] }];
      const failedJobs = failedJobsOf(attemptJobs);
      return failedJobs.length ? [{ sha, runId, attempt, failedJobs }] : [];
    });
  return { ...base, proven: true, candidate, runId: run.id, attempt: run.run_attempt, event: run.event, earlierFailedAttempts };
}

// Gathers only the records decideProof reads, through the read-only adapter.
export async function provenSuite({ api, sha, repo }) {
  const commit = await api.commit(sha);
  if (!FULL_SHA.test(commit.sha) || !FULL_SHA.test(commit.tree) || !Array.isArray(commit.parents)) throw new Error("Invalid GitHub commit record");
  const pulls = await api.commitPulls(commit.sha);
  if (!Array.isArray(pulls)) throw new Error("Invalid GitHub pull request list");
  const others = new Set(commit.parents);
  for (const pr of pulls) if (pr.base?.ref === "main" && pr.base?.repo?.full_name === repo && pr.head?.repo?.full_name === repo && FULL_SHA.test(pr.head?.sha ?? "")) others.add(pr.head.sha);
  others.delete(commit.sha);
  const commits = {};
  for (const other of others) commits[other] = await api.commit(other);
  const { candidates } = candidatesOf({ repo, commit, commits, pulls });
  const runs = {}, jobs = {};
  for (const candidate of candidates) {
    runs[candidate.sha] = await api.checksRuns(candidate.sha);
    if (!Array.isArray(runs[candidate.sha])) throw new Error("Invalid GitHub workflow run list");
    for (const run of runs[candidate.sha]) {
      if (identityRejection(run, candidate.sha, repo)) continue;
      if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || run.run_attempt > MAX_ATTEMPTS) throw new Error("Invalid GitHub run attempt");
      for (let attempt = 1; attempt <= run.run_attempt; attempt++) jobs[key(run.id, attempt)] = await api.runJobs(run.id, attempt);
    }
  }
  return decideProof({ repo, commit, commits, pulls, runs, jobs });
}

export function describeProof(proof) {
  const { candidate } = proof;
  const origin = `${candidate.source === "parent" ? ", parent" : ""}${candidate.pull ? `, PR #${candidate.pull}` : ""}`;
  const lines = [`Release proof: tree ${short(proof.tree)} passed run ${proof.runId} attempt ${proof.attempt} (${proof.event} on ${short(candidate.sha)}${origin}) for ${short(proof.sha)}`];
  for (const failed of proof.earlierFailedAttempts) lines.push(`Earlier failed attempt: run ${failed.runId} attempt ${failed.attempt} on ${short(failed.sha)}: ${failed.failedJobs.map((job) => `${job.name} ${job.conclusion}`).join(", ")}`);
  return lines;
}

export function describeRefusal(refusal) {
  const lines = [`No release proof for ${short(refusal.sha)} (tree ${short(refusal.tree)}): ${refusal.reason}`];
  if (refusal.reason === "no-run") lines[0] += `: no ${CHECKS_WORKFLOW} run on ${refusal.candidates.map((candidate) => short(candidate.sha)).join(", ")}`;
  for (const rejection of refusal.rejections) lines.push(`  run ${rejection.runId} attempt ${rejection.attempt} (${rejection.event} on ${short(rejection.sha)}): ${rejection.reason}${rejection.detail ? `: ${rejection.detail}` : ""}`);
  for (const skipped of refusal.excluded) lines.push(`  candidate ${short(skipped.sha)} (${skipped.source}${skipped.pull ? ` #${skipped.pull}` : ""}): ${skipped.reason}`);
  return lines.join("\n");
}
