import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkTestSleeps,
  findBareSleeps,
  findScriptTimingProblems,
  findTimingProblems,
  isScriptTestFile,
  isTestFile,
  maskJavaScript,
  repositoryRoot,
  testModuleFiles,
  testRegions,
} from "./check-test-sleeps.mjs";

test("every sleep in the repository's tests is anchored or explained", async () => {
  assert.deepEqual(await checkTestSleeps(repositoryRoot), []);
});

test("recognizes test files wherever they live", () => {
  assert.equal(isTestFile("crates/x/tests/a.rs"), true);
  assert.equal(isTestFile("packages/x/backend/tests/support/harness.rs"), true);
  assert.equal(isTestFile("tests/system/tests/a.rs"), true);
  assert.equal(isTestFile("crates/x/src/onboarding/tests/a.rs"), true);
  assert.equal(isTestFile("crates/x/src/runtime/runtime_tests/a.rs"), true);
  assert.equal(isTestFile("crates/x/src/runtime/mod.rs"), false);
  assert.equal(isTestFile("scripts/tests/a.mjs"), false);
});

test("a bare sleep before an assertion fails", () => {
  const source = `#[tokio::test]
async fn a_thing_happens() {
    start().await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(happened());
}
`;
  const problems = findBareSleeps("crates/x/tests/a.rs", source);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /crates\/x\/tests\/a\.rs:4/);
});

test("a sleep inside a waiting helper passes", () => {
  const source = `async fn eventually(condition: impl Fn() -> bool) {
    while !condition() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn wait_for_marker() {
    tokio::time::sleep(Duration::from_millis(10)).await;
}

async fn poll_until() {
    tokio::time::sleep(Duration::from_millis(10)).await;
}
`;
  assert.deepEqual(findBareSleeps("crates/x/tests/a.rs", source), []);
});

test("each remaining marker excuses the sleep beside it", () => {
  for (const marker of ["poll-interval", "negative-wait", "simulated-delay"]) {
    const source = `#[tokio::test]
async fn a_thing() {
    // ${marker}: because of a stated reason.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(true);
}
`;
    assert.deepEqual(findBareSleeps("crates/x/tests/a.rs", source), [], marker);
  }
});

test("an unrelated comment does not excuse a sleep", () => {
  const source = `#[tokio::test]
async fn a_thing() {
    // give it a moment
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(true);
}
`;
  assert.equal(findBareSleeps("crates/x/tests/a.rs", source).length, 1);
});

test("the settle marker is retired: it excuses nothing and is itself a problem", () => {
  const source = `#[tokio::test]
async fn a_thing() {
    // settle: lets the request reach the Backend.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(true);
}
`;
  const problems = findTimingProblems("crates/x/tests/a.rs", source);
  assert.equal(problems.length, 2);
  assert.ok(problems.some((problem) => /a\.rs:3 .*settle/.test(problem)));
  assert.ok(problems.some((problem) => /a\.rs:4 a fixed sleep/.test(problem)));
});

test("an inline #[cfg(test)] module in src/ is scanned and the rest of the file is not", () => {
  const source = `pub async fn backoff() {
    tokio::time::sleep(Duration::from_millis(100)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_thing() {
        let text = "a } brace in a string";
        let _ = '}';
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(true);
    }
}

fn after<'a>(value: &'a str) -> &'a str {
    std::thread::sleep(Duration::from_millis(1));
    value
}
`;
  const problems = findTimingProblems("crates/x/src/thing.rs", source);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /crates\/x\/src\/thing\.rs:13 /);
});

test("a #[cfg(test)] item outside a module is scanned too", () => {
  const source = `#[cfg(test)]
pub(crate) async fn nudge() {
    tokio::time::sleep(Duration::from_millis(100)).await;
}
`;
  assert.equal(findTimingProblems("crates/x/src/thing.rs", source).length, 1);
});

