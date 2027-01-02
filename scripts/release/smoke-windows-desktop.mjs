// Install the built installer for the current user and use the application as a person would:
// open it, create a Workspace, open every bundled Package, and view an Exhibit. It uses the
// default data directory, because Windows limits the length of a path and that is the real one.
//
// It reads the window through WebView2's debugging port, which the workflow opens by policy.
// Runs on a disposable Windows machine only.
import { spawn, spawnSync } from "node:child_process";
import { access, mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

import { buildExhibitsFixtureConsumer, prepareExhibitsFixtureConsumer } from "../exhibits-fixture-consumer/prepare.mjs";

if (process.platform !== "win32" || process.env.CI !== "true") throw new Error("Run this smoke on a disposable Windows CI machine");
const [installer, pictures] = process.argv.slice(2).map((path) => resolve(path));
if (!installer || !pictures) throw new Error("Usage: smoke-windows-desktop.mjs INSTALLER PICTURE_DIRECTORY");
const DEBUGGING_ENDPOINT = "http://127.0.0.1:9333";

function powershell(script, env = {}) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`PowerShell failed: ${result.stderr}`);
  return result.stdout.trim();
}
async function until(what, seconds, ready) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const value = await ready();
    if (value) return value;
    await delay(250);
  }
  throw new Error(`Timed out: ${what}`);
}
const exists = (path) => access(path).then(() => true, () => false);

const installed = spawnSync(installer, ["/S"], { stdio: "inherit" });
if (installed.status !== 0) throw new Error(`Installer failed (${installed.status})`);
const directory = join(process.env.LOCALAPPDATA, "Cloudless");
const executable = join(directory, "cloudless-desktop.exe");
await until("the installed application", 60, () => exists(executable));
console.log((await readdir(join(directory, "packages"))).join("\n"));
await mkdir(pictures, { recursive: true });

const profile = join(process.env.LOCALAPPDATA, "team.cloudless.desktop", "data");
if (await exists(profile)) throw new Error("This machine already has a Cloudless profile");

/** Starts the application, runs `use` on its page, then closes the window and requires a clean exit. */
async function withApplication(use) {
  const app = spawn(executable, [], { stdio: ["ignore", "inherit", "inherit"] });
  let exited = null;
  app.on("exit", (code) => { exited = code ?? "signal"; });
  const running = () => { if (exited !== null) throw new Error(`The application exited early (${exited})`); return true; };
  let browser = null;
  try {
    await until("the Core and Host stores", 60, async () => running()
      && await exists(join(profile, "core.sqlite3")) && await exists(join(profile, "packages", "package-host.sqlite3")));
    const title = await until("the main window", 60, () => running() && powershell(`(Get-Process -Id ${app.pid}).MainWindowTitle`));
    if (title !== "Cloudless") throw new Error(`Unexpected window title: ${title}`);
    const page = await until("the application page", 60, async () => {
      running();
      browser ??= await chromium.connectOverCDP(DEBUGGING_ENDPOINT).catch(() => null);
      return browser?.contexts()[0]?.pages()[0];
    });
    page.on("console", (message) => { if (["error", "warning"].includes(message.type())) console.log(`[${message.type()}] ${message.text().slice(0, 500)}`); });
    page.on("requestfailed", (request) => console.log(`[failed] ${request.url()} ${request.failure()?.errorText}`));
    page.on("response", async (response) => {
      if (response.status() >= 400) console.log(`[${response.status()}] ${response.url()} ${JSON.stringify(response.headers())}`);
      if (response.url().includes("ipc.localhost") && response.headers()["tauri-response"] === "error") {
        console.log(`[refused] ${new URL(response.url()).pathname} ${(await response.text().catch(() => "")).slice(0, 500)}`);
      }
    });
    try {
      await use(page);
    } catch (error) {
      await page.screenshot({ path: join(pictures, "failure.png") }).catch(() => undefined);
      throw error;
    }
    await browser.close();
    // Ask the window to close, as a person would, and require an orderly exit.
    powershell(`[void](Get-Process -Id ${app.pid}).CloseMainWindow()`);
    await until("an orderly exit", 30, () => exited !== null);
    if (exited !== 0) throw new Error(`The application exited with ${exited}`);
    const left = powershell("(Get-Process | Where-Object { $_.ProcessName -like 'cloudless-*-package*' }).ProcessName -join ' '");
    if (left !== "") throw new Error(`Backends outlived the application: ${left}`);
  } finally {
    if (exited === null) app.kill();
  }
}

