import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertEnvironment } from "./cli.mjs";
import { native } from "./artifacts.mjs";
import { assetNames, imageName } from "./manifest.mjs";
import { checkVersion } from "./version.mjs";

assertEnvironment();
const tag = `v${await checkVersion()}`;
console.log(JSON.stringify({ image: process.env.ImageOS, imageVersion: process.env.ImageVersion, architecture: process.arch, node: process.version, npm: native("npm", ["--version"]), rust: native("rustc", ["-Vv"]), cargo: native("cargo", ["--version"]), ...(process.platform === "darwin" ? { xcode: native("xcodebuild", ["-version"]), sdk: native("xcrun", ["--show-sdk-version"]), os: native("sw_vers", []) } : { webkit: native("pkg-config", ["--modversion", "webkit2gtk-4.1"]) }) }, null, 2));
if (process.env.CLOUDLESS_UPDATER_PUBLIC_KEY) await writeFile(join(process.env.RUNNER_TEMP, "cloudless-public-key.txt"), process.env.CLOUDLESS_UPDATER_PUBLIC_KEY, { mode: 0o600 });
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `tag=${tag}\nlinux_assets<<LINUX_ASSETS\ntarget/release/linux-distribution/${imageName(tag)}\ntarget/release/linux-distribution/linux-qualification.json\nLINUX_ASSETS\nassets<<CLOUDLESS_ASSETS\n${[...assetNames(tag, true), "qualification.json"].map((name) => `target/release/distribution/${name}`).join("\n")}\nCLOUDLESS_ASSETS\n`);
