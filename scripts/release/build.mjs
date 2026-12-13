import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repositoryRoot } from "../bundled-packages.mjs";
import { qualifyRelease } from "../qualify-release.mjs";
import { assertEnvironment } from "./cli.mjs";
import { checkedImage } from "./linux-image.mjs";
import { checkVersion } from "./version.mjs";

function run(args, { env = process.env, privateOutput = false } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn("npm", args, { cwd: repositoryRoot, env, stdio: privateOutput ? "ignore" : "inherit", shell: false });
    child.on("error", () => reject(new Error("Release build tool could not start")));
    child.on("exit", (code) => code === 0 ? resolveRun() : reject(new Error(`Release build tool failed (${code}); signing values are never logged by this wrapper`)));
  });
}
// `tauri build` accepts a path in PRIVATE_KEY; `signer sign` has separate
// environment variables for paths and inline material. Never put either on argv.
export async function signerEnvironment(env, root = repositoryRoot) {
  const key = env.TAURI_SIGNING_PRIVATE_KEY;
  if (!key || env.TAURI_SIGNING_PRIVATE_KEY_PATH) throw new Error("Expected a single signing input");
  const path = resolve(root, key);
  const file = await stat(path).catch(error => {
    if (!["ENOENT", "ENAMETOOLONG", "ENOTDIR"].includes(error.code)) throw new Error("Cannot inspect signing input");
  });
  if (!file) return env;
  if (!file.isFile()) throw new Error("Expected a regular signing key file");
  const result = { ...env, TAURI_SIGNING_PRIVATE_KEY_PATH: path };
  delete result.TAURI_SIGNING_PRIVATE_KEY;
  return result;
}

export async function buildRelease(args) {
  const withLinux = args.length === 2 && args[0] === "--production" && args[1] === "--with-linux";
  const disposable = args[0] === "--disposable";
  if ((!disposable && !withLinux && (args.length !== 1 || args[0] !== "--production")) || (disposable && (args.length !== 3 || args[1] !== "--public-key-out"))) throw new Error("Usage: node scripts/release/build.mjs --production [--with-linux] | --disposable --public-key-out FILE");
  assertEnvironment();
  if (process.platform !== "darwin") throw new Error("Use linux-image.mjs for native AppImage qualification");
  const version = await checkVersion({ root: repositoryRoot });
  const temporary = await mkdtemp(join(tmpdir(), "cloudless-private-signing-"));
  try {
    let publicKey = process.env.CLOUDLESS_UPDATER_PUBLIC_KEY;
    let signingKey = process.env.TAURI_SIGNING_PRIVATE_KEY;
    let password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
    if (disposable) {
      signingKey = join(temporary, "key"); password = "";
      await run(["run", "tauri", "signer", "generate", "--", "--ci", "-p", "", "-w", signingKey], { privateOutput: true });
      publicKey = (await readFile(`${signingKey}.pub`, "utf8")).trim();
    }
    if (!publicKey || !signingKey || password === undefined) throw new Error("Missing reviewed public key or protected signing inputs");
    const overlay = join(temporary, "public-overlay.json"), keyFile = join(temporary, "public-key.txt");
    await writeFile(overlay, JSON.stringify({ plugins: { updater: { pubkey: publicKey } } }), { mode: 0o600 });
    await writeFile(keyFile, publicKey, { mode: 0o600 });
    const signEnv = await signerEnvironment({ ...process.env, TAURI_SIGNING_PRIVATE_KEY: signingKey, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password });
    await run(["run", "tauri", "build", "--", "--config", "src-tauri/tauri.release.conf.json", "--config", overlay, "--bundles", "app,dmg", "--", "--locked"], { env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: signEnv.TAURI_SIGNING_PRIVATE_KEY_PATH ?? signingKey, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password } });
    if (withLinux) {
      const image = await checkedImage(`v${version}`, publicKey);
      await run(["run", "tauri", "signer", "sign", "--", "--app-version", version, image], { privateOutput: true, env: signEnv });
    }
    // The wrapper owns only temporary private material; never remove maintainer keys.
    if (disposable) {
      await writeFile(resolve(args[2]), publicKey, { mode: 0o600 });
      const privateKey = process.env.TAURI_SIGNING_PRIVATE_KEY, privatePassword = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
      delete process.env.TAURI_SIGNING_PRIVATE_KEY; delete process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
      try { await qualifyRelease({ directory: join(repositoryRoot, "target/release/distribution"), tag: `v${version}`, publicKey: keyFile, collect: true }); }
      finally {
        if (privateKey !== undefined) process.env.TAURI_SIGNING_PRIVATE_KEY = privateKey;
        if (privatePassword !== undefined) process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = privatePassword;
      }
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildRelease(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