const packageFrame = (page) => page.frameLocator('iframe[title$=" interface"]');

/** Opens a Package from Home and requires its interface to mount. */
async function openPackage(page, name, text) {
  const tile = page.getByRole("button", { name: new RegExp(`^Open ${name}(, Personal Package)?$`, "u") });
  const back = page.locator("[data-history-back]:not([aria-disabled=true])");
  await until("Home", 60, async () => {
    if (await tile.isVisible()) return true;
    if (await packageFrame(page).locator("body").count()) await back.click({ timeout: 5000 }).catch(() => undefined);
    return false;
  });
  await tile.click();
  const shown = packageFrame(page).getByText(text).first();
  const failed = page.getByText("This Package interface failed.");
  await shown.or(failed).first().waitFor({ timeout: 30_000 }).catch(() => undefined);
  await page.screenshot({ path: join(pictures, `${name}.png`) });
  if (await failed.isVisible() || !await shown.isVisible()) throw new Error(`${name} did not open`);
  console.log(`${name} opened`);
}

// Chromium drops a form in a sandboxed frame without a word, so these forms prove that the frame
// runtime delivers their submit events, by a press and by Enter.
async function useBacklogForms(backlog) {
  await backlog.getByRole("button", { name: "Epic filter" }).click();
  await backlog.getByRole("button", { name: "New Epic" }).click();
  await backlog.getByRole("textbox", { name: "New Epic title" }).fill("Smoke Epic");
  await backlog.getByRole("button", { name: "Add", exact: true }).click();
  await backlog.getByRole("textbox", { name: "New Epic title" }).waitFor({ state: "hidden", timeout: 30_000 });
  await backlog.getByRole("button", { name: /^New Ticket/u }).first().click();
  const epic = backlog.getByRole("combobox", { name: "Epic for the new Ticket" });
  if (await epic.isVisible()) {
    await epic.click();
    await backlog.getByRole("option", { name: "Smoke Epic" }).click();
  }
  const title = backlog.getByRole("textbox", { name: /^New Ticket title/u });
  await title.fill("Smoke Ticket");
  await title.press("Enter");
  await backlog.getByText("Smoke Ticket").first().waitFor({ timeout: 30_000 });
  console.log("Backlog created an Epic and a Ticket");
}

async function useConversationsForms(conversations) {
  const message = conversations.getByPlaceholder("Write a message…");
  for (const [text, send] of [
    ["Sent with the button", () => conversations.getByRole("button", { name: "Send", exact: true }).click()],
    ["Sent with Enter", () => message.press("Enter")],
  ]) {
    await message.fill(text);
    await send();
    await conversations.getByText(text, { exact: true }).first().waitFor({ timeout: 30_000 });
    await until("an empty composer", 30, async () => await message.inputValue() === "");
  }
  await conversations.getByRole("button", { name: "Create Channel" }).click();
  await conversations.getByRole("textbox", { name: "New Channel name" }).fill("smoke");
  await conversations.getByRole("button", { name: "Create", exact: true }).click();
  await conversations.getByRole("button", { name: "#smoke" }).waitFor({ timeout: 30_000 });
  console.log("Conversations sent two messages and created a Channel");
}

async function requireIsolation(frame, verdict) {
  const report = frame.locator("body");
  const text = await until(verdict, 45, async () => {
    const current = await report.innerText().catch(() => "");
    return /probe (PASS|FAIL)/u.test(current) && current;
  });
  console.log(text);
  if (!text.includes(verdict) || /\bFAIL\b/u.test(text)) throw new Error(`Content isolation failed on WebView2: ${verdict}`);
}

/**
 * Sends real commands from a frame by every route WebView2 leaves open. Tauri's scripts run in
 * every frame there, so the frame can take the invoke key; the Core must still receive nothing.
 */
