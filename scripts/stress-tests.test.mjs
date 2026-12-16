import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cargoCommand,
  extractCargoFailures,
  extractNpmFailures,
  formatDuration,
  groupFailures,
  parseArgs,
  renderSummaryMarkdown,
} from "./stress-tests.mjs";

const now = new Date("2026-12-16T09:05:07.123Z");

test("defaults to ten runs, no load, cargo only and a timestamped out directory", () => {
  const options = parseArgs([], { now, root: "/repo" });
  assert.deepEqual(options, {
    runs: 10,
    load: 0,
    cargo: true,
    npm: false,
    out: "/repo/target/stress/20261216T090507Z",
    cargoArgs: [],
    help: false,
  });
});

test("parses runs, load, npm, out and extra cargo arguments", () => {
  const options = parseArgs(
    ["--runs", "3", "--load", "12", "--npm", "--out", "stress/a", "--", "-p", "x", "--", "--ignored"],
    { now, root: "/repo", cwd: "/work" },
  );
  assert.equal(options.runs, 3);
  assert.equal(options.load, 12);
  assert.equal(options.cargo, true);
  assert.equal(options.npm, true);
  assert.equal(options.out, "/work/stress/a");
  assert.deepEqual(options.cargoArgs, ["-p", "x", "--", "--ignored"]);
});

test("--npm-only skips cargo", () => {
  const options = parseArgs(["--npm-only"], { now, root: "/repo" });
  assert.equal(options.cargo, false);
  assert.equal(options.npm, true);
});

test("rejects bad arguments", () => {
  const cases = [
    [["--runs", "0"], /--runs/],
    [["--runs", "two"], /--runs/],
    [["--runs"], /--runs/],
    [["--load", "-1"], /--load/],
    [["--load", "1.5"], /--load/],
    [["--out"], /--out/],
    [["--npm", "--npm-only"], /--npm-only/],
    [["--npm-only", "--", "-p", "x"], /cargo/],
    [["--fast"], /unknown argument --fast/],
  ];
  for (const [args, message] of cases) {
    assert.throws(() => parseArgs(args, { now, root: "/repo" }), message, args.join(" "));
  }
});

test("--help is recognised", () => {
  assert.equal(parseArgs(["--help"], { now, root: "/repo" }).help, true);
});

test("cargo runs the workspace unless the extra arguments select packages", () => {
  assert.deepEqual(cargoCommand([]), ["test", "--workspace", "--locked", "--no-fail-fast"]);
  assert.deepEqual(cargoCommand(["--", "--ignored"]), [
    "test",
    "--workspace",
    "--locked",
    "--no-fail-fast",
    "--",
    "--ignored",
  ]);
  for (const select of [["-p", "x"], ["-px"], ["--package", "x"], ["--package=x"]]) {
    assert.deepEqual(cargoCommand(select), ["test", "--locked", "--no-fail-fast", ...select]);
  }
  // A test binary's own `-p`-looking argument after `--` is not a package.
  assert.deepEqual(cargoCommand(["--", "-p"]), [
    "test",
    "--workspace",
    "--locked",
    "--no-fail-fast",
    "--",
    "-p",
  ]);
});

