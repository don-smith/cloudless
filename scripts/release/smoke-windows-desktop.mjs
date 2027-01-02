// Install the built installer for the current user and use the application as a person would:
// open it, create a Workspace, open every bundled Package, and view an Exhibit. It uses the
// default data directory, because Windows limits the length of a path and that is the real one.
//
// It reads the window through WebView2's debugging port, which the workflow opens by policy.
// Runs on a disposable Windows machine only.
import { spawn, spawnSync } from "node:child_process";
import { access, mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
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
    page.on("response", async (response) => {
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
  const tile = page.getByRole("button", { name: `Open ${name}`, exact: true });
  while (!await tile.isVisible()) await page.getByRole("button", { name: "Back", exact: true }).click();
  await tile.click();
  const shown = packageFrame(page).getByText(text).first();
  const failed = page.getByText("This Package interface failed.");
  await shown.or(failed).first().waitFor({ timeout: 30_000 }).catch(() => undefined);
  await page.screenshot({ path: join(pictures, `${name}.png`) });
  if (await failed.isVisible() || !await shown.isVisible()) throw new Error(`${name} did not open`);
  console.log(`${name} opened`);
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

await withApplication(async (page) => {
  await page.locator("#workspace-name").fill("Smoke");
  await page.locator("#create-person-name").fill("Tester");
  await page.locator("#create-workspace button").click();
  await openPackage(page, "Backlog", "Ticket");
  await openPackage(page, "Conversations", "#general");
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
  await exhibits.getByText("Exhibit fixture (revision 1)").first().click();
  await exhibits.frameLocator("iframe").getByText("Exhibit fixture revision 1").first().waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(pictures, "Exhibit.png") });
});
console.log("Windows install, Package and Exhibit smoke passed");
