import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { nativeBackendTarget } from "../package-directory.mjs";

import {
  EXHIBITS_FIXTURE_CONSUMER_DISPLAY_NAME,
  EXHIBITS_FIXTURE_CONSUMER_IDENTITY,
  prepareExhibitsFixtureConsumer,
  requireOpenedDataDirectory,
} from "./prepare.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function withDataDirectory(body) {
  const directory = await mkdtemp(join(tmpdir(), "teamarness-exhibits-consumer-"));
  try {
    const backend = join(directory, "fake-backend");
    await writeFile(backend, "#!/bin/sh\nexit 0\n");
    return await body(join(directory, "data"), backend);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("prepares a local consumer Package whose manifest sizes and digests match its files", async () => {
  await withDataDirectory(async (dataDirectory, backend) => {
    await mkdir(dataDirectory, { mode: 0o700 });
    const prepared = await prepareExhibitsFixtureConsumer(dataDirectory, { backend });
    assert.equal(prepared.identity, EXHIBITS_FIXTURE_CONSUMER_IDENTITY);
    assert.equal(prepared.displayName, EXHIBITS_FIXTURE_CONSUMER_DISPLAY_NAME);
    const manifest = JSON.parse(await readFile(join(prepared.packageDirectory, "teamarness.package.json"), "utf8"));
    assert.equal(manifest.identity, EXHIBITS_FIXTURE_CONSUMER_IDENTITY);
    assert.equal(manifest.backends[0].target, nativeBackendTarget());
    const exhibits = manifest.consumedPorts.find(({ identity }) => identity === "dev.teamarness.exhibits");
    assert.equal(exhibits.minMinor, 3);
    assert.equal(exhibits.maxMinor, 3);
    assert.ok(exhibits.ports.some(({ name }) => name === "snapshot.archive"));
    assert.ok(!exhibits.ports.some(({ name }) => name === "snapshot.publish"));
    assert.ok(manifest.capabilities.some(({ identity }) => identity === "teamarness.content-views"));
    for (const declared of [manifest.backends[0], manifest.ui.entrypoint]) {
      const bytes = await readFile(join(prepared.packageDirectory, declared.path));
      assert.equal(declared.size, bytes.length, `${declared.path} size`);
      assert.equal(declared.sha256, digest(bytes), `${declared.path} digest`);
    }
    const contract = await readFile(join(prepared.packageDirectory, manifest.ui.contract.path));
    assert.equal(manifest.ui.contract.sha256, digest(contract));
    const fixtures = JSON.parse(contract.toString("utf8")).$defs.fixture.enum;
    assert.deepEqual(fixtures, ["revision-1", "revision-2", "media", "isolation-probe"]);
    const ui = await readFile(join(prepared.packageDirectory, "ui/index.js"), "utf8");
    for (const label of ["Create private revision 1", "Create private revision 2", "Create private media", "Create second private Exhibit",
      "Create private isolation probe", "Open unsandboxed frame probe", "Bind fixture Agent", "Enable Agent Exhibits Ports", "Archive selected Snapshot as Agent", "Unarchive selected Snapshot as Agent"]) {
      assert.ok(ui.includes(`"${label}"`), label);
    }
    assert.equal((await stat(join(prepared.packageDirectory, manifest.backends[0].path))).mode & 0o777, 0o700);
  });
});

test("registers the consumer as trusted native code and keeps other local registrations", async () => {
  await withDataDirectory(async (dataDirectory, backend) => {
    await mkdir(join(dataDirectory, "packages"), { recursive: true, mode: 0o700 });
    const path = join(dataDirectory, "packages/registrations.v1.json");
    const other = { directory: "/elsewhere", expectedIdentity: "dev.example.other", trust: { kind: "trusted_native_code_v1", acceptedRisks: [] }, overrideApplication: false };
    await writeFile(path, JSON.stringify({ schemaVersion: 1, registrations: [other] }));
    await prepareExhibitsFixtureConsumer(dataDirectory, { backend });
    await prepareExhibitsFixtureConsumer(dataDirectory, { backend });
    const { schemaVersion, registrations } = JSON.parse(await readFile(path, "utf8"));
    assert.equal(schemaVersion, 1);
    assert.deepEqual(registrations.map(({ expectedIdentity }) => expectedIdentity),
      ["dev.example.other", EXHIBITS_FIXTURE_CONSUMER_IDENTITY]);
    assert.deepEqual(registrations[1].trust, {
      kind: "trusted_native_code_v1",
      acceptedRisks: ["filesystem", "network", "process"],
    });
    assert.equal(registrations[1].overrideApplication, false);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });
});

// Native execution remains Don-owned; this pure source guard keeps the smoke's shared path
// and authority separation reachable without running Accessibility on Linux.
test("packaged smoke shares through Person UI and observes blob-backed rendering, media and isolation", async () => {
  const smoke = await readFile(new URL("../smoke-packaged-app.mjs", import.meta.url), "utf8");
  for (const label of ["Share this revision", "Open the shared copy",
    "blob-backed Snapshot rendering", "blob-backed Snapshot isolation", "blob-backed media seek"]) {
    assert.ok(smoke.includes(label), label);
  }
  const template = JSON.parse(await readFile(new URL("../../tests/system/exhibits-consumer/teamarness.package.json", import.meta.url), "utf8"));
  assert.ok(!template.consumedPorts.flatMap(({ ports }) => ports).some(({ name }) => name === "snapshot.publish"));
});

test("refuses a data directory Teamarness has not opened, without creating anything", async () => {
  await withDataDirectory(async (dataDirectory) => {
    await assert.rejects(requireOpenedDataDirectory(dataDirectory), /has not opened .* Start the app once/);
    await assert.rejects(stat(dataDirectory), { code: "ENOENT" });
    await mkdir(dataDirectory, { mode: 0o700 });
    await assert.rejects(requireOpenedDataDirectory(dataDirectory), /has not opened/);
    await writeFile(join(dataDirectory, ".teamarness-private-directory"), "");
    await requireOpenedDataDirectory(dataDirectory);
  });
});
