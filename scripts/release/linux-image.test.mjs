import assert from "node:assert/strict";
import { test } from "node:test";
import { validateLinuxRecord } from "./linux-image.mjs";
import { assetNames, imageName } from "./manifest.mjs";

test("only the exact same-source qualified Linux image can reach the signing step", () => {
  const expected = { tag: "v1.2.3", sha256: "a".repeat(64), sourceSha: "b".repeat(40) };
  const record = { ...expected, name: imageName(expected.tag), dirty: false, target: "x86_64-unknown-linux-gnu" };
  validateLinuxRecord(record, expected);
  for (const change of [{ tag: "v1.2.2" }, { dirty: true }, { sourceSha: "other-run" }, { sha256: "other-image" }, { target: "aarch64-apple-darwin" }, { name: "renamed.AppImage" }]) {
    assert.throws(() => validateLinuxRecord({ ...record, ...change }, expected));
  }
  assert.deepEqual(assetNames(expected.tag, true), ["Cloudless_1.2.3_aarch64.dmg", "Cloudless.app.tar.gz", "Cloudless.app.tar.gz.sig", record.name, `${record.name}.sig`, "latest.json"]);
});