const workspaceOutput = `   Compiling cloudless-core v0.3.1 (/repo/crates/cloudless-core)
    Finished \`test\` profile [unoptimized + debuginfo] target(s) in 41.20s
     Running unittests src/lib.rs (target/debug/deps/cloudless_core-cecf216b0a1440d1)

running 3 tests
test runtime::tests::ok ... ok
test runtime::tests::bad_one ... FAILED
test runtime::tests::bad_two ... FAILED

failures:

---- runtime::tests::bad_one stdout ----

thread 'runtime::tests::bad_one' (68232531) panicked at src/lib.rs:4:28:
assertion \`left == right\` failed: nope
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace

---- runtime::tests::bad_two stdout ----

thread 'runtime::tests::bad_two' panicked at src/lib.rs:9:5:
boom

failures:
    runtime::tests::bad_one
    runtime::tests::bad_two

test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`-p cloudless-core --lib\`
     Running tests/abort.rs (target/debug/deps/abort-837700158fe45f63)

running 1 test
error: test failed, to rerun pass \`-p cloudless-core --test abort\`

Caused by:
  process didn't exit successfully: \`/repo/target/debug/deps/abort-837700158fe45f63\` (signal: 6, SIGABRT: process abort signal)
     Running tests/blob_storage.rs (target/debug/deps/blob_storage-1f18b9cd460d11c9)

running 2 tests
test fine ... ok
test downloads_wait_for_a_peer ... FAILED

failures:

---- downloads_wait_for_a_peer stdout ----

thread 'downloads_wait_for_a_peer' panicked at tests/blob_storage.rs:1:26:
test ... FAILED inside captured output is not a test line

failures:
    downloads_wait_for_a_peer

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`-p cloudless-core --test blob_storage\`
     Running tests/healthy.rs (target/debug/deps/healthy-0123456789abcdef)

running 1 test
test fine ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

   Doc-tests cloudless_core

running 1 test
test crates/cloudless-core/src/lib.rs - open (line 12) ... FAILED

failures:

---- crates/cloudless-core/src/lib.rs - open (line 12) stdout ----
error: doctest failed

failures:
    crates/cloudless-core/src/lib.rs - open (line 12)

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s

error: test failed, to rerun pass \`-p cloudless-core --doc\`
error: 4 targets failed:
    \`-p cloudless-core --lib\`
    \`-p cloudless-core --test abort\`
    \`-p cloudless-core --test blob_storage\`
    \`-p cloudless-core --doc\`
`;

test("extracts failed tests from every binary, named by the target that reruns them", () => {
  assert.deepEqual(extractCargoFailures(workspaceOutput), [
    "-p cloudless-core --lib: runtime::tests::bad_one",
    "-p cloudless-core --lib: runtime::tests::bad_two",
    "-p cloudless-core --test abort: (test binary crashed: signal: 6, SIGABRT: process abort signal)",
    "-p cloudless-core --test blob_storage: downloads_wait_for_a_peer",
    "-p cloudless-core --doc: crates/cloudless-core/src/lib.rs - open (line 12)",
  ]);
});

test("a failure named only in the failures list or a panic header is still found", () => {
  const output = `     Running tests/a.rs (target/debug/deps/a-0123456789abcdef)

running 2 tests

failures:

---- only_in_panic stdout ----
thread 'only_in_panic' panicked at tests/a.rs:1:1:
boom

failures:
    only_in_list
    only_in_panic

test result: FAILED. 0 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;
  // No rerun hint (the output was cut short): the binary's file name stands in.
  assert.deepEqual(extractCargoFailures(output), ["a: only_in_panic", "a: only_in_list"]);
});

test("a build failure or unexplained cargo failure is reported, not lost", () => {
  const build = `   Compiling x v0.1.0
error[E0425]: cannot find value \`y\` in this scope
error: could not compile \`x\` (lib test) due to 1 previous error
`;
  assert.deepEqual(extractCargoFailures(build, { exitCode: 101 }), ["cargo: (build failed)"]);
  assert.deepEqual(extractCargoFailures("", { exitCode: 101 }), ["cargo: (failed with no test named; see log)"]);
  assert.deepEqual(extractCargoFailures("", { exitCode: 0 }), []);
  assert.deepEqual(extractCargoFailures("", { exitCode: null, signal: "SIGKILL" }), [
    "cargo: (failed with no test named; see log)",
  ]);
});

test("extracts failed node:test and Vitest tests from npm test output", () => {
  const output = `✔ parses arguments (1.2ms)
✖ renders the summary (3.4ms)
ℹ tests 2
✖ failing tests:

test at scripts/stress-tests.test.mjs:1:1
✖ renders the summary (3.4ms)
  AssertionError [ERR_ASSERTION]: nope

 FAIL  src/index.test.ts > Documents > keeps the draft
 ❯ src/index.test.ts (4 tests | 1 failed) 20ms
`;
  assert.deepEqual(extractNpmFailures(output, { exitCode: 1 }), [
    "npm test: renders the summary",
    "npm test: src/index.test.ts > Documents > keeps the draft",
  ]);
  assert.deepEqual(extractNpmFailures("npm error code 1", { exitCode: 1 }), [
    "npm test: (failed with no test named; see log)",
  ]);
  assert.deepEqual(extractNpmFailures("✖ old noise", { exitCode: 0 }), []);
});

