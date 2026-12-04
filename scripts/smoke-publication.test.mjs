import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import ts from "typescript";
import { Window } from "happy-dom";

// Load the same mounted UI as Vite, without executing native Accessibility or loading content.
const window = new Window({ settings: { disableIframePageLoading: true } });
for (const key of ["document", "MutationObserver", "CSSStyleSheet", "HTMLElement"]) globalThis[key] = window[key];
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const url = new URL(specifier, context.parentURL);
      if (!url.pathname.endsWith(".ts") && existsSync(fileURLToPath(url) + ".ts")) return { url: url.href + ".ts", shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith("file:") && new URL(url).pathname.endsWith(".css")) {
      return { format: "module", source: `export default ${JSON.stringify(new URL(url).search === "?raw" ? readFileSync(new URL(url), "utf8") : "")};`, shortCircuit: true };
    }
    if (url.startsWith("file:") && url.endsWith(".ts")) return { format: "module", source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
    }).outputText, shortCircuit: true };
    return next(url, context);
  },
});
const { mount } = await import("../packages/exhibits-package/ui/src/index.ts");
const { createFakePackageClient, createTestMountContext } = await import("../packages/teamarness-package-ui-sdk/src/testing.ts");
const contract = JSON.parse(readFileSync(new URL("../packages/exhibits-package/ui-contract.json", import.meta.url), "utf8"));
after(async () => { hooks.deregister(); await window.happyDOM.close(); });

