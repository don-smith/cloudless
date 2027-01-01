// Install the built installer for the current user, start the application on a new profile, and
// require its window and its opened stores. Runs on a disposable Windows machine only.
import { spawn, spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (process.platform !== "win32" || process.env.CI !== "true") throw new Error("Run this smoke on a disposable Windows CI machine");
const [installer, screenshot] = process.argv.slice(2).map((path) => resolve(path));
if (!installer || !screenshot) throw new Error("Usage: smoke-windows-desktop.mjs INSTALLER SCREENSHOT");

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
    await delay(500);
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

const profile = join(await mkdtemp(join(tmpdir(), "cloudless-smoke-")), "profile");
const app = spawn(executable, ["--data-dir", profile], { stdio: ["ignore", "inherit", "inherit"] });
let exited = null;
app.on("exit", (code) => { exited = code ?? "signal"; });
const running = () => { if (exited !== null) throw new Error(`The application exited early (${exited})`); return true; };
try {
  await until("the Core and Host stores", 60, async () => running()
    && await exists(join(profile, "core.sqlite3")) && await exists(join(profile, "packages", "package-host.sqlite3")));
  const title = await until("the main window", 60, () => running() && powershell(`(Get-Process -Id ${app.pid}).MainWindowTitle`));
  if (title !== "Cloudless") throw new Error(`Unexpected window title: ${title}`);
  console.log(powershell("(icacls $env:PROFILE_DIRECTORY) -join [Environment]::NewLine", { PROFILE_DIRECTORY: profile }));
  // The webview paints after the window opens. The picture is evidence for a person, not a check.
  await delay(10_000);
  running();
  await mkdir(dirname(screenshot), { recursive: true });
  powershell(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$area = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$image = New-Object System.Drawing.Bitmap $area.Width, $area.Height
[System.Drawing.Graphics]::FromImage($image).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
$image.Save($env:SCREENSHOT)`, { SCREENSHOT: screenshot });
  // Ask the window to close, as a person would, and require an orderly exit.
  powershell(`[void](Get-Process -Id ${app.pid}).CloseMainWindow()`);
  await until("an orderly exit", 30, () => exited !== null);
  if (exited !== 0) throw new Error(`The application exited with ${exited}`);
} finally {
  if (exited === null) app.kill();
}
console.log("Windows install, launch and close smoke passed");
