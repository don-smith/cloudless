import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import test from 'node:test';
const schema = JSON.parse(await readFile(new URL('blobs.schema.json', import.meta.url)));
const golden = JSON.parse(await readFile(new URL('blobs.golden.json', import.meta.url)));
const defs = schema.$defs;
const closed = (value, keys) => {
  assert.equal(value.additionalProperties, false);
  assert.deepEqual(Object.keys(value.properties).sort(), [...keys].sort());
  assert.deepEqual([...value.required].sort(), [...keys].sort());
};

test('blobs 1.0 freezes implicit scope and all closed calls and results', () => {
  assert.equal(schema.$id, 'teamarness.synchronization.blobs/1.0');
  assert.deepEqual(schema.oneOf.map(x => x.$ref), ['put', 'retain', 'release', 'status', 'read', 'subscribe'].map(x => `#/$defs/${x}Call`));
  closed(defs.putCall, ['method', 'owner', 'path', 'sha256', 'size']);
  closed(defs.retainCall, ['method', 'owner', 'blobs', 'fetch']);
  closed(defs.releaseCall, ['method', 'owner']);
  closed(defs.statusCall, ['method', 'blobs']);
  closed(defs.readCall, ['method', 'blob', 'offset', 'maxBytes']);
  closed(defs.subscribeCall, ['method']);
  closed(defs.descriptor, ['blobId', 'sha256', 'size']);
  closed(defs.status, ['blob', 'state', 'reason']);
  closed(defs.statusResult, ['blobs']);
  closed(defs.readResult, ['data']);
  closed(defs.ack, []);
  closed(defs.changed, ['kind']);
  assert.equal(defs.changed.properties.kind.const, 'changed');
  for (const name of ['put', 'retain', 'release', 'status', 'read', 'subscribe']) {
    assert.equal(defs[`${name}Call`].properties.method.const, name);
    assert.equal(Object.hasOwn(defs[`${name}Call`].properties, 'workspace'), false);
  }
});

test('status and reason vocabularies and per-call bounds are fixed in major 1', () => {
  assert.deepEqual(defs.state.enum, ['absent', 'waiting_for_key', 'queued', 'fetching', 'present', 'unavailable', 'failed']);
  assert.deepEqual(defs.reason.enum, ['none', 'key_missing', 'no_peer', 'storage', 'integrity', 'capacity', 'cancelled']);
  assert.equal(defs.owner.maxLength, 128);
  assert.equal(defs.size.maximum, 16 * 1024 * 1024);
  assert.equal(defs.retainCall.properties.blobs.maxItems, 1000);
  assert.equal(defs.statusCall.properties.blobs.maxItems, 256);
  assert.equal(defs.readCall.properties.maxBytes.maximum, 512 * 1024);
  assert.equal(defs.readResult.properties.data.maxLength, Math.ceil(524288 / 3) * 4);
});

test('independent vectors pin header, segment bounds and plaintext SHA-256', () => {
  assert.deepEqual(golden.vectors.map(v => v.size), [0, 65536, 65537, 16777216]);
  for (const v of golden.vectors) {
    const header = Buffer.from(v.headerHex, 'hex');
    assert.equal(header.length, 98);
    assert.equal(header.subarray(0, 6).toString('hex'), '54424c4f4201');
    assert.equal(header.subarray(6, 38).toString('hex'), golden.scopeHex);
    assert.equal(header.readBigUInt64BE(70), BigInt(v.size));
    assert.equal(header.readUInt32BE(78), 65536);
    assert.equal(header.subarray(82).toString('hex'), golden.noncePrefixHex);
    assert.equal(v.encodedSize, 98 + v.size + Math.max(1, Math.ceil(v.size / 65536)) * 48);
    assert.equal(createHash('sha256').update(Buffer.alloc(v.size, golden.plaintextByte)).digest('hex'), v.sha256);
    for (const value of [v.blobId, v.sha256, v.reuse]) assert.match(value, new RegExp(defs.hash.pattern));
  }
  assert.equal(golden.vectors.at(-1).encodedSize, 16789602);
});

test('normal repository tests include the blob contract test', async () => {
  const root = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url)));
  assert.match(root.scripts.test, /contracts\/package-capabilities\/v1\/\*\.test\.mjs/);
});