const smoke = ts.createSourceFile("smoke.mjs", readFileSync(new URL("./smoke-packaged-app.mjs", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
let waitSource, waitTextSource;
const stages = [];
function walk(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "waitFor") waitSource = node.getText(smoke);
  if (ts.isVariableDeclaration(node) && node.name.getText(smoke) === "waitForText") waitTextSource = node.initializer.getText(smoke);
  if (ts.isBlock(node)) {
    for (let i = 0; i < node.statements.length; i++) {
      const statement = node.statements[i];
      if (ts.isExpressionStatement(statement) && ts.isAwaitExpression(statement.expression)) {
        const call = statement.expression.expression;
        if (ts.isCallExpression(call) && call.expression.getText(smoke) === "clickInPackage" && call.arguments[0]?.text === "Share this revision") {
          stages.push([statement.getText(smoke), node.statements[i + 1].getText(smoke)].join("\n"));
        }
      }
    }
  }
  ts.forEachChild(node, walk);
}
walk(smoke);
assert.equal(stages.length, 3, "exercise every native Share stage, not a substitute sequence");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
async function settle() { for (let n = 0; n < 60; n++) await Promise.resolve(); }

async function scenario(stage, { beforeReply = false, states = ["captured", "ready", "admitted", "committed", "complete"], statusError = false, errorCode, busy = false } = {}) {
  let complete = false, operationId, statusReads = 0, clock = 0, releaseStatus, state = "captured";
  const fake = createFakePackageClient({ contract, requests: {
    "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: 4, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => ({ revision: 4, url: "teamarness-content://localhost/head/index.html" }),
    "draft.history": () => ({ incarnation: "a".repeat(32), head: 4, highWater: 4, earliestRevision: 4, revisions: [{ revision: 4, title: "Private demo",
      operation: "update", updatedAt: "2026-11-28T00:00:00Z", updatedBy: { kind: "person", identity: "e".repeat(64) }, ...(complete ? { shared: "shared" } : {}) }] }),
    // Like the Backend, pending reports the captured operation until it completes or is cancelled.
    "snapshot.publication.pending": () => ({ publication: operationId && !complete && !["complete", "cancelled"].includes(state)
      ? { operationId, state, ...(errorCode ? { errorCode } : {}) } : null }),
    "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots: [], highWater: "0".repeat(64), showArchived: false }),
    "snapshot.publish": async (p) => {
      operationId = p.operationId;
      if (beforeReply) { complete = true; await fake.emit("snapshots.changed", {}); }
      return { operationId, state: "captured" };
    },
    "snapshot.publication.status": async (p) => {
      assert.equal(p.operationId, operationId);
      state = complete ? "complete" : states[Math.min(statusReads++, states.length - 1)];
      if (statusError) throw { code: "backend_unavailable" };
      if (busy) await new Promise((resolve) => { releaseStatus = resolve; });
      return { operationId, state, ...(errorCode ? { errorCode } : {}) };
    },
  }, subscriptions: { "exhibits.changed": () => {}, "snapshots.changed": () => {} } });
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const cleanup = await mount(createTestMountContext({ root, client: fake.client }));
  const button = (label) => [...root.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label || b.querySelector(".exhibits-item-title")?.textContent === label);
  const click = async (label) => { const target = button(label); assert.ok(target, label); assert.equal(target.disabled, false, label); target.click(); await settle(); };
  try {
    await click("Private demo");
    // Use the production wait/deadline/poll interval with a virtual clock, not a blind real sleep.
    const waitFor = new Function("Date", "setTimeout", "SmokeTimeoutError", `${waitSource}; return waitFor;`)(
      { now: () => clock }, (callback) => { clock += 200; if (clock % 600 === 0) releaseStatus?.(); queueMicrotask(callback); }, class SmokeTimeoutError extends Error {});
    const contents = () => root.textContent;
    const waitForText = new Function("contents", "atStage", "waitFor", `return ${waitTextSource};`)(contents, (_label, action) => action(), waitFor);
    let checks = 0;
    const waitForPublication = async (label) => {
      const { waitForPublication: observe } = await import("./smoke-publication.mjs");
      return observe({ contents, waitFor, checkPublication: async () => {
        const target = button("Check again");
        if (!target || target.disabled) return false;
        checks++; target.click(); await settle(); return true;
      } }, label);
    };
    const clickInPackage = async (label) => {
      await click(label);
      if (!beforeReply) { await fake.emit("snapshots.changed", {}); await settle(); }
      // Match the pending notice, not the legend's "Sharing…", which every page shows.
      assert.equal(fake.calls.filter((c) => c.operation === "snapshot.publication.status").length, 0, "notification does not auto-check captured publication");
      if (!beforeReply) assert.match(root.textContent, /Sharing… This continues|Sharing is retrying/u, "captured publication stays pending after a notification");
    };
    let error;
    try { await new AsyncFunction("clickInPackage", "waitForText", "waitForPublication", stage)(clickInPackage, waitForText, waitForPublication); }
    catch (caught) { error = caught; }
    const calls = fake.calls.filter((c) => c.operation === "snapshot.publish");
    assert.equal(calls.length, 1, "never replay Share");
    const queried = fake.calls.filter((c) => c.operation === "snapshot.publication.status");
    // The passive pending read can already report a publication error before any check.
    // A completion before the reply is found by the passive re-read, without a check.
    if (!errorCode && !beforeReply) assert.ok(queried.length > 0, "explicitly check the captured operation");
    assert.ok(queried.every((c) => c.payload.operationId === calls[0].payload.operationId));
    assert.equal(fake.calls.filter((c) => c.operation === "snapshot.publication.cancel").length, 0);
    if (statusError) assert.match(error?.message ?? "", /backend_unavailable/);
    else if (errorCode) assert.match(error?.message ?? "", /storage/);
    else if (states.includes("cancelled") && !beforeReply) assert.match(error?.message ?? "", /cancelled/);
    else if (!states.includes("complete") && !beforeReply) {
      assert.match(error?.message ?? "", /Timed out waiting/);
      assert.match(error.message, /unresolved/);
      assert.equal(clock, 20_000, "unchanged finite deadline");
    } else {
      assert.ifError(error);
      if (beforeReply) assert.match(root.textContent, /Revision 4 · Shared/u);
      else assert.ok(root.textContent.includes("Shared. It reaches teammates as they sync."));
      assert.ok(clock < 20_000);
      if (!beforeReply) assert.equal(checks, states.length);
    }
  } finally { releaseStatus?.(); await settle(); await cleanup(); }
}

for (let i = 0; i < stages.length; i++) {
  test(`packaged Share stage ${i + 1} checks one operation through captured/ready/admitted/committed/complete`, () => scenario(stages[i]));
  test(`packaged Share stage ${i + 1} checks completion preceding the captured reply`, () => scenario(stages[i], { beforeReply: true }));
}
test("publication smoke waits for enabled status control without reissuing a busy check", () => scenario(stages[0], { busy: true }));
test("publication smoke reports a publication error", () => scenario(stages[0], { states: ["captured"], errorCode: "storage" }));
test("publication smoke reports a status request error without replay or exact-action retry", () => scenario(stages[0], { statusError: true }));
test("publication smoke reports cancellation instead of commitment", () => scenario(stages[0], { states: ["cancelled"] }));
test("publication smoke bounds durable unresolved status by the existing deadline", () => scenario(stages[0], { states: ["admitted"] }));

test("publication smoke treats the always-shown legend as neither pending nor shared", async () => {
  const { waitForPublication } = await import("./smoke-publication.mjs");
  // The sidebar legend and an unshared header, as a page shows them before any capture.
  const page = "ExhibitsPrivate demoRevision 4SharedSharing…Only on this deviceNeeds attentionPrivate demoRevision 4 · Only on this deviceEdited by Dana";
  let checks = 0;
  const waitFor = async (condition, label) => {
    for (let polls = 0; polls < 5; polls++) if (await condition()) return true;
    throw new Error(`Timed out waiting for ${label}`);
  };
  await assert.rejects(waitForPublication({ contents: () => page, waitFor, checkPublication: async () => { checks++; } }, "legend only"),
    /last publication status: not yet visible/u);
  assert.equal(checks, 0, "no Check again without a pending notice");
  // Accessibility can list the header state as its own entry; it counts once the notice is gone.
  const shared = "static text Revision 4 · , static text Shared, static text Edited by Dana";
  assert.equal(await waitForPublication({ contents: () => shared, waitFor, checkPublication: async () => { checks++; } }, "header"), true);
  assert.equal(checks, 0);
});

// Execute the production media selection/click/observer caller and wrappers, replacing
// only native AX transport and time. The real mount/SDK owns every action and payload.
const declarations = new Map(), initializers = new Map();
let mediaSelection;
function callerSources(node) {
  if (ts.isFunctionDeclaration(node) && node.name) declarations.set(node.name.text, node.getText(smoke));
  if (ts.isVariableDeclaration(node) && node.initializer) initializers.set(node.name.getText(smoke), node.initializer.getText(smoke));
  if (ts.isBlock(node)) node.statements.forEach((statement, index) => {
    if (statement.getText(smoke) === 'await clickInPackage("Exhibit media fixture", "private media Draft");') {
      mediaSelection = node.statements.slice(index, index + 3).map((entry) => entry.getText(smoke)).join("\n");
    }
  });
  ts.forEachChild(node, callerSources);
}
callerSources(smoke);
assert.ok(mediaSelection);
const callerSource = ["waitFor", "waitForAppleScript", "runAppleScript", "appleScriptFailure"].map((name) => {
  assert.ok(declarations.has(name), name); return declarations.get(name);
}).join("\n") + "\n" + ["waitForAccessible", "clickInPackage", "contents", "waitForPublication"].map((name) => {
  assert.ok(initializers.has(name), name); return `const ${name} = ${initializers.get(name)};`;
}).join("\n") + `\nreturn async () => { ${mediaSelection} };`;
const makeMediaCaller = new Function("spawnSync", "Date", "setTimeout", "SmokeTimeoutError", "accessibilityScript", "observePublication", "atStage", "childPid", "diagnostics", callerSource);

async function mediaReadiness(mode) {
  let clock = 0, releaseOpen, observerStarted, clickUncertain = false;
  const opening = new Promise((resolve) => { releaseOpen = resolve; });
  const opened = { revision: 4, url: "teamarness-content://localhost/media-revision-4/index.html" };
  const fake = createFakePackageClient({ contract, requests: {
    "exhibit.list": () => ({ exhibits: [{ id: "fixture-media", title: "Exhibit media fixture", revision: 4, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => mode === "ready" || mode.startsWith("uncertain-") ? opened : opening,
    "draft.history": () => ({ incarnation: "b".repeat(32), head: 4, highWater: 4, earliestRevision: 4, revisions: [] }),
    "snapshot.publication.pending": () => ({ publication: null }),
    "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots: [], highWater: "0".repeat(64), showArchived: false }),
    "snapshot.publish": (p) => ({ operationId: p.operationId, state: "captured" }),
    "snapshot.publication.status": (p) => ({ operationId: p.operationId, state: "complete" }),
  }, subscriptions: { "exhibits.changed": () => {}, "snapshots.changed": () => {} } });
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const cleanup = await mount(createTestMountContext({ root, client: fake.client }));
  await settle();
  const find = (name) => [...root.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.querySelector(".exhibits-item-title")?.textContent ?? b.textContent).startsWith(name));
  const clicks = [], disabledReads = [];
  // DOM-backed AX transport, not native AppleScript/Accessibility execution.
  const spawnSync = (program, args) => {
    assert.equal(program, "osascript");
    const script = args[1];
    if (script.includes("return entire contents of packageInterface")) return { status: 0, stdout: root.textContent, stderr: "" };
    const name = script.match(/set target to my namedDescendant(?:StartingWith)?\(packageInterface, "([^"]+)", "AXButton"\)/u)?.[1];
    assert.ok(name, script);
    const target = find(name);
    if (!target) return script.includes("on error")
      ? { status: 0, stdout: "not-ready", stderr: "" }
      : { status: 1, stdout: "", stderr: "DOM AX adapter: target not found" };
    if (target.disabled) disabledReads.push({ name, clock });
    if (script.includes("return name of target")) return { status: 0, stdout: target.textContent, stderr: "" };
    if (script.includes("click target")) {
      if (script.includes("if enabled of target then") && target.disabled) return { status: 0, stdout: "not-ready", stderr: "" };
      clicks.push({ name, clock, disabled: target.disabled, guarded: script.includes("if enabled of target then"), iframe: root.querySelector("iframe")?.getAttribute("src") });
      target.click();
      if (mode.startsWith("uncertain-") && name === "Share this revision") {
        clickUncertain = true;
        return mode === "uncertain-click"
          ? { status: 1, stdout: "", stderr: "transport reply lost after click" }
          : { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: script.includes('return "clicked"') ? "clicked" : script.includes('return "checked"') ? "checked" : "", stderr: "" };
    }
    assert.fail(script);
  };
  const timer = (callback, ms) => {
    assert.equal(ms, 200, "original polling interval"); clock += ms;
    if (mode === "delayed-open" && clock === 1000) releaseOpen(opened);
    void settle().then(callback);
  };
  const { waitForPublication: observePublication } = await import("./smoke-publication.mjs");
  const caller = makeMediaCaller(spawnSync, { now: () => clock }, timer, class SmokeTimeoutError extends Error {}, (_pid, script) => script,
    observePublication, async (label, action) => { if (label === "local media Snapshot commit") observerStarted = clock; return action(); }, 123, {});
  let error;
  try { await caller(); } catch (caught) { error = caught; }
  await settle();
  try {
    const shares = clicks.filter((click) => click.name === "Share this revision");
    assert.ok(shares.every((click) => !click.disabled), "never click a disabled Share while actual view is pending");
    const publishes = fake.calls.filter((call) => call.operation === "snapshot.publish");
    const statuses = fake.calls.filter((call) => call.operation === "snapshot.publication.status");
    assert.ok(disabledReads.length > 0 || mode === "ready" || mode.startsWith("uncertain-"));
    if (mode === "never-ready") {
      assert.match(error?.message ?? "", /Timed out waiting for Person shares media/);
      assert.equal(clock, 20_000, "original finite initial-action deadline");
      assert.equal(observerStarted, undefined, "do not observe a nonexistent operation");
      assert.equal(shares.length, 0); assert.equal(publishes.length, 0); assert.equal(statuses.length, 0);
    } else {
      assert.equal(shares.length, 1, "one initial Share only");
      assert.equal(publishes.length, 1);
      assert.equal(shares[0].iframe, opened.url, "actual selected revision is displayed before capture");
      assert.ok(shares[0].guarded, "enabled check and mutation share one AX invocation");
      assert.deepEqual({ ...publishes[0].payload, operationId: "id" }, { exhibitId: "fixture-media", incarnation: "b".repeat(32), revision: 4, operationId: "id" });
      if (mode.startsWith("uncertain-")) {
        assert.ok(clickUncertain);
        assert.match(error?.message ?? "", mode === "uncertain-click" ? /transport reply lost after click/ : /uncertain accessibility action acknowledgment; not replaying/);
        assert.equal(statuses.length, 0, "stop on uncertain action; never poll it again");
      } else {
        assert.ifError(error); assert.ok(root.textContent.includes("Shared. It reaches teammates as they sync."));
        assert.equal(statuses.length, 1); assert.equal(statuses[0].payload.operationId, publishes[0].payload.operationId);
        assert.ok(clock - observerStarted < 20_000);
        if (mode === "delayed-open") assert.ok(shares[0].clock >= 1000, "history/pending settle before deferred actual view");
      }
    }
  } finally { releaseOpen(opened); await settle(); await cleanup(); }
}

test("packaged media selection waits for actual deferred view then captures and observes one operation", () => mediaReadiness("delayed-open"));
test("packaged media selection immediately ready captures and observes one operation", () => mediaReadiness("ready"));
test("packaged media selection never ready stops at the original finite deadline without a mutation", () => mediaReadiness("never-ready"));
test("packaged media initial Share never replays an uncertain AX mutation", () => mediaReadiness("uncertain-click"));

test("packaged media initial Share never replays a missing mutation acknowledgment", () => mediaReadiness("uncertain-ack"));
