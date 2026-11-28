import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
const load = async name => JSON.parse(await readFile(new URL(`${name}.schema.json`, import.meta.url)));

for (const [name, additions] of [['blobs', ['preferFetchCall']], ['content-views', ['blobFile', 'openBlobsCall']], ['principals', ['authorResolution', 'resolveAuthorCall', 'resolveAuthorResult']]]) {
  test(`${name} 1.1 preserves every frozen 1.0 definition`, async () => {
    const old = await load(name);
    const frozen = JSON.parse(await readFile(new URL(`${name}-1.0.frozen.json`, import.meta.url)));
    assert.deepEqual(old, frozen, '1.0 is frozen');
    const next = await load(`${name}-1.1`);
    for (const [key, value] of Object.entries(old.$defs)) assert.deepEqual(next.$defs[key], value, key);
    assert.deepEqual(Object.keys(next.$defs).sort(), [...Object.keys(old.$defs), ...additions].sort());
    for (const key of additions) assert.equal(next.$defs[key].additionalProperties, false);
  });
}

test('explicit preference is owner-only; blob views stay owner-free; authors bounded', async () => {
  const blobs = await load('blobs-1.1');
  assert.deepEqual(blobs.$defs.preferFetchCall.required, ['method', 'owner']);
  assert.deepEqual(blobs.$defs.preferFetchCall.properties, {method:{const:'prefer_fetch'},owner:{$ref:'#/$defs/owner'}});
  assert.equal(blobs.$defs.ack.additionalProperties, false);
  const views = await load('content-views-1.1');
  assert.deepEqual(views.$defs.openBlobsCall.required, ['method', 'entry', 'files']);
  assert.deepEqual(views.$defs.blobFile.required, ['path', 'blobId', 'sha256', 'size']);
  const principals = await load('principals-1.1');
  assert.equal(principals.$defs.resolveAuthorCall.properties.identities.maxItems, 256);
  assert.deepEqual(principals.$defs.authorResolution.properties.status.enum, ['resolved','unknown','ambiguous']);
});

 test('normal npm test reaches both blob minors and all additive schemas', async () => {
    const root = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url)));
    assert.match(root.scripts.test, /contracts\/package-capabilities\/v1\/\*\.test\.mjs/);
 });
