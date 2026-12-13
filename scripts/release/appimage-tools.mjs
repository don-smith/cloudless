// Tauri normally fetches these tools on demand. Use a fresh cache and verify the
// release inputs before execution, including appimagetool's separate ELF runtime.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const tools = [
  ["AppRun-x86_64", "tauri-apps/binary-releases", "apprun-old/AppRun-x86_64", "f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f"],
  ["linuxdeploy-07333c6-x86_64.AppImage", "tauri-apps/binary-releases", "linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage", "36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62"],
  ["linuxdeploy-plugin-appimage.AppImage", "linuxdeploy/linuxdeploy-plugin-appimage", 817812036, "31e9f25d8f6169cd27cf443facf36232f95a47dd890b007adcda375cacc1b098"],
];

const runtimeSha = "c027bce13c82a1734adf2ff2554bf1bf07243471422df134e6691ace8d9810ba";
export async function installPinnedRuntime(source, destination) {
  const info = await lstat(source);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error("Invalid AppImage runtime input");
  const bytes = await readFile(source);
  if (createHash("sha256").update(bytes).digest("hex") !== runtimeSha) throw new Error("AppImage runtime digest changed; review the source and reproduce before updating its pin");
  await writeFile(destination, bytes, { mode: 0o700, flag: "wx" });
}

export async function prepareAppImageTools(cache) {
  const dir = join(cache, "tauri");
  await mkdir(dir, { recursive: true });
  for (const [name, repo, asset, expected] of tools) {
    // Numeric IDs identify one uploaded release asset even when upstream moves its continuous tag.
    const url = typeof asset === "number" ? `https://api.github.com/repos/${repo}/releases/assets/${asset}` : `https://github.com/${repo}/releases/download/${asset}`;
    const response = await fetch(url, { headers: { Accept: "application/octet-stream" }, signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Cannot fetch AppImage tool ${name}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error(`AppImage tool digest changed: ${name}. Review the upstream asset before updating its pin.`);
    await writeFile(join(dir, name), bytes, { mode: 0o700, flag: "wx" });
  }
  // Signing inputs are not needed to build this tool. An offline builder may
  // supply the exact same binary instead of running Docker inside a container.
  let source = process.env.CLOUDLESS_APPIMAGE_RUNTIME;
  if (!source) {
    const output = join(cache, "runtime-build");
    execFileSync("docker", ["buildx", "build", "--platform", "linux/amd64", "--output", `type=local,dest=${output}`, fileURLToPath(new URL("./appimage-runtime/", import.meta.url))], { stdio: "inherit" });
    source = join(output, "runtime-x86_64");
  }
  const runtime = join(dir, "runtime-x86_64");
  await installPinnedRuntime(source, runtime);
  return { XDG_CACHE_HOME: cache, LDAI_RUNTIME_FILE: runtime };
}
