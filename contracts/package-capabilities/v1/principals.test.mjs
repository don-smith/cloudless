import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const directory = new URL('.', import.meta.url);
const schema = JSON.parse(await readFile(new URL('principals.schema.json', directory)));

test('fingerprint documentation names the current signing key, not the Principal ID', async () => {
  const readme = await readFile(new URL('README.md', directory), 'utf8');
  assert.match(readme, /fingerprint \(the first 12 hex characters of its current signing key\)/);
});

const closed = (value, keys) => assert.deepEqual(Object.keys(value).sort(), [...keys].sort());

test('principals capability schema is closed and presentation-only', () => {
  closed(schema, ['$schema', '$id', 'title', 'description', '$defs']);
  assert.match(schema.title, /^Workspace Principals capability 1\.0$/);
  closed(schema.$defs, ['cursor', 'workspaceId', 'identity', 'principalId', 'principal', 'snapshot', 'currentCall', 'lookupCall', 'lookupResult', 'subscribe']);
});

test('a principal row carries kind, steward, current keys, name and fingerprint', () => {
  const principal = schema.$defs.principal;
  assert.equal(principal.additionalProperties, false);
  closed(principal.properties, ['principalId', 'kind', 'stewardPrincipalId', 'keys', 'name', 'fingerprint']);
  assert.deepEqual(principal.required, ['principalId', 'kind', 'stewardPrincipalId', 'keys', 'name', 'fingerprint']);
  assert.deepEqual(principal.properties.kind.enum, ['person', 'agent']);
  assert.equal(principal.properties.keys.minItems, 1);
  assert.equal(principal.properties.keys.maxItems, 1);
  assert.equal(principal.properties.keys.items.$ref, '#/$defs/identity');
  assert.equal(schema.$defs.identity.pattern, '^[0-9a-f]{64}$');
  assert.equal(schema.$defs.principalId.pattern, '^[0-9a-f]{64}$');
});

test('only an agent has a steward', () => {
  const [rule] = schema.$defs.principal.allOf;
  assert.deepEqual(rule.if.properties.kind, { const: 'agent' });
  assert.deepEqual(rule.then.properties.stewardPrincipalId, { $ref: '#/$defs/principalId' });
  assert.deepEqual(rule.else.properties.stewardPrincipalId, { type: 'null' });
});

test('snapshot is bounded and the cursor is a decimal invalidation token', () => {
  const snapshot = schema.$defs.snapshot;
  closed(snapshot.properties, ['workspaceId', 'cursor', 'principals']);
  assert.equal(snapshot.properties.principals.maxItems, 1024);
  assert.equal(schema.$defs.cursor.pattern, '^(0|[1-9][0-9]*)$');
  assert.equal(schema.$defs.subscribe.properties.afterCursor.$ref, '#/$defs/cursor');
});

test('lookup selects by exactly one of identity or principalId', () => {
  const lookup = schema.$defs.lookupCall;
  assert.equal(lookup.additionalProperties, false);
  closed(lookup.properties, ['method', 'identity', 'principalId']);
  assert.deepEqual(lookup.required, ['method']);
  assert.deepEqual(lookup.oneOf.map((branch) => branch.required), [['identity'], ['principalId']]);
  assert.deepEqual(schema.$defs.lookupResult.required, ['principal']);
});

// Verifies: TEAM.SYS.PKG-R03
test('principals 2.0 freezes a separate multi-key schema without changing legacy grants', async () => {
  const v11 = await readFile(new URL('principals-1.1.schema.json', directory));
  const v20 = await readFile(new URL('../v2/principals.schema.json', directory));
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest(v11), 'cd7e25c57042857f6b911725f810d5ccb5d6cbb51be8db0a5c705ad01df8b564');
  assert.equal(digest(v20), 'debd67c795b94da5199b20e66cb05c10f9d252b452b6f390ca553e3a83d2ab31');
  const legacy = JSON.parse(v11).$defs;
  const full = JSON.parse(v20).$defs;
  for (const [name, value] of Object.entries(legacy)) {
    if (name !== 'principal') assert.deepEqual(full[name], value, name);
  }
  closed(full.principal.properties, Object.keys(legacy.principal.properties));
  assert.equal(full.principal.properties.keys.maxItems, 1024);
  assert.equal(full.principal.properties.keys.uniqueItems, true);
  assert.equal(full.principal.allOf[0].then.properties.keys.maxItems, 1);
});
