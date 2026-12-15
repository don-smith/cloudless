// Runs the test suite many times, optionally under CPU load, and writes a
// shareable summary of what failed and how often.
//
//   node scripts/stress-tests.mjs [--runs N] [--load N] [--npm | --npm-only]
//                                 [--out DIR] [-- <extra cargo test args>]
//
// Each run is `cargo test --workspace --locked --no-fail-fast` (plus the extra
// arguments), and `npm test` with `--npm`. `--npm-only` skips cargo. Extra
// arguments that select packages (`-p`, `--package`) drop `--workspace`, since
// cargo ignores `-p` beside it, so targeted loops work. Load is N child
// processes that spin from before the first run until after the last; they are
// killed on exit, on SIGINT/SIGTERM and on error, and stop by themselves if
// this script dies. The out directory (default `target/stress/<timestamp>`)
// holds one log per run and step, `summary.json` and `summary.md`.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, openSync, closeSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
export const repositoryRoot = resolve(dirname(scriptPath), "..");

const DISK_WARNING_BYTES = 40 * 1024 ** 3;

export const usage = `Usage: node scripts/stress-tests.mjs [--runs N] [--load N] [--npm | --npm-only] [--out DIR] [-- <extra cargo test args>]

  --runs N      runs to make (default 10)
  --load N      spinning load processes during the runs (default 0)
  --npm         also run \`npm test\` in each run
  --npm-only    run only \`npm test\`, not cargo
  --out DIR     where logs and summaries go (default target/stress/<timestamp>)
  -- ARGS       extra \`cargo test\` arguments, e.g. -- -p cloudless-core --test blob_storage`;

function timestamp(now) {
  return now.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
}

function count(flag, value, minimum) {
  if (value === undefined || !/^\d+$/.test(value) || Number(value) < minimum) {
    throw new Error(`${flag} needs a whole number of at least ${minimum}`);
  }
  return Number(value);
}

