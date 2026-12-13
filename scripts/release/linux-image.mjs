// Build and inspect on Linux. Only the image and its same-run digest record cross to macOS.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { repositoryRoot as root, APPLICATION_INDEX_PATH, STAGING_ROOT, readBundledPackages } from "../bundled-packages.mjs";
import { compareDeclaredPackageBytes } from "../package-directory.mjs";
import { native, fileDigest } from "./artifacts.mjs";
import { ARCHIVE_LIMIT, imageName, LINUX_TARGETS, validateSignature } from "./manifest.mjs";
import { prepareAppImageTools } from "./appimage-tools.mjs";
import { checkVersion } from "./version.mjs";

export const linuxDirectory = join(root, "target/release/linux-distribution");
const receipt = "linux-qualification.json";
function run(command, args, options = {}) {
  const p = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (p.error || p.status !== 0) throw new Error(`${command} failed (${p.error?.message ?? p.status})`);
}

// Fingerprint the Minisign packet, not the untrusted comment or its text envelope.
export function keyFingerprint(value) {
  const text = value.trim();
  const decoded = Buffer.from(text, "base64");
  const lines = decoded.toString("utf8").trimEnd().split(/\r?\n/);
  const packet = Buffer.from(lines[1] ?? "", "base64");
  if (text.length > 4096 || decoded.toString("base64") !== text || lines.length !== 2 || !lines[0].startsWith("untrusted comment: ") || packet.toString("base64") !== lines[1] || packet.length !== 42 || !packet.subarray(0, 2).equals(Buffer.from("Ed"))) throw new Error("Invalid updater public key packet");
  return createHash("sha256").update(packet).digest("hex");
}

export function validateLinuxRecord(record, { tag, sha256, sourceSha, publicKey }) {
  if (record.tag !== tag || record.name !== imageName(tag) || record.target !== "x86_64-unknown-linux-gnu" || record.dirty !== false || record.sourceSha !== sourceSha || record.sha256 !== sha256 || record.updaterKeySha256 !== keyFingerprint(publicKey)) throw new Error("Linux qualification record does not match trusted revision and image");
}

export async function validateReceiptForImage({ directory = linuxDirectory, image, tag, sourceSha, publicKey }) {
  const json = join(directory, receipt), info = await lstat(json);
  if (!info.isFile() || info.size > 4096) throw new Error("Invalid Linux build receipt");
  const record = JSON.parse(await readFile(json));
  validateLinuxRecord(record, { tag, sha256: await fileDigest(image), sourceSha, publicKey });
}

export async function checkedImage(tag, publicKey) {
  if (await realpath(linuxDirectory) !== join(await realpath(root), "target/release/linux-distribution")) throw new Error("Unexpected Linux qualification directory");
  const name = imageName(tag), path = join(linuxDirectory, name);
  if (!isDeepStrictEqual((await readdir(linuxDirectory)).sort(), [name, receipt].sort())) throw new Error("Unexpected Linux artifact contents");
  const info = await lstat(path);
  if (!info.isFile() || info.size < 64 || info.size > ARCHIVE_LIMIT) throw new Error("Invalid Linux build output");
  await validateReceiptForImage({ image: path, tag, sourceSha: native("git", ["rev-parse", "HEAD"]), publicKey });
  return path;
}

