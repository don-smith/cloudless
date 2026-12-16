import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
export const repositoryRoot = resolve(dirname(scriptPath), "..");

// A fixed sleep before an assertion is a guess about how fast the machine is.
// It passes on a quiet laptop and fails in a loaded suite, and the failure
// looks like a product bug. A test waits for the event it is about instead.
//
// Four sleeps are legitimate and this rule names each of them:
//  - inside a waiting helper, which is how an event-anchored wait is built;
//  - `// poll-interval:` the interval of an inline polling loop that is bounded
//    by its own deadline;
//  - `// negative-wait:` a bounded window for proving something did NOT happen,
//    or a backoff between retries, neither of which has an event to wait on;
//  - `// simulated-delay:` a delay inside a fixture standing in for slow work,
//    which is the subject of the test rather than a guess about timing.
//
// `// settle:` (letting in-flight work "reach" a point) is retired: it is a
// guess by definition. A test waits for an acknowledgement instead, such as a
// fixture's "request received" signal, a held handler, or observable state.
//
// An absence proof is a wait whose timing out is the expected outcome: a short
// `timeout(...)` or `recv_timeout(...)` whose `Err` the test expects, or a
// `select!` whose timer branch does not fail the test. Each carries
// `// negative-wait:` so a reader knows the window proves only "not yet".
//
// Test code is every `.rs` file under a `tests/` or `*_tests/` directory, every
// file an out-of-line `#[cfg(test)] mod` resolves to, and every
// `#[cfg(test)]` item (usually `mod tests { … }`) inside other `src/` files.
export const WAITING_HELPERS = /^(eventually|poll_\w*|wait_\w*|.*_until|.*_within)$/;
export const MARKERS = ["// poll-interval:", "// negative-wait:", "// simulated-delay:"];
export const ABSENCE_MARKER = "// negative-wait:";
const SETTLE_MARKER = /\/\/\s*settle:/;

// A Rust file under a `tests/` or `*_tests/` directory is test code.
export function isTestFile(file) {
  if (!file.endsWith(".rs")) return false;
  return file
    .split("/")
    .slice(0, -1)
    .some((segment) => segment === "tests" || segment.endsWith("_tests"));
}

// Blank out comments, string and character literals, keeping offsets and
// newlines, so brace matching and call detection only see code.
export function maskRust(text) {
  const out = text.split("");
  const blank = (from, to) => {
    for (let index = from; index < to; index += 1) {
      if (out[index] !== "\n") out[index] = " ";
    }
  };
  let index = 0;
  while (index < text.length) {
    const rest = text.slice(index, index + 3);
    if (rest.startsWith("//")) {
      const end = text.indexOf("\n", index);
      const stop = end === -1 ? text.length : end;
      blank(index, stop);
      index = stop;
    } else if (rest.startsWith("/*")) {
      let depth = 0;
      let cursor = index;
      while (cursor < text.length) {
        if (text.startsWith("/*", cursor)) {
          depth += 1;
          cursor += 2;
        } else if (text.startsWith("*/", cursor)) {
          depth -= 1;
          cursor += 2;
          if (depth === 0) break;
        } else cursor += 1;
      }
      blank(index, cursor);
      index = cursor;
    } else if (/^b?r#*"/.test(text.slice(index, index + 8)) && !/[A-Za-z0-9_]/.test(text[index - 1] ?? "")) {
      const opening = /^b?r(#*)"/.exec(text.slice(index, index + 260));
      const closing = `"${opening[1]}`;
      const start = index + opening[0].length;
      const end = text.indexOf(closing, start);
      const stop = end === -1 ? text.length : end + closing.length;
      blank(start, stop - closing.length);
      index = stop;
    } else if (text[index] === '"') {
      let cursor = index + 1;
      while (cursor < text.length && text[cursor] !== '"') cursor += text[cursor] === "\\" ? 2 : 1;
      blank(index + 1, cursor);
      index = cursor + 1;
    } else if (text[index] === "'") {
      const literal = /^'(\\u\{[0-9A-Fa-f]+\}|\\x[0-9A-Fa-f]{2}|\\.|[^\\'\n])'/u.exec(text.slice(index, index + 12));
      if (literal) {
        blank(index + 1, index + literal[0].length - 1);
        index += literal[0].length;
      } else index += 1;
    } else index += 1;
  }
  return out.join("");
}

function lineAt(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

function lineStarts(text) {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) if (text[index] === "\n") starts.push(index + 1);
  return starts;
}