test("feature-only and not(test) items in src/ are not test code", () => {
  const source = `#[cfg(feature = "test-hooks")]
async fn hook() {
    tokio::time::sleep(Duration::from_millis(100)).await;
}

#[cfg(not(test))]
async fn real() {
    tokio::time::sleep(Duration::from_millis(100)).await;
}
`;
  assert.deepEqual(testRegions("crates/x/src/thing.rs", source), []);
  assert.deepEqual(findTimingProblems("crates/x/src/thing.rs", source), []);
});

test("an out-of-line #[cfg(test)] module resolves to its file", () => {
  assert.deepEqual(
    testModuleFiles("crates/x/src/lib.rs", "#[cfg(test)]\nmod tests;\n"),
    ["crates/x/src/tests.rs", "crates/x/src/tests/mod.rs"],
  );
  assert.deepEqual(
    testModuleFiles("crates/x/src/update/transport.rs", "#[cfg(test)]\nmod tests;\n"),
    ["crates/x/src/update/transport/tests.rs", "crates/x/src/update/transport/tests/mod.rs"],
  );
  assert.deepEqual(
    testModuleFiles("crates/x/src/lib.rs", "#[cfg(test)]\n#[path = \"../support/dir.rs\"]\nmod dir;\n"),
    ["crates/x/support/dir.rs"],
  );
  assert.deepEqual(testModuleFiles("crates/x/src/lib.rs", "mod tests;\n"), []);
});

test("a short timeout whose Err is expected is an absence proof and needs negative-wait", () => {
  const unmarked = `#[tokio::test]
async fn nothing_arrives() {
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err()
    );
}
`;
  const problems = findTimingProblems("crates/x/tests/a.rs", unmarked);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /a\.rs:4 .*absence/);

  const marked = unmarked.replace(
    "    assert!(\n",
    "    // negative-wait: no event exists for nothing arriving.\n    assert!(\n",
  );
  assert.deepEqual(findTimingProblems("crates/x/tests/a.rs", marked), []);
});

test("a timeout bound to a later is_err check is an absence proof", () => {
  const source = `#[tokio::test]
async fn waits_for_the_lock() {
    let early = timeout(Duration::from_millis(50), task).await;
    assert!(early.is_err(), "it waited");
}
`;
  assert.equal(findTimingProblems("crates/x/tests/a.rs", source).length, 1);
});

test("a timeout bound with is_ok() and later asserted false is an absence proof", () => {
  const unmarked = `#[tokio::test]
async fn replacement_waits() {
    let overtook = tokio::time::timeout(Duration::from_millis(100), &mut replacement)
        .await
        .is_ok();
    release();
    assert!(
        !overtook,
        "replacement overtook the running write"
    );
}
`;
  const problems = findTimingProblems("crates/x/tests/a.rs", unmarked);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /a\.rs:3 .*absence/);

  const marked = unmarked.replace(
    "    let overtook",
    "    // negative-wait: no event exists for the replacement not finishing.\n    let overtook",
  );
  assert.deepEqual(findTimingProblems("crates/x/tests/a.rs", marked), []);

  const expected = `#[tokio::test]
async fn replacement_finishes() {
    let finished = tokio::time::timeout(Duration::from_secs(10), &mut replacement)
        .await
        .is_ok();
    assert!(finished, "replacement finished");
}
`;
  assert.deepEqual(findTimingProblems("crates/x/tests/a.rs", expected), [], "asserting is_ok() true is a failure bound");
});

test("a timeout matched against Err(_) is an absence proof", () => {
  const inline = `#[tokio::test]
async fn nothing_arrives() {
    assert!(matches!(
        tokio::time::timeout(Duration::from_millis(100), events.recv()).await,
        Err(_)
    ));
}
`;
  const problems = findTimingProblems("crates/x/tests/a.rs", inline);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /a\.rs:4 .*absence/);

  const bound = `#[tokio::test]
async fn nothing_arrives() {
    let early = tokio::time::timeout(Duration::from_millis(100), events.recv()).await;
    assert!(matches!(early, Err(_)));
}
`;
  assert.equal(findTimingProblems("crates/x/tests/a.rs", bound).length, 1);
  assert.deepEqual(
    findTimingProblems("crates/x/tests/a.rs", bound.replace("    let early", "    // negative-wait: nothing may arrive.\n    let early")),
    [],
  );

  const ok = `#[tokio::test]
async fn something_arrives() {
    assert!(matches!(tokio::time::timeout(Duration::from_secs(10), events.recv()).await, Ok(Some(_))));
}
`;
  assert.deepEqual(findTimingProblems("crates/x/tests/a.rs", ok), []);
});

