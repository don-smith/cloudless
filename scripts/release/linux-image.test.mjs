import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyFingerprint, validateLinuxRecord, validateReceiptForImage } from "./linux-image.mjs";
import { signerEnvironment } from "./build.mjs";
import { assetNames, imageName } from "./manifest.mjs";

test("manual signing preserves inline keys and gives the signer an absolute file input for a key path", async t => {
  const root = await mkdtemp(join(tmpdir(), "linux-signer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "key"), "fixture", { mode: 0o600 });
  assert.deepEqual(await signerEnvironment({ TAURI_SIGNING_PRIVATE_KEY: "key" }, root), { TAURI_SIGNING_PRIVATE_KEY_PATH: join(root, "key") });
  const inline = { TAURI_SIGNING_PRIVATE_KEY: "not-a-path" };
  assert.equal(await signerEnvironment(inline, root), inline);
  await assert.rejects(signerEnvironment({ ...inline, TAURI_SIGNING_PRIVATE_KEY_PATH: "ambiguous" }, root));
});

const key = (packet = Buffer.concat([Buffer.from("Ed"), randomBytes(40)]), comment = "test") => Buffer.from(`untrusted comment: ${comment}\n${packet.toString("base64")}\n`).toString("base64");

test("only the exact same-source qualified Linux image can reach the signing step", () => {
  const expected = { tag: "v1.2.3", sha256: "a".repeat(64), sourceSha: "b".repeat(40), publicKey: key() };
  const record = { ...expected, updaterKeySha256: keyFingerprint(expected.publicKey), name: imageName(expected.tag), dirty: false, target: "x86_64-unknown-linux-gnu" };
  validateLinuxRecord(record, expected);
  for (const change of [{ updaterKeySha256: undefined }, { updaterKeySha256: keyFingerprint(key()) }, { tag: "v1.2.2" }, { dirty: true }, { sourceSha: "other-run" }, { sha256: "other-image" }, { target: "aarch64-apple-darwin" }, { name: "renamed.AppImage" }]) {
    assert.throws(() => validateLinuxRecord({ ...record, ...change }, expected));
  }
  assert.deepEqual(assetNames(expected.tag, true), ["Cloudless_1.2.3_aarch64.dmg", "Cloudless.app.tar.gz", "Cloudless.app.tar.gz.sig", record.name, `${record.name}.sig`, "latest.json"]);
});

test("standalone qualification binds the distributed file, commit and embedded key, not just the version", async t => {
  const directory = await mkdtemp(join(tmpdir(), "linux-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tag = "v1.2.3", image = join(directory, "distributed"), bytes = randomBytes(80), sourceSha = "b".repeat(40);
  const packet = Buffer.concat([Buffer.from("Ed"), randomBytes(40)]), publicKey = key(packet);
  const record = { tag, name: imageName(tag), dirty: false, target: "x86_64-unknown-linux-gnu", sourceSha, sha256: createHash("sha256").update(bytes).digest("hex"), updaterKeySha256: keyFingerprint(publicKey) };
  await writeFile(join(directory, "linux-qualification.json"), JSON.stringify(record));
  await writeFile(image, bytes);
  const check = changes => validateReceiptForImage({ directory, image, tag, sourceSha, publicKey, ...changes });
  await check({ publicKey: key(packet, "another comment") });
  await assert.rejects(check({ sourceSha: "c".repeat(40) }), /qualification record/);
  await assert.rejects(check({ publicKey: key() }), /qualification record/);
  await writeFile(image, randomBytes(80));
  await assert.rejects(check({}), /qualification record/);
});