function matching(masked, open) {
  const pairs = { "{": "}", "(": ")", "[": "]" };
  const stack = [];
  for (let index = open; index < masked.length; index += 1) {
    const character = masked[index];
    if (pairs[character]) stack.push(pairs[character]);
    else if (character === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return index;
    }
  }
  return masked.length - 1;
}

// `cfg(test)` and `cfg(all(test, …))` are test-only; `any(test, …)` also
// compiles outside tests and `not(test)` never compiles in them.
function isTestPredicate(predicate) {
  const compact = predicate.replace(/\s+/g, "");
  return compact === "test" || /^all\((test,|.*,test[,)])/.test(compact);
}

const CFG = /#\[cfg\(/g;
const ITEM_START =
  /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern(?:\s+"[^"]*")?|default)\s+)*(?:fn|mod|impl|struct|enum|union|trait|type|use|static|const|macro_rules!)\b/;

function testItems(masked) {
  const items = [];
  CFG.lastIndex = 0;
  for (let match = CFG.exec(masked); match; match = CFG.exec(masked)) {
    const open = match.index + match[0].length - 1;
    const close = matching(masked, open);
    if (!isTestPredicate(masked.slice(open + 1, close))) continue;
    let cursor = masked.indexOf("]", close) + 1;
    // Skip further attributes on the same item.
    for (;;) {
      while (/\s/.test(masked[cursor] ?? "")) cursor += 1;
      if (masked[cursor] !== "#") break;
      cursor = matching(masked, masked.indexOf("[", cursor)) + 1;
    }
    // An item (fn, mod, impl, …) ends at its body or at `;`. Anything else
    // under the attribute (a field, a statement, an argument) ends at the
    // first `,`, `;` or unbalanced closer.
    const item = ITEM_START.test(masked.slice(cursor, cursor + 40));
    let depth = 0;
    let end = cursor;
    while (end < masked.length) {
      const character = masked[end];
      if (item) {
        if (character === "(" || character === "[") depth += 1;
        else if (character === ")" || character === "]") depth -= 1;
        else if (depth === 0 && (character === "{" || character === ";")) break;
      } else {
        if (character === "(" || character === "[" || character === "{") depth += 1;
        else if (character === ")" || character === "]" || character === "}") {
          if (depth === 0) break;
          depth -= 1;
        } else if (depth === 0 && (character === "," || character === ";")) break;
      }
      end += 1;
    }
    items.push({ attribute: match.index, itemStart: cursor, terminator: end, statement: !item });
  }
  return items;
}

// Line ranges (0-based, inclusive) of test code in a Rust file.
export function testRegions(file, text) {
  const lines = text.split("\n");
  if (isTestFile(file)) return [[0, lines.length - 1]];
  const masked = maskRust(text);
  const starts = lineStarts(text);
  const regions = [];
  for (const { attribute, terminator, statement } of testItems(masked)) {
    if (!statement && masked[terminator] !== "{") continue;
    const close = statement ? terminator : matching(masked, terminator);
    const region = [lineAt(starts, attribute), lineAt(starts, close)];
    const last = regions[regions.length - 1];
    if (last && region[0] <= last[1]) last[1] = Math.max(last[1], region[1]);
    else regions.push(region);
  }
  return regions;
}

// Files that an out-of-line `#[cfg(test)] mod name;` in `file` resolves to.
export function testModuleFiles(file, text) {
  const masked = maskRust(text);
  const files = [];
  for (const { attribute, itemStart, terminator, statement } of testItems(masked)) {
    if (statement || masked[terminator] !== ";") continue;
    const declaration = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(
      masked.slice(itemStart, terminator),
    );
    if (!declaration) continue;
    const path = /#\[path\s*=\s*"([^"]+)"\s*\]/.exec(text.slice(attribute, itemStart));
    if (path) {
      files.push(posix.normalize(posix.join(posix.dirname(file), path[1])));
      continue;
    }
    const stem = basename(file, ".rs");
    const directory = ["mod", "lib", "main"].includes(stem)
      ? posix.dirname(file)
      : posix.join(posix.dirname(file), stem);
    files.push(posix.join(directory, `${declaration[1]}.rs`), posix.join(directory, declaration[1], "mod.rs"));
  }
  return files;
}

function enclosingFunction(lines, at) {
  for (let index = at; index >= 0; index -= 1) {
    const match = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(lines[index]);
    if (match) return match[1];
  }
  return null;
}

function hasMarker(lines, from, to, markers) {
  const nearby = lines.slice(Math.max(0, from), to + 1).join("\n");
  return markers.some((marker) => nearby.includes(marker));
}

