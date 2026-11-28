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
        if (ts.isCallExpression(call) && call.expression.getText(smoke) === "clickInPackage" && call.arguments[0]?.text === "Share selected revision") {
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
  let complete = false, operationId, statusReads = 0, clock = 0, releaseStatus;
  const fake = createFakePackageClient({ requests: {
    "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: 4, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => ({ revision: 4, url: "teamarness-content://localhost/head/index.html" }),
    "draft.history": () => ({ incarnation: "a".repeat(32), head: 4, highWater: 4, earliestRevision: 4, revisions: [] }),
    "snapshot.publication.pending": () => ({ publication: null }),
    "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots: [], highWater: "water", showArchived: false }),
    "snapshot.publish": async (p) => {
      operationId = p.operationId;
      if (beforeReply) { complete = true; await fake.emit("snapshots.changed", {}); }
      return { operationId, state: "captured" };
    },
    "snapshot.publication.status": async (p) => {
      assert.equal(p.operationId, operationId);
      const state = complete ? "complete" : states[Math.min(statusReads++, states.length - 1)];
      if (statusError) throw { code: "backend_unavailable" };
      if (busy) await new Promise((resolve) => { releaseStatus = resolve; });
      return { operationId, state, ...(errorCode ? { errorCode } : {}) };
    },
  }, subscriptions: { "exhibits.changed": () => {}, "snapshots.changed": () => {} } });
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const cleanup = await mount(createTestMountContext({ root, client: fake.client }));
  const button = (label) => [...root.querySelectorAll("button")].find((b) => b.textContent === label || b.querySelector(".exhibits-item-title")?.textContent === label);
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
        const target = button("Check publication");
        if (!target || target.disabled) return false;
        checks++; target.click(); await settle(); return true;
      } }, label);
    };
    const clickInPackage = async (label) => {
      await click(label);
      if (!beforeReply) { await fake.emit("snapshots.changed", {}); await settle(); }
      assert.ok(root.textContent.includes("Publication captured"), "notification does not auto-check captured publication");
    };
    let error;
    try { await new AsyncFunction("clickInPackage", "waitForText", "waitForPublication", stage)(clickInPackage, waitForText, waitForPublication); }
    catch (caught) { error = caught; }
    const calls = fake.calls.filter((c) => c.operation === "snapshot.publish");
    assert.equal(calls.length, 1, "never replay Share");
    const queried = fake.calls.filter((c) => c.operation === "snapshot.publication.status");
    assert.ok(queried.length > 0, "explicitly check the captured operation");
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
      assert.ok(root.textContent.includes("Committed locally"));
      assert.ok(root.textContent.includes("not guaranteed peer receipt"));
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