test("a poll-interval marker does not excuse an absence proof", () => {
  const source = `#[tokio::test]
async fn nothing_arrives() {
    // poll-interval: wrong marker for an absence proof.
    assert!(timeout(Duration::from_millis(100), events.recv()).await.is_err());
}
`;
  assert.equal(findTimingProblems("crates/x/tests/a.rs", source).length, 1);
});

test("a timeout used as a failure bound is not an absence proof", () => {
  const source = `#[tokio::test]
async fn something_arrives() {
    let event = timeout(Duration::from_secs(10), events.recv())
        .await
        .expect("an event arrives");
    assert!(event.is_ok());
}
`;
  assert.deepEqual(findTimingProblems("crates/x/tests/a.rs", source), []);
});

test("recv_timeout whose Err is expected is an absence proof", () => {
  const source = `#[test]
fn nothing_is_sent() {
    assert!(receiver.recv_timeout(Duration::from_millis(100)).is_err());
}
`;
  const problems = findTimingProblems("crates/x/tests/a.rs", source);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /a\.rs:3 .*absence/);

  const bound = `#[test]
fn something_is_sent() {
    receiver.recv_timeout(Duration::from_secs(5)).unwrap();
}
`;
  assert.deepEqual(findTimingProblems("crates/x/tests/a.rs", bound), []);
});

test("select! against a timer that does not fail is an absence proof", () => {
  const source = `#[tokio::test]
async fn stays_quiet() {
    tokio::select! {
        _ = events.recv() => panic!("no event"),
        // negative-wait: the window in which nothing may arrive.
        () = tokio::time::sleep(Duration::from_millis(100)) => {}
    }
}
`;
  assert.deepEqual(findTimingProblems("crates/x/tests/a.rs", source), []);

  const unmarked = source.replace(
    "        // negative-wait: the window in which nothing may arrive.\n",
    "        // simulated-delay: wrong marker for an absence proof.\n",
  );
  const problems = findTimingProblems("crates/x/tests/a.rs", unmarked);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /a\.rs:3 .*absence/);
});

test("select! whose timer branch fails the test is a deadline, not an absence proof", () => {
  const source = `async fn wait_for_event() {
    tokio::select! {
        event = events.recv() => event,
        () = tokio::time::sleep(Duration::from_secs(10)) => panic!("timed out"),
    }
}
`;
  assert.deepEqual(findTimingProblems("crates/x/tests/a.rs", source), []);
});

test("recognizes TypeScript and JavaScript test files", () => {
  for (const file of ["a/b.test.ts", "a/b.test.tsx", "scripts/x.test.js", "scripts/x.integration.test.mjs"]) {
    assert.equal(isScriptTestFile(file), true, file);
  }
  for (const file of ["a/b.ts", "a/test-support/fake.ts", "scripts/x.mjs", "crates/x/tests/a.rs"]) {
    assert.equal(isScriptTestFile(file), false, file);
  }
});

test("JavaScript masking hides comments, strings, templates and regular expressions", () => {
  const source = `const a = "setTimeout(r, 5)"; // setTimeout(r, 5)
const b = \`setTimeout(r, \${5})\`;
const c = /"/.test(a) ? 1 : 2; /* setTimeout(r, 5) */
setTimeout(r, 0);
`;
  const masked = maskJavaScript(source);
  assert.equal(masked.length, source.length);
  assert.equal(masked.split("\n").length, source.split("\n").length);
  assert.equal((masked.match(/setTimeout/g) ?? []).length, 1);
  assert.match(masked.split("\n")[3], /^setTimeout\(r, 0\);$/);
});