function inRegions(regions, line) {
  return regions.some(([from, to]) => line >= from && line <= to);
}

function sleepProblems(file, lines, maskedLines, regions) {
  const problems = [];
  for (const [index, line] of maskedLines.entries()) {
    if (!inRegions(regions, index)) continue;
    if (!/(^|[^A-Za-z0-9_])sleep\s*\(/.test(line)) continue;
    const helper = enclosingFunction(lines, index);
    if (helper !== null && WAITING_HELPERS.test(helper)) continue;
    if (hasMarker(lines, index - 2, index + 2, MARKERS)) continue;
    problems.push(
      `${file}:${index + 1} a fixed sleep in a test must be inside a waiting helper (eventually/poll_*/wait_*), or carry a \`// poll-interval:\`, \`// negative-wait:\` or \`// simulated-delay:\` comment saying why a fixed window is inherent`,
    );
  }
  return problems;
}

// The call's own result is tested for `Err`: `timeout(..).await.is_err()`,
// `rx.recv_timeout(..).is_err()`, `matches!(timeout(..).await, Err(_))`, or the
// same through a `let` binding that a later assertion tests. A binding of
// `.is_ok()` that is later asserted false (`assert!(!x, ..)`) is the same proof.
// A chain that unwraps the result first (`.expect(..)`) makes the timeout a
// failure bound instead.
const EXPECTS_ERR = /^(?:\s*\.await)?\s*(?:\.(?:is_err\(\)|unwrap_err\(\)|expect_err\()|,\s*Err\s*\(\s*_\s*\))/;
const ENDS_STATEMENT = /^(?:\s*\.await)?\s*;/;
const ENDS_IS_OK = /^(?:\s*\.await)?\s*\.is_ok\(\)\s*;/;
const TIMEOUT_CALL = /((?:^|[^A-Za-z0-9_])timeout|\.recv_timeout)\s*\(/g;

function absenceProblem(file, line) {
  return `${file}:${line + 1} an absence proof (a timeout, recv_timeout or select! timer whose expiry is the expected outcome) must carry a \`// negative-wait:\` comment; if the test expects something to happen, wait for that event instead`;
}

function timeoutProblems(file, text, lines, masked, regions) {
  const problems = [];
  const starts = lineStarts(text);
  TIMEOUT_CALL.lastIndex = 0;
  for (let match = TIMEOUT_CALL.exec(masked); match; match = TIMEOUT_CALL.exec(masked)) {
    const line = lineAt(starts, match.index + match[0].length - 1);
    if (!inRegions(regions, line)) continue;
    const close = matching(masked, match.index + match[0].length - 1);
    const chain = masked.slice(close + 1, close + 400);
    let end = lineAt(starts, close);
    let expectsErr = EXPECTS_ERR.test(chain);
    const boundResult = ENDS_STATEMENT.test(chain);
    if (!expectsErr && (boundResult || ENDS_IS_OK.test(chain))) {
      const statementStart = starts[lineAt(starts, match.index)];
      const binding = /\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=[^;]*$/.exec(
        masked.slice(statementStart, match.index),
      );
      if (binding) {
        const name = binding[1];
        const after = masked.slice(close + 1, starts[Math.min(starts.length - 1, end + 12)]);
        const use = new RegExp(
          boundResult
            ? `assert!\\(\\s*${name}\\.(?:is_err\\(\\)|unwrap_err\\(\\))|matches!\\(\\s*${name}\\s*,\\s*Err\\s*\\(\\s*_\\s*\\)`
            : `assert!\\(\\s*!\\s*${name}\\b`,
        ).exec(after);
        if (use) {
          expectsErr = true;
          end = lineAt(starts, close + 1 + use.index);
        }
      }
    }
    if (!expectsErr) continue;
    if (hasMarker(lines, line - 3, end, [ABSENCE_MARKER])) continue;
    problems.push(absenceProblem(file, line));
  }
  return problems;
}

const TIMER_BRANCH = /=\s*(?:[A-Za-z_:]*::)?(?:sleep|sleep_until)\s*\(|=\s*[A-Za-z_.]*\.tick\(\)/;
const FAILING_ARM = /^\s*\{?\s*(panic!|unreachable!|assert|return\s+Err|Err\(|bail!|anyhow::bail!|break\s+Err|Some\(Err)/;

function selectProblems(file, text, lines, masked, regions) {
  const problems = [];
  const starts = lineStarts(text);
  const pattern = /(^|[^A-Za-z0-9_])select!\s*[{(]/g;
  for (let match = pattern.exec(masked); match; match = pattern.exec(masked)) {
    const open = match.index + match[0].length - 1;
    const close = matching(masked, open);
    const first = lineAt(starts, match.index + match[1].length);
    const last = lineAt(starts, close);
    if (!inRegions(regions, first)) continue;
    const helper = enclosingFunction(lines, first);
    if (helper !== null && WAITING_HELPERS.test(helper)) continue;
    const body = masked.slice(open + 1, close);
    const timerArms = [];
    const branches = /=\s*(?:[A-Za-z_:]*::)?(?:sleep|sleep_until)\s*\([^]*?=>|=\s*[A-Za-z_.]*\.tick\(\)[^]*?=>/g;
    for (let branch = branches.exec(body); branch; branch = branches.exec(body)) {
      if (TIMER_BRANCH.test(branch[0])) timerArms.push(body.slice(branch.index + branch[0].length));
    }
    if (timerArms.length === 0) continue;
    if (timerArms.every((arm) => FAILING_ARM.test(arm))) continue;
    if (hasMarker(lines, first - 2, last, [ABSENCE_MARKER])) continue;
    problems.push(absenceProblem(file, first));
  }
  return problems;
}

// Every timing problem in one file. `wholeFile` marks a file that is test code
// throughout although its path does not say so (an out-of-line test module).
export function findTimingProblems(file, text, { wholeFile = false } = {}) {
  const lines = text.split("\n");
  const masked = maskRust(text);
  const maskedLines = masked.split("\n");
  const regions = wholeFile ? [[0, lines.length - 1]] : testRegions(file, text);
  const problems = [];
  for (const [index, line] of lines.entries()) {
    if (SETTLE_MARKER.test(line)) {
      problems.push(
        `${file}:${index + 1} the \`// settle:\` marker is retired: wait for an acknowledgement (a fixture "request received" signal, a held handler, or observable state) instead of letting work settle`,
      );
    }
  }
  if (regions.length === 0) return problems;
  problems.push(
    ...sleepProblems(file, lines, maskedLines, regions),
    ...timeoutProblems(file, text, lines, masked, regions),
    ...selectProblems(file, text, lines, masked, regions),
  );
  return problems.sort((left, right) => lineOf(left) - lineOf(right));
}

function lineOf(problem) {
  return Number(/:(\d+) /.exec(problem)?.[1] ?? 0);
}

// The sleep rule alone, kept for callers that only want bare sleeps.
export function findBareSleeps(file, text) {
  const lines = text.split("\n");
  const maskedLines = maskRust(text).split("\n");
  return sleepProblems(file, lines, maskedLines, testRegions(file, text));
}

// TypeScript and JavaScript tests follow the same rule. A real-time wait (a
// `setTimeout`/`setInterval` with a non-zero delay, a `sleep(ms)`/`delay(ms)`,
// or a loop bounded by a `Date.now()`/`performance.now()` deadline) runs under
// Vitest fake timers, which make it exact, or carries one of the markers above.
// A zero-delay tick (`setTimeout(resolve, 0)`) only drains queued work and does
// not depend on load, so it stays allowed. A `node:test` `{ timeout }` option is
// a failure bound on a whole test, not a wait, and is not matched.
export function isScriptTestFile(file) {
  return /\.test\.(ts|tsx|js|mjs)$/.test(file);
}

// Blank out comments, string, template and regular-expression literals,
// keeping offsets and newlines. Template substitutions are blanked too.
export function maskJavaScript(text) {
  const out = text.split("");
  const blank = (from, to) => {
    for (let index = from; index < to; index += 1) {
      if (out[index] !== "\n") out[index] = " ";
    }
  };
  // A `/` starts a regular expression where an expression may begin.
  const regexAllowed = (index) => {
    let cursor = index - 1;
    while (cursor >= 0 && /\s/.test(text[cursor])) cursor -= 1;
    if (cursor < 0) return true;
    if (/[(,=:[!&|?{};+\-*%<>~^]/.test(text[cursor])) return true;
    return /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|void|yield|await)$/.test(text.slice(Math.max(0, cursor - 8), cursor + 1));
  };
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (text.startsWith("//", index)) {
      const end = text.indexOf("\n", index);
      const stop = end === -1 ? text.length : end;
      blank(index, stop);
      index = stop;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      const stop = end === -1 ? text.length : end + 2;
      blank(index, stop);
      index = stop;
    } else if (character === '"' || character === "'" || character === "`") {
      let cursor = index + 1;
      while (cursor < text.length && text[cursor] !== character) {
        if (character !== "`" && text[cursor] === "\n") break;
        cursor += text[cursor] === "\\" ? 2 : 1;
      }
      blank(index + 1, cursor);
      index = cursor + 1;
    } else if (character === "/" && regexAllowed(index)) {
      let cursor = index + 1;
      let inClass = false;
      while (cursor < text.length && text[cursor] !== "\n") {
        if (text[cursor] === "\\") cursor += 1;
        else if (text[cursor] === "[") inClass = true;
        else if (text[cursor] === "]") inClass = false;
        else if (text[cursor] === "/" && !inClass) break;
        cursor += 1;
      }
      blank(index + 1, cursor);
      index = cursor + 1;
    } else index += 1;
  }
  return out.join("");
}

// The top-level arguments of the call whose `(` is at `open`.
function callArguments(masked, open) {
  const close = matching(masked, open);
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open + 1; index < close; index += 1) {
    const character = masked[index];
    if ("([{".includes(character)) depth += 1;
    else if (")]}".includes(character)) depth -= 1;
    else if (character === "," && depth === 0) {
      args.push(masked.slice(start, index).trim());
      start = index + 1;
    }
  }
  const last = masked.slice(start, close).trim();
  if (last !== "") args.push(last);
  return args;
}

const ZERO_DELAY = /^(?:0+(?:\.0*)?|0x0+)$/;
const FAKE_TIMERS = /\buseFakeTimers\s*\(/;
const REAL_TIMERS = /\buseRealTimers\s*\(/;
const HOOK_OPENER = /\b(beforeEach|beforeAll|afterEach|afterAll)\s*\(\s*(?:async\s+)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*$|\b(beforeEach|beforeAll|afterEach|afterAll)\s*\(\s*(?:async\s+)?function\s*\([^()]*\)\s*$/;
const HOOK_EXPRESSION = /\b(before|after)(?:Each|All)\s*\([^{}]*$/;

function timersPromisesNames(text) {
  const names = new Set();
  const imports = /import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?timers\/promises["']/g;
  for (let match = imports.exec(text); match; match = imports.exec(text)) {
    for (const part of match[1].split(",")) {
      const named = /^\s*(setTimeout|setInterval|scheduler)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part);
      if (named && named[1] !== "scheduler") names.add(named[2] ?? named[1]);
    }
  }
  return names;
}

// The real-time waits in a script test, each `{ offset, kind }`.
function findScriptWaits(text, masked) {
  const waits = [];
  const promiseTimers = timersPromisesNames(text);
  const delayFirst = new Set(["sleep", "delay", ...promiseTimers]);
  const calls = /(?<![\w$.])(?:(?:globalThis|window|self)\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\(/g;
  for (let match = calls.exec(masked); match; match = calls.exec(masked)) {
    const name = match[1];
    const open = match.index + match[0].length - 1;
    const before = masked.slice(Math.max(0, match.index - 12), match.index);
    if (/\bfunction\s*$/.test(before)) continue;
    let delay;
    if (delayFirst.has(name)) delay = callArguments(masked, open)[0];
    else if (name === "setTimeout" || name === "setInterval") delay = callArguments(masked, open)[1];
    else continue;
    if (delay === undefined || ZERO_DELAY.test(delay)) continue;
    waits.push({ offset: match.index, kind: "delay" });
  }
  const loops = /(?<![\w$.])(while|for)\s*\(/g;
  for (let match = loops.exec(masked); match; match = loops.exec(masked)) {
    const open = match.index + match[0].length - 1;
    const header = masked.slice(open, matching(masked, open) + 1);
    if (/\b(?:Date|performance)\s*\.\s*now\s*\(/.test(header)) waits.push({ offset: match.index, kind: "deadline" });
  }
  return waits.sort((left, right) => left.offset - right.offset);
}

// Whether Vitest fake timers are on at each offset. `useFakeTimers()` holds
// until `useRealTimers()` or the end of the block that called it; inside a
// `beforeEach`/`beforeAll` it holds for the enclosing block (the `describe`).
// Calls in `afterEach`/`afterAll` are teardown and change nothing.
function fakeTimerStates(masked, offsets) {
  const events = [];
  for (const [pattern, fake] of [[FAKE_TIMERS, true], [REAL_TIMERS, false]]) {
    const global = new RegExp(pattern.source, "g");
    for (let match = global.exec(masked); match; match = global.exec(masked)) events.push({ offset: match.index, fake });
  }
  const queries = offsets.map((offset, position) => ({ offset, position }));
  const points = [...events.map((event) => ({ ...event, type: "event" })), ...queries.map((query) => ({ ...query, type: "query" }))]
    .sort((left, right) => left.offset - right.offset);
  const states = new Array(offsets.length).fill(false);
  const stack = [{ fake: false, hook: null }];
  let cursor = 0;
  for (const point of points) {
    for (; cursor < point.offset; cursor += 1) {
      const character = masked[cursor];
      if (character === "{") {
        const opener = HOOK_OPENER.exec(masked.slice(Math.max(0, cursor - 120), cursor));
        const hook = opener ? (opener[1] ?? opener[2]) : null;
        stack.push({ fake: stack[stack.length - 1].fake, hook });
      } else if (character === "}" && stack.length > 1) stack.pop();
    }
    const frame = stack[stack.length - 1];
    if (point.type === "query") {
      states[point.position] = frame.fake;
      continue;
    }
    const expression = HOOK_EXPRESSION.exec(masked.slice(Math.max(0, point.offset - 120), point.offset));
    if (expression) {
      if (expression[1] === "before") frame.fake = point.fake;
    } else if (frame.hook?.startsWith("after")) {
      // Teardown.
    } else if (frame.hook?.startsWith("before")) {
      frame.fake = point.fake;
      if (stack.length > 1) stack[stack.length - 2].fake = point.fake;
    } else frame.fake = point.fake;
  }
  return states;
}

// Every timing problem in one TypeScript or JavaScript test file.
export function findScriptTimingProblems(file, text) {
  const lines = text.split("\n");
  const masked = maskJavaScript(text);
  const starts = lineStarts(text);
  const problems = [];
  const waits = findScriptWaits(text, masked);
  const fake = fakeTimerStates(masked, waits.map((wait) => wait.offset));
  for (const [position, wait] of waits.entries()) {
    if (fake[position]) continue;
    const line = lineAt(starts, wait.offset);
    if (hasMarker(lines, line - 2, line + 2, MARKERS)) continue;
    const what = wait.kind === "deadline"
      ? "a loop bounded by a wall-clock deadline (Date.now()/performance.now())"
      : "a non-zero real-time delay (setTimeout/setInterval/sleep/delay)";
    problems.push(
      `${file}:${line + 1} ${what} in a test must run under Vitest fake timers (vi.useFakeTimers() and vi.advanceTimersByTimeAsync), wait for the event itself, or carry a \`// poll-interval:\`, \`// negative-wait:\` or \`// simulated-delay:\` comment; zero-delay ticks are allowed`,
    );
  }
  return problems.sort((left, right) => lineOf(left) - lineOf(right));
}

async function trackedFiles(root) {
  const { stdout } = await execFileAsync("git", ["ls-files", "*.rs"], { cwd: root });
  return stdout.split("\n").filter((entry) => entry !== "");
}

async function trackedScriptTests(root) {
  const { stdout } = await execFileAsync(
    "git",
    ["ls-files", "*.test.ts", "*.test.tsx", "*.test.js", "*.test.mjs"],
    { cwd: root },
  );
  return stdout.split("\n").filter((entry) => entry !== "" && isScriptTestFile(entry));
}

export async function checkTestSleeps(root = repositoryRoot) {
  const files = await trackedFiles(root);
  const texts = new Map();
  for (const file of files) texts.set(file, await readFile(join(root, file), "utf8"));
  const moduleFiles = new Set();
  const moduleDirectories = [];
  for (const [file, text] of texts) {
    for (const target of testModuleFiles(file, text)) {
      moduleFiles.add(target);
      if (target.endsWith("/mod.rs")) moduleDirectories.push(`${posix.dirname(target)}/`);
    }
  }
  const problems = [];
  for (const [file, text] of texts) {
    const wholeFile = moduleFiles.has(file) || moduleDirectories.some((directory) => file.startsWith(directory));
    problems.push(...findTimingProblems(file, text, { wholeFile }));
  }
  for (const file of await trackedScriptTests(root)) {
    problems.push(...findScriptTimingProblems(file, await readFile(join(root, file), "utf8")));
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  checkTestSleeps()
    .then((problems) => {
      if (problems.length > 0) {
        console.error(problems.join("\n"));
        process.exitCode = 1;
      } else {
        console.log("Every sleep, real-time wait and absence proof in a test is event-anchored, on fake timers, or explained.");
      }
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