export function parseArgs(argv, { now = new Date(), root = repositoryRoot, cwd = process.cwd() } = {}) {
  const options = { runs: 10, load: 0, cargo: true, npm: false, out: undefined, cargoArgs: [], help: false };
  let npmFlag = false;
  let npmOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case "--":
        options.cargoArgs = argv.slice(index + 1);
        index = argv.length;
        break;
      case "--runs":
        options.runs = count("--runs", argv[++index], 1);
        break;
      case "--load":
        options.load = count("--load", argv[++index], 0);
        break;
      case "--npm":
        npmFlag = true;
        break;
      case "--npm-only":
        npmOnly = true;
        break;
      case "--out":
        if (argv[index + 1] === undefined) throw new Error("--out needs a directory");
        options.out = resolve(cwd, argv[++index]);
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument ${argument}\n\n${usage}`);
    }
  }
  if (npmFlag && npmOnly) throw new Error("use --npm or --npm-only, not both");
  if (npmOnly && options.cargoArgs.length > 0) {
    throw new Error("extra cargo test arguments need cargo; drop --npm-only");
  }
  options.npm = npmFlag || npmOnly;
  options.cargo = !npmOnly;
  options.out ??= join(root, "target", "stress", timestamp(now));
  return options;
}

export function cargoCommand(extra) {
  const separator = extra.indexOf("--");
  const cargoPart = separator === -1 ? extra : extra.slice(0, separator);
  const selectsPackages = cargoPart.some(
    (argument) => argument === "--package" || argument.startsWith("--package=") || argument.startsWith("-p"),
  );
  return ["test", ...(selectsPackages ? [] : ["--workspace"]), "--locked", "--no-fail-fast", ...extra];
}

const RUNNING = /^\s+Running (.+) \((?:.*[\\/])?([^\\/]+?)(?:-[0-9a-f]{16})?(?:\.exe)?\)\s*$/;
const DOC_TESTS = /^\s+Doc-tests (\S+)\s*$/;
const FAILED_LINE = /^test (.+) \.\.\. FAILED$/;
const PANIC_HEADER = /^---- (.+) stdout ----$/;
const RERUN = /^error: test failed, to rerun pass `(.+)`$/;
const EXIT_REASON = /^\s+process didn't exit successfully: .*\((signal: .+|exit status: .+)\)\s*$/;
const UNNAMED = "(failed with no test named; see log)";

// Failed tests in captured `cargo test --no-fail-fast` output (stdout and
// stderr in one stream), as `<target>: <test>`. The target is the rerun hint
// cargo prints after a failing binary (`-p cloudless-core --test x`), or the
// binary's file name when the output ends before the hint. A binary that fails
// without naming a test (it crashed) is reported with its exit reason.
export function extractCargoFailures(output, { exitCode = 0, signal = null } = {}) {
  const binaries = [];
  let current;
  let inList = false;
  for (const line of output.split(/\r?\n/)) {
    let match;
    if ((match = RUNNING.exec(line))) {
      current = { name: match[2], target: undefined, failures: new Set(), reason: undefined };
      binaries.push(current);
      inList = false;
    } else if ((match = DOC_TESTS.exec(line))) {
      current = { name: `${match[1]} doctests`, target: undefined, failures: new Set(), reason: undefined };
      binaries.push(current);
      inList = false;
    } else if (!current) {
      continue;
    } else if ((match = RERUN.exec(line))) {
      current.target ??= match[1];
      inList = false;
    } else if ((match = EXIT_REASON.exec(line))) {
      current.reason ??= match[1];
    } else if ((match = FAILED_LINE.exec(line))) {
      current.failures.add(match[1]);
    } else if ((match = PANIC_HEADER.exec(line))) {
      current.failures.add(match[1]);
      inList = false;
    } else if (line === "failures:") {
      inList = true;
    } else if (inList && /^ {4}\S/.test(line)) {
      current.failures.add(line.trim());
    } else if (inList && line.trim() !== "") {
      inList = false;
    }
  }

  const failures = [];
  for (const binary of binaries) {
    const label = binary.target ?? binary.name;
    for (const name of binary.failures) failures.push(`${label}: ${name}`);
    if (binary.failures.size === 0 && binary.target !== undefined) {
      failures.push(
        `${label}: ${binary.reason ? `(test binary crashed: ${binary.reason})` : "(test binary failed with no test named)"}`,
      );
    }
  }
  if (failures.length === 0 && /^error: could not compile /m.test(output)) {
    failures.push("cargo: (build failed)");
  }
  if (failures.length === 0 && (exitCode !== 0 || signal)) failures.push(`cargo: ${UNNAMED}`);
  return failures;
}

// Failed node:test (spec reporter) and Vitest tests in `npm test` output.
export function extractNpmFailures(output, { exitCode = 0, signal = null } = {}) {
  if (exitCode === 0 && !signal) return [];
  const names = new Set();
  for (const line of output.split(/\r?\n/)) {
    let match;
    if ((match = /^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/.exec(line))) {
      if (match[1] !== "failing tests:") names.add(match[1]);
    } else if ((match = /^\s*FAIL\s+(.+?)\s*$/.exec(line))) {
      names.add(match[1]);
    }
  }
  if (names.size === 0) names.add(UNNAMED);
  return [...names].map((name) => `npm test: ${name}`);
}

export function groupFailures(results) {
  const groups = new Map();
  for (const result of results) {
    for (const step of result.steps) {
      for (const name of step.failures) {
        const group = groups.get(name) ?? { name, count: 0, runs: [] };
        group.count += 1;
        if (!group.runs.includes(result.run)) group.runs.push(result.run);
        groups.set(name, group);
      }
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

export function formatDuration(milliseconds) {
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(1)}s`;
  const total = Math.round(milliseconds / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}h ${String(minutes).padStart(2, "0")}m ${seconds}s` : `${minutes}m ${seconds}s`;
}

function cell(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderSummaryMarkdown(summary) {
  const { host, commit } = summary;
  const verdict =
    summary.failedRuns > 0
      ? `${summary.failedRuns} of ${summary.completedRuns} runs failed`
      : `${summary.passedRuns} of ${summary.completedRuns} runs passed`;
  const interrupted = summary.interrupted
    ? ` (interrupted after ${summary.completedRuns} of ${summary.requestedRuns})`
    : "";
  const lines = [
    `# Stress run: ${verdict}${interrupted}`,
    "",
    "| | |",
    "| --- | --- |",
    `| OS | ${cell(`${host.platform} ${host.release} (${host.arch})`)} |`,
    `| CPUs | ${host.cpus} |`,
    `| Commit | \`${commit.sha}\` (${commit.dirty ? "dirty" : "clean"}) |`,
    `| Runs | ${summary.completedRuns} of ${summary.requestedRuns} |`,
    `| Load processes | ${summary.load} |`,
    ...summary.commands.map((command) => `| Command | \`${cell(command)}\` |`),
    `| Started | ${summary.startedAt} |`,
    `| Finished | ${summary.finishedAt} |`,
    "",
    "## Runs",
    "",
    "| Run | Result | Duration | Steps |",
    "| --- | --- | --- | --- |",
    ...summary.results.map((result) => {
      const steps = result.steps
        .map((step) => `${step.name}: ${step.passed ? "pass" : "FAIL"} (\`${cell(step.log)}\`)`)
        .join(", ");
      return `| ${result.run} | ${result.passed ? "pass" : "FAIL"} | ${formatDuration(result.durationMs)} | ${steps} |`;
    }),
    "",
    "## Failures by test",
    "",
  ];
  if (summary.failures.length === 0) {
    lines.push("No failures.");
  } else {
    lines.push("| Test | Failures | Runs |", "| --- | --- | --- |");
    for (const failure of summary.failures) {
      lines.push(`| \`${cell(failure.name)}\` | ${failure.count} | ${failure.runs.join(", ")} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

// --- Running -----------------------------------------------------------------

// A hog spins until killed, and leaves by itself if its parent goes away
// (it is re-parented), so a killed stress run cannot strand it.
const HOG_SOURCE = `const parent = process.ppid; let i = 0;
for (;;) { if (++i % 50000000 === 0 && process.ppid !== parent) process.exit(0); }`;

function startLoad(count) {
  const hogs = [];
  for (let index = 0; index < count; index += 1) {
    hogs.push(spawn(process.execPath, ["-e", HOG_SOURCE], { stdio: "ignore" }));
  }
  return hogs;
}

function stopLoad(hogs) {
  for (const hog of hogs) {
    if (hog.exitCode === null && hog.signalCode === null) hog.kill("SIGKILL");
  }
}

function git(args) {
  try {
    return execFileSync("git", args, { cwd: repositoryRoot, encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

function freeBytes(path) {
  try {
    const stats = statfsSync(path);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return undefined;
  }
}

function runStep({ name, command, args, log, out, track }) {
  return new Promise((resolvePromise) => {
    const fd = openSync(log, "w");
    const started = Date.now();
    const child = spawn(command, args, { cwd: repositoryRoot, stdio: ["ignore", fd, fd] });
    track(child);
    const finish = (exitCode, signal) => {
      track(undefined);
      closeSync(fd);
      const durationMs = Date.now() - started;
      const output = readFileSync(log, "utf8");
      const extract = name === "cargo" ? extractCargoFailures : extractNpmFailures;
      const passed = exitCode === 0 && !signal;
      resolvePromise({
        name,
        passed,
        exitCode,
        signal,
        durationMs,
        log: relative(out, log),
        failures: passed ? [] : extract(output, { exitCode, signal }),
      });
    };
    child.once("error", (error) => {
      writeFileSync(log, `${error.message}\n`, { flag: "a" });
      finish(null, "spawn-error");
    });
    child.once("exit", finish);
  });
}

function writeSummary(out, summary) {
  writeFileSync(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(join(out, "summary.md"), renderSummaryMarkdown(summary));
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage);
    return 0;
  }
  mkdirSync(options.out, { recursive: true });

  const free = freeBytes(options.out);
  if (free !== undefined && free < DISK_WARNING_BYTES) {
    console.warn(
      `warning: only ${(free / 1024 ** 3).toFixed(1)} GB free; a full test build needs about 30 GB (cargo clean elsewhere first?)`,
    );
  }

  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const steps = [];
  if (options.cargo) steps.push({ name: "cargo", command: "cargo", args: cargoCommand(options.cargoArgs) });
  if (options.npm) steps.push({ name: "npm", command: npmCommand, args: ["test"] });

  const status = git(["status", "--porcelain"]);
  const summary = {
    startedAt: new Date().toISOString(),
    finishedAt: undefined,
    interrupted: false,
    host: { platform: process.platform, release: os.release(), arch: process.arch, cpus: os.availableParallelism() },
    commit: { sha: git(["rev-parse", "HEAD"]) ?? "unknown", dirty: status === undefined ? null : status !== "" },
    load: options.load,
    requestedRuns: options.runs,
    completedRuns: 0,
    passedRuns: 0,
    failedRuns: 0,
    commands: steps.map((step) => [step.command, ...step.args].join(" ")),
    results: [],
    failures: [],
  };
  const finalize = () => {
    summary.finishedAt = new Date().toISOString();
    summary.completedRuns = summary.results.length;
    summary.passedRuns = summary.results.filter((result) => result.passed).length;
    summary.failedRuns = summary.completedRuns - summary.passedRuns;
    summary.failures = groupFailures(summary.results);
    writeSummary(options.out, summary);
  };

  let hogs = [];
  let child;
  const cleanup = () => {
    stopLoad(hogs);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  process.once("exit", cleanup);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      cleanup();
      summary.interrupted = true;
      finalize();
      console.error(`\n${signal}: stopped; partial summary in ${options.out}`);
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }

  console.log(`Stress: ${options.runs} run(s), load ${options.load}, out ${options.out}`);
  for (const command of summary.commands) console.log(`  ${command}`);
  try {
    hogs = startLoad(options.load);
    for (let run = 1; run <= options.runs; run += 1) {
      const result = { run, passed: true, durationMs: 0, steps: [] };
      for (const step of steps) {
        const log = join(options.out, `run-${String(run).padStart(2, "0")}-${step.name}.log`);
        const outcome = await runStep({
          ...step,
          log,
          out: options.out,
          track: (value) => {
            child = value;
          },
        });
        result.steps.push(outcome);
        result.durationMs += outcome.durationMs;
        result.passed &&= outcome.passed;
      }
      summary.results.push(result);
      const failed = result.steps.flatMap((step) => step.failures);
      console.log(
        `run ${run}/${options.runs}: ${result.passed ? "pass" : "FAIL"} in ${formatDuration(result.durationMs)}` +
          (failed.length > 0 ? `\n  ${failed.join("\n  ")}` : ""),
      );
    }
  } finally {
    cleanup();
    finalize();
  }

  console.log(`\n${renderSummaryMarkdown(summary).split("\n")[0].replace(/^# /, "")}`);
  console.log(`Summary: ${join(options.out, "summary.md")}`);
  return summary.failedRuns === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
