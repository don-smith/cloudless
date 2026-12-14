import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repositoryRoot } from "./bundled-packages.mjs";
import { assetNames, createManifest, imageName, LINUX_TARGETS, TARGETS, validateManifest } from "./release/manifest.mjs";
import { validateReceiptForImage } from "./release/linux-image.mjs";
import { checkVersion } from "./release/version.mjs";
import { checkAssetDirectory, extractArchive, fileDigest, native, qualifyBundle, withMountedDmg } from "./release/artifacts.mjs";

export async function qualifyRelease({ root = repositoryRoot, directory, tag, publicKey, collect = false, notes = "", referenceRecord, withLinux = false }) {
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Release qualification requires native Apple Silicon macOS");
  await checkVersion({ root, tag });
  const names = assetNames(tag, withLinux);
  const allowed = join(root, "target/release/distribution");
  if (resolve(directory) !== resolve(allowed)) throw new Error("Expected allowlisted target/release/distribution output directory");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (await realpath(directory) !== join(await realpath(root), "target/release/distribution")) throw new Error("Output directory must not use symlinks");
  const existing = await readdir(directory);
  if (existing.some((name) => ![...names, "qualification.json"].includes(name))) throw new Error("Unexpected release assets in output directory");
  await rm(join(directory, "qualification.json"), { force: true }); // A failed rerun can never retain a passing record.
  const app = join(root, "target/release/bundle/macos/Cloudless.app");
  const linuxDirectory = join(root, "target/release/linux-distribution");
  if (collect && referenceRecord) throw new Error("Readback qualification cannot collect build outputs");
  if (collect) {
    for (const name of names.slice(0, 3)) {
      const source = join(root, "target/release/bundle", name.endsWith(".dmg") ? "dmg" : "macos", name);
      if (!(await lstat(source)).isFile()) throw new Error(`Missing built release asset: ${name}`);
      // Replace only these named assets, never copy a broad target directory.
      await rm(join(directory, name), { force: true });
      await copyFile(source, join(directory, name));
    }
    if (withLinux) {
      for (const name of [imageName(tag), `${imageName(tag)}.sig`]) {
        await rm(join(directory, name), { force: true });
        await copyFile(join(linuxDirectory, name), join(directory, name));
      }
    }
    const linuxSignature = withLinux ? await readFile(join(directory, `${imageName(tag)}.sig`), "utf8") : undefined;
    const signature = await readFile(join(directory, names[2]), "utf8");
    await rm(join(directory, "latest.json"), { force: true });
    await writeFile(join(directory, "latest.json"), `${JSON.stringify(createManifest({ tag, signature, linuxSignature, notes }), null, 2)}\n`, { mode: 0o600 });
  }
  await checkAssetDirectory({ root, directory, tag, withLinux });
  const signature = await readFile(join(directory, names[2]), "utf8");
  const manifestPath = join(directory, "latest.json");
  const linuxSignature = withLinux ? await readFile(join(directory, `${imageName(tag)}.sig`), "utf8") : undefined;
  const manifest = validateManifest(JSON.parse(await readFile(manifestPath, "utf8")), { tag, signature, linuxSignature });
  const keyInfo = await lstat(publicKey);
  if (!keyInfo.isFile() || keyInfo.size > 4096) throw new Error("Expected bounded regular public-key file");
  const sourceSha = native("git", ["rev-parse", "HEAD"], { root });
  if (withLinux) {
    const image = join(directory, imageName(tag));
    if (referenceRecord) {
      // Publish readback uses the already-validated same-run combined record; the native receipt is not a public asset.
      if (referenceRecord.sourceSha !== sourceSha || referenceRecord.tag !== tag || referenceRecord.digests?.[imageName(tag)] !== await fileDigest(image)) throw new Error("Linux readback differs from qualified release");
    } else {
      if (await realpath(linuxDirectory) !== join(await realpath(root), "target/release/linux-distribution")) throw new Error("Unexpected Linux qualification directory");
      await validateReceiptForImage({ directory: linuxDirectory, image, tag, sourceSha, publicKey: await readFile(publicKey, "utf8") });
    }
  }
  const archive = join(directory, names[1]);
  for (const target of [...TARGETS, ...(withLinux ? LINUX_TARGETS : [])]) {
    console.log(native("cargo", ["run", "--quiet", "--locked", "-p", "cloudless-desktop", "--example", "qualify-update", "--", "--manifest", manifestPath, "--archive", LINUX_TARGETS.includes(target) ? join(directory, imageName(tag)) : archive, "--public-key", publicKey, "--tag", tag, "--target", target], { root }));
  }
  const temporary = await mkdtemp(join(tmpdir(), "cloudless-release-extract-"));
  try {
    const extracted = await extractArchive(archive, join(temporary, "archive"));
    // A publish job rebuilds trusted validators, not the signed app. The same-run
    // digest record binds this tree to the independently qualified signed build.
    const stagedRoot = referenceRecord ? join(extracted, "Contents/Resources/packages") : undefined;
    const appDigest = referenceRecord?.appDigest ?? await qualifyBundle({ root, app, tag });
    if (await qualifyBundle({ root, app: extracted, tag, stagedRoot }) !== appDigest) throw new Error("Updater archive application differs from qualified build");
    await withMountedDmg(join(directory, names[0]), async (mounted) => {
      if (await qualifyBundle({ root, app: mounted, tag, stagedRoot }) !== appDigest) throw new Error("DMG application differs from qualified build");
    });
    const digests = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await fileDigest(join(directory, name))])));
    const record = {
      schemaVersion: 1,
      sourceSha,
      workingTreeDirty: native("git", ["status", "--porcelain"], { root }) !== "",
      tag, version: manifest.version, identifier: "team.cloudless.desktop", architecture: "arm64", appDigest, digests,
    };
    await writeFile(join(directory, "qualification.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await checkAssetDirectory({ root, directory, tag, withLinux });
    console.log(`Qualified ${tag}: app, readonly DMG, signed updater archive and every bundled Package. Only ${names.join(", ")} are public assets.`);
    return record;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

const HELP = `Noninteractive local release qualification (no Accessibility, network, publication or installation).
Usage: npm run verify:release-artifacts -- --directory target/release/distribution --tag vX.Y.Z --public-key FILE [--collect] [--with-linux] [--notes FILE]
--collect copies only the named Mac assets and generates bounded latest.json. --with-linux also requires the same-run signed AppImage, signature and native receipt in target/release/linux-distribution.
Without --collect, validate existing assets without replacing them. qualification.json is regenerated only on success.
Only target/release/distribution is allowlisted. Public key is a reviewed build input, never a private key.
The CI-only qualification.json records source SHA, dirty-source status and digests; never publish it.
Requires Rust 1.99.1, Node 24.20.0 and native Apple Silicon macOS.`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const run = async () => {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--help") { console.log(HELP); return; }
    const options = {};
    for (let at = 0; at < args.length; at++) {
      const flag = args[at];
      if (flag === "--with-linux" && options.withLinux === undefined) options.withLinux = true;
      else if (flag === "--collect" && options.collect === undefined) options.collect = true;
      else if (["--directory", "--tag", "--public-key", "--notes"].includes(flag) && args[at + 1] && options[flag] === undefined) options[flag] = args[++at];
      else throw new Error("Invalid or duplicate arguments; use --help");
    }
    for (const flag of ["--directory", "--tag", "--public-key"]) if (!options[flag]) throw new Error("Missing required arguments; use --help");
    let notes = "";
    if (options["--notes"]) {
      const info = await lstat(options["--notes"]);
      if (!info.isFile() || info.size > 4096) throw new Error("Notes must be a regular file of at most 4 KiB");
      notes = await readFile(options["--notes"], "utf8");
    }
    await qualifyRelease({ directory: resolve(options["--directory"]), tag: options["--tag"], publicKey: resolve(options["--public-key"]), collect: options.collect, withLinux: options.withLinux, notes });
  };
  run().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