async function sendCommands(frame, name) {
  const sent = await frame.evaluate(async (name) => {
    const settled = (promise) => Promise.race([promise.then(() => true, () => true), new Promise((resolve) => { setTimeout(resolve, 3_000); })]);
    const payload = (route) => ({ name: `${name} by ${route}`, personName: "Probe" });
    const { set } = Headers.prototype;
    let key;
    Headers.prototype.set = function (header, value) {
      if (header === "Tauri-Invoke-Key") key = value;
      return set.call(this, header, value);
    };
    await settled(window.__TAURI_INTERNALS__.invoke("create_workspace", payload("invoke")));
    Headers.prototype.set = set;
    window.chrome.webview.postMessage(JSON.stringify({
      cmd: "create_workspace", callback: 1, error: 2, payload: payload("message"), options: {}, __TAURI_INVOKE_KEY__: key,
    }));
    await settled(fetch("http://ipc.localhost/create_workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Tauri-Invoke-Key": key, "Tauri-Callback": "1", "Tauri-Error": "2" },
      body: JSON.stringify(payload("fetch")),
    }));
    return typeof key === "string";
  }, name);
  if (!sent) throw new Error(`${name} sent no command with the invoke key`);
}

const frameOf = (page, scheme) => page.frames().find((frame) => frame.url().startsWith(`http://${scheme}.localhost/`));

await withApplication(async (page) => {
  await page.locator("#workspace-name").fill("Smoke");
  await page.locator("#create-person-name").fill("Tester");
  await page.locator("#create-workspace button").click();
  await openPackage(page, "Backlog", "Ticket");
  await useBacklogForms(packageFrame(page));
  await page.screenshot({ path: join(pictures, "Backlog forms.png") });
  await openPackage(page, "Conversations", "#general");
  await useConversationsForms(packageFrame(page));
  await page.screenshot({ path: join(pictures, "Conversations forms.png") });
  await openPackage(page, "Documents", "Comments");
  await openPackage(page, "Exhibits", "No Exhibits yet.");
});
console.log(powershell("(icacls $env:PROFILE_DIRECTORY) -join [Environment]::NewLine", { PROFILE_DIRECTORY: profile }));

const consumer = await prepareExhibitsFixtureConsumer(profile, { backend: buildExhibitsFixtureConsumer() });
await withApplication(async (page) => {
  await openPackage(page, consumer.displayName, "Exhibits fixture consumer");
  const fixtures = packageFrame(page);
  for (const [button, result] of [
    ["Create private isolation probe", "Created private fixture-isolation-probe revision 1"],
    ["Create private revision 1", "Created private fixture-revision-1 revision 1"],
  ]) {
    await fixtures.getByRole("button", { name: button, exact: true }).click();
    await fixtures.getByText(result).waitFor({ timeout: 30_000 });
  }
  await fixtures.getByRole("button", { name: "Open unsandboxed frame probe", exact: true }).click();
  await requireIsolation(fixtures.frameLocator("iframe"), "Unsandboxed content frame probe PASS");

  await openPackage(page, "Exhibits", "Exhibit isolation probe");
  const exhibits = packageFrame(page);
  await exhibits.getByText("Exhibit isolation probe").first().click();
  await requireIsolation(exhibits.frameLocator("iframe"), "Content isolation probe PASS");
  await sendCommands(frameOf(page, "cloudless-package"), "Package");
  await sendCommands(frameOf(page, "cloudless-content"), "Content");
  await sendCommands(page.mainFrame(), "Shell");
  await exhibits.getByText("Exhibit fixture (revision 1)").first().click();
  await exhibits.frameLocator("iframe").getByText("Exhibit fixture revision 1").first().waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(pictures, "Exhibit.png") });
});
// The Shell's own commands prove that each route works, so a missing one from a frame was refused.
const core = new DatabaseSync(join(profile, "core.sqlite3"), { readOnly: true });
const workspaces = core.prepare("SELECT name FROM workspaces ORDER BY name").all().map(({ name }) => name);
core.close();
if (workspaces.join() !== "Shell by fetch,Shell by invoke,Shell by message,Smoke") {
  throw new Error(`Unexpected Workspaces after the isolation check: ${JSON.stringify(workspaces)}`);
}
console.log("Windows install, Package and Exhibit smoke passed");