test("a real-time setTimeout wait in a TypeScript test fails", () => {
  const source = `it("saves", async () => {
  type("Hello");
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect(saved()).toBe(true);
});
`;
  const problems = findScriptTimingProblems("a/b.test.ts", source);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /a\/b\.test\.ts:3 .*fake timers/);

  const named = source.replace("350", "SAVE_DELAY_MS + 50");
  assert.equal(findScriptTimingProblems("a/b.test.ts", named).length, 1);
  const interval = source.replace("setTimeout(resolve, 350)", "setInterval(resolve, 10)");
  assert.equal(findScriptTimingProblems("a/b.test.ts", interval).length, 1);
  const global = source.replace("setTimeout(", "globalThis.setTimeout(");
  assert.equal(findScriptTimingProblems("a/b.test.ts", global).length, 1);
});

test("zero-delay drain ticks stay allowed", () => {
  const source = `function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
async function drain() {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setTimeout(resolve));
  await new Promise(setTimeout);
}
`;
  assert.deepEqual(findScriptTimingProblems("a/b.test.ts", source), []);
});

test("sleep and delay helpers with a real delay fail, and timers/promises imports count", () => {
  const source = `import { setTimeout as pause } from "node:timers/promises";
test("x", async () => {
  await sleep(100);
  await delay(20);
  await pause(5);
  await sleep(0);
});
`;
  const problems = findScriptTimingProblems("scripts/x.test.mjs", source);
  assert.deepEqual(problems.map((problem) => /:(\d+) /.exec(problem)[1]), ["3", "4", "5"]);
});

test("a Date.now() deadline poll is a real-time wait", () => {
  const source = `async function within(done, milliseconds = 2000) {
  const deadline = Date.now() + milliseconds;
  while (!done() && Date.now() < deadline) await tick();
}
`;
  const problems = findScriptTimingProblems("a/b.test.ts", source);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /b\.test\.ts:3 .*deadline/);

  const measured = `const start = performance.now();
run();
expect(performance.now() - start).toBeLessThan(10_000);
`;
  assert.deepEqual(findScriptTimingProblems("a/b.test.ts", measured), []);
});

test("a wait under Vitest fake timers is deterministic and passes", () => {
  const inline = `it("saves", async () => {
  vi.useFakeTimers();
  await new Promise((resolve) => setTimeout(resolve, 350));
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 350));
});
`;
  const problems = findScriptTimingProblems("a/b.test.ts", inline);
  assert.equal(problems.length, 1, "only the wait after useRealTimers is real");
  assert.match(problems[0], /b\.test\.ts:5 /);

  const hooked = `describe("debounced", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it("saves", async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
});
describe("other", () => {
  it("waits", async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
});
`;
  const outside = findScriptTimingProblems("a/b.test.ts", hooked);
  assert.equal(outside.length, 1, "beforeEach fakes its describe only");
  assert.match(outside[0], /b\.test\.ts:10 /);

  const expression = hooked.replace("beforeEach(() => { vi.useFakeTimers(); });", "beforeEach(() => vi.useFakeTimers());");
  assert.equal(findScriptTimingProblems("a/b.test.ts", expression).length, 1);

  const fileWideButLater = `it("a", async () => {
  await new Promise((resolve) => setTimeout(resolve, 350));
});
it("b", () => {
  vi.useFakeTimers();
});
`;
  assert.equal(findScriptTimingProblems("a/b.test.ts", fileWideButLater).length, 1, "a later test's fake timers do not cover an earlier wait");
});

test("a marker excuses a real-time wait in a script test", () => {
  const source = `class SlowBackend {
  close() {
    // simulated-delay: the Backend releases a closed stream late.
    setTimeout(release, this.releaseAfterMs);
  }
}
`;
  assert.deepEqual(findScriptTimingProblems("a/b.test.ts", source), []);
  assert.equal(findScriptTimingProblems("a/b.test.ts", source.replace("// simulated-delay:", "// later:")).length, 1);
});

test("a node:test timeout option is a failure bound, not a wait", () => {
  const source = `test("builds a generated project", { timeout: 900_000 }, async () => {
  await build();
});
const timers = { setTimeout: (callback, ms) => { pending.push({ callback, ms }); return 1; } };
`;
  assert.deepEqual(findScriptTimingProblems("scripts/create-package.integration.test.mjs", source), []);
});