async function build() {
  if (process.platform !== "linux" || process.arch !== "x64" || process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD) throw new Error("Build on native x86_64 Linux without production signing secrets");
  const version = await checkVersion(), tag = `v${version}`, name = imageName(tag);
  await mkdir(linuxDirectory, { recursive: true });
  if (await realpath(linuxDirectory) !== join(await realpath(root), "target/release/linux-distribution")) throw new Error("Unexpected Linux qualification directory");
  await rm(join(linuxDirectory, receipt), { force: true }); // Never leave passing evidence after a failed rerun.
  const tmp = await mkdtemp(join(tmpdir(), "cloudless-appimage-"));
  try {
    const key = join(tmp, "disposable.key");
    run("npm", ["run", "tauri", "signer", "generate", "--", "--ci", "-p", "", "-w", key], { stdio: "ignore" });
    const publicKey = (await readFile(`${key}.pub`, "utf8")).trim();
    const overlay = join(tmp, "linux.json");
    if (process.env.GITHUB_ACTIONS && !process.env.CLOUDLESS_UPDATER_PUBLIC_KEY) throw new Error("Missing production public key");
    const embeddedKey = process.env.CLOUDLESS_UPDATER_PUBLIC_KEY || publicKey;
    await writeFile(overlay, JSON.stringify({ bundle: { targets: ["appimage"] }, plugins: { updater: { pubkey: embeddedKey } } }));
    const tools = await prepareAppImageTools(join(tmp, "cache"));
    run("npm", ["run", "tauri", "build", "--", "--config", "src-tauri/tauri.release.conf.json", "--config", overlay, "--bundles", "appimage", "--", "--locked"], { env: { ...process.env, ...tools, NO_STRIP: "1", TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" } });
    const image = join(root, "target/release/bundle/appimage", name);
    const signature = await readFile(`${image}.sig`, "utf8");
    const manifest = join(tmp, "manifest.json");
    validateSignature(signature, version);
    const platform = { signature, url: `https://github.com/don-smith/cloudless/releases/download/${tag}/${name}` };
    await writeFile(manifest, JSON.stringify({ version, platforms: Object.fromEntries(LINUX_TARGETS.map(target => [target, platform])) }));
    run("cargo", ["run", "--release", "--locked", "-p", "cloudless-desktop", "--example", "qualify-update", "--", "--smoke-appimage-install", "--manifest", manifest, "--archive", image, "--public-key", `${key}.pub`, "--tag", tag, "--target", "linux-x86_64"]);
    run("cargo", ["build", "--release", "--locked", "-p", "cloudless-package-contract", "--bin", "cloudless-package-validate"]);
    await qualifyImage(image, tmp);
    const updaterKeySha256 = keyFingerprint(JSON.parse(native(image, ["--cloudless-qualify-updater"])).publicKey);
    if (updaterKeySha256 !== keyFingerprint(embeddedKey)) throw new Error("Unexpected updater key in built AppImage");
    await rm(join(linuxDirectory, name), { force: true });
    await copyFile(image, join(linuxDirectory, name));
    await writeFile(join(linuxDirectory, receipt), JSON.stringify({ tag, name, updaterKeySha256, target: "x86_64-unknown-linux-gnu", sourceSha: native("git", ["rev-parse", "HEAD"]), dirty: native("git", ["status", "--porcelain"]) !== "", sha256: await fileDigest(image) }));
    if (process.env.GITHUB_ACTIONS) await checkedImage(tag, embeddedKey);
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

export async function qualifyImage(image, tmp) {
  if ((await lstat(image)).size > ARCHIVE_LIMIT) throw new Error("AppImage exceeds updater cap");
  run(image, ["--appimage-extract"], { cwd: tmp, stdio: ["ignore", "ignore", "inherit"] });
  const usr = join(tmp, "squashfs-root/usr");
  if (!native("file", ["-b", join(usr, "bin/cloudless-desktop")]).includes("x86-64")) throw new Error("Wrong desktop ELF architecture");
  const resources = join(usr, "share/cloudless/packages");
  const index = await readFile(join(resources, "application-packages.v1.json"));
  if (!index.equals(await readFile(join(root, APPLICATION_INDEX_PATH)))) throw new Error("Unexpected AppImage Package index");
  const packages = await readBundledPackages(root);
  if (!isDeepStrictEqual((await readdir(resources)).sort(), ["application-packages.v1.json", ...packages.map(p => p.identity)].sort())) throw new Error("Unexpected AppImage Package directories");
  for (const { identity } of packages) {
    const dir = join(resources, identity);
    await compareDeclaredPackageBytes(join(root, STAGING_ROOT, identity), dir);
    const m = JSON.parse(await readFile(join(dir, "cloudless.package.json")));
    if (m.backends.length !== 1 || m.backends[0].target !== "x86_64-unknown-linux-gnu") throw new Error("Unexpected Linux Backend target");
    const report = JSON.parse(native("cargo", ["run", "--quiet", "--release", "--locked", "-p", "cloudless-package-contract", "--bin", "cloudless-package-validate", "--", "directory", dir, "--target", "x86_64-unknown-linux-gnu", "--smoke", "--json"]));
    if (!report.ok) throw new Error(`AppImage admission failed: ${identity}`);
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build().catch(error => { console.error(error.message); process.exitCode = 1; });
