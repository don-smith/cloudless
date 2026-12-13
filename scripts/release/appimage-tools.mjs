// Tauri normally fetches these tools on demand. Use a fresh cache and verify the
// release inputs before execution, including appimagetool's separate ELF runtime.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const tools = [
  ["AppRun-x86_64", "tauri-apps/binary-releases", "apprun-old/AppRun-x86_64", "f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f"],
  ["linuxdeploy-07333c6-x86_64.AppImage", "tauri-apps/binary-releases", "linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage", "36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62"],
  ["linuxdeploy-plugin-appimage.AppImage", "linuxdeploy/linuxdeploy-plugin-appimage", "continuous/linuxdeploy-plugin-appimage-x86_64.AppImage", "31e9f25d8f6169cd27cf443facf36232f95a47dd890b007adcda375cacc1b098"],
  ["runtime-x86_64", "AppImage/type2-runtime", "continuous/runtime-x86_64", "617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46"],
];

export async function prepareAppImageTools(cache) {
  const dir = join(cache, "tauri");
  await mkdir(dir, { recursive: true });
  for (const [name, repo, asset, expected] of tools) {
    const response = await fetch(`https://github.com/${repo}/releases/download/${asset}`, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Cannot fetch AppImage tool ${name}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error(`AppImage tool digest changed: ${name}. Review the upstream asset before updating its pin.`);
    await writeFile(join(dir, name), bytes, { mode: 0o700, flag: "wx" });
  }
  return { XDG_CACHE_HOME: cache, LDAI_RUNTIME_FILE: join(dir, "runtime-x86_64") };
}
