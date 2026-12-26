import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const load = async name => JSON.parse(await readFile(new URL(`${name}.schema.json`, import.meta.url)));
const scopeId = { $ref: '#/$defs/scopeId' };

// Verifies: TEAM.SYS.PKG-R10, TEAM.SYS.PKG-R25
test('1.2 changes only scoped requests and adds the bounded catalog', async () => {
    const recordsOld = await load('immutable-record-log-1.1');
    const records = await load('immutable-record-log-1.2');
    const blobsOld = await load('blobs-1.1');
    const blobs = await load('blobs-1.2');
    for (const method of ['append', 'open', 'subscribe']) {
        const before = recordsOld.$defs[method];
        const after = structuredClone(records.$defs[method]);
        const properties = after.properties.request.properties;
        assert.deepEqual(properties.scopeId, scopeId);
        delete properties.scopeId;
        if (method === 'append') {
            assert.deepEqual(properties.principal, { $ref: '#/$defs/principal' });
            assert.deepEqual(after.properties.request.not, { required: ['scopeId', 'principal'] });
            delete properties.principal;
            delete after.properties.request.not;
        }
        assert.deepEqual(after, before, method);
    }
    for (const [name, old] of Object.entries(blobsOld.$defs)) {
        const next = structuredClone(blobs.$defs[name]);
        if (name.endsWith('Call')) {
            assert.deepEqual(next.properties.scopeId, scopeId, name);
            delete next.properties.scopeId;
        }
        assert.deepEqual(next, old, name);
    }
    for (const schema of [records, blobs]) {
        assert.deepEqual(schema.$defs.scopeId, {type:'string', pattern:'^[0-9a-f]{64}$'});
    }
    const catalog = records.properties.methods.properties;
    for (const method of ['create_person_scope', 'list_person_scopes', 'subscribe_person_scopes']) {
        assert.ok(catalog[method], method);
    }
    assert.equal(records.$defs.listPersonScopes.properties.response.properties.scopes.maxItems, 32);
    assert.deepEqual(records.$defs.catalogChanged.properties, {kind:{const:'changed'}});
    const views = await load('content-views-1.1');
    assert.equal(views.$defs.openBlobsCall.properties.scopeId, undefined);
});