test("groups failures by name with counts and the runs they failed in", () => {
  const results = [
    { run: 1, steps: [{ failures: ["a: x", "a: y"] }] },
    { run: 2, steps: [{ failures: [] }] },
    { run: 3, steps: [{ failures: ["a: y"] }, { failures: ["npm test: z"] }] },
  ];
  assert.deepEqual(groupFailures(results), [
    { name: "a: y", count: 2, runs: [1, 3] },
    { name: "a: x", count: 1, runs: [1] },
    { name: "npm test: z", count: 1, runs: [3] },
  ]);
});

test("formats durations for people", () => {
  assert.equal(formatDuration(900), "0.9s");
  assert.equal(formatDuration(42_340), "42.3s");
  assert.equal(formatDuration(125_000), "2m 05s");
  assert.equal(formatDuration(3_725_000), "1h 02m 05s");
});

test("renders a shareable Markdown summary", () => {
  const summary = {
    startedAt: "2026-12-16T09:05:07.123Z",
    finishedAt: "2026-12-16T10:00:00.000Z",
    interrupted: false,
    host: { platform: "darwin", release: "27.0.0", arch: "arm64", cpus: 12 },
    commit: { sha: "3c9a467abc", dirty: true },
    load: 8,
    requestedRuns: 2,
    completedRuns: 2,
    passedRuns: 1,
    failedRuns: 1,
    commands: ["cargo test --workspace --locked --no-fail-fast"],
    results: [
      {
        run: 1,
        passed: true,
        durationMs: 61_000,
        steps: [{ name: "cargo", passed: true, durationMs: 61_000, log: "run-01-cargo.log", failures: [] }],
      },
      {
        run: 2,
        passed: false,
        durationMs: 59_500,
        steps: [
          {
            name: "cargo",
            passed: false,
            durationMs: 59_500,
            log: "run-02-cargo.log",
            failures: ["-p cloudless-core --lib: a | b"],
          },
        ],
      },
    ],
    failures: [{ name: "-p cloudless-core --lib: a | b", count: 1, runs: [2] }],
  };
  const markdown = renderSummaryMarkdown(summary);
  assert.match(markdown, /^# Stress run: 1 of 2 runs failed$/m);
  assert.match(markdown, /\| OS \| darwin 27\.0\.0 \(arm64\) \|/);
  assert.match(markdown, /\| CPUs \| 12 \|/);
  assert.match(markdown, /\| Commit \| `3c9a467abc` \(dirty\) \|/);
  assert.match(markdown, /\| Load processes \| 8 \|/);
  assert.match(markdown, /\| 1 \| pass \| 1m 01s \| cargo: pass \(`run-01-cargo\.log`\) \|/);
  assert.match(markdown, /\| 2 \| FAIL \| 59\.5s \| cargo: FAIL \(`run-02-cargo\.log`\) \|/);
  // Pipes in test names cannot break the table.
  assert.match(markdown, /\| `-p cloudless-core --lib: a \\\| b` \| 1 \| 2 \|/);

  const clean = renderSummaryMarkdown({
    ...summary,
    interrupted: true,
    commit: { sha: "3c9a467abc", dirty: false },
    completedRuns: 1,
    passedRuns: 1,
    failedRuns: 0,
    results: summary.results.slice(0, 1),
    failures: [],
  });
  assert.match(clean, /^# Stress run: 1 of 1 runs passed \(interrupted after 1 of 2\)$/m);
  assert.match(clean, /\| Commit \| `3c9a467abc` \(clean\) \|/);
  assert.match(clean, /No failures\./);
});
