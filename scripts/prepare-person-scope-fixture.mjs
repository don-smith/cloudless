// Assemble only the non-bundled qualification fixture. Cargo supplies the source-current binary.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { nativeBackendTarget } from './package-directory.mjs';

const [directory, binary, ...extra] = process.argv.slice(2);
if (!directory || !binary || extra.length || !isAbsolute(directory) || !isAbsolute(binary)) {
    throw new Error('usage: node scripts/prepare-person-scope-fixture.mjs <new-absolute-directory> <absolute-cargo-binary>');
}
const backend = await readFile(binary);
const target = nativeBackendTarget();
const contract = await readFile(new URL('../tests/system/fixtures/person-scope-ui-contract.json', import.meta.url));
const ui = Buffer.from("throw new Error('QUALIFICATION_FIXTURE_HAS_NO_UI');\n");
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
await mkdir(directory, { mode: 0o700 });
await mkdir(join(directory, 'backend'), { mode: 0o700 });
await mkdir(join(directory, 'ui'), { mode: 0o700 });
await writeFile(join(directory, 'backend/fixture'), backend, { mode: 0o700 });
await writeFile(join(directory, 'ui/index.js'), ui, { mode: 0o600 });
await writeFile(join(directory, 'ui/contract.json'), contract, { mode: 0o600 });
const manifest = {
    schemaVersion: 1,
    identity: 'org.independent.person-scope-proof', version: '1.0.0',
    presentation: { displayName: 'Person scope qualification fixture' },
    protocol: { major: 1, minMinor: 1, maxMinor: 1 }, activation: 'eager',
    backends: [{ target, path: 'backend/fixture', size: backend.length, sha256: hash(backend) }],
    ui: {
        entrypoint: { path: 'ui/index.js', size: ui.length, sha256: hash(ui) }, assets: [],
        contract: { path: 'ui/contract.json', sha256: hash(contract) },
    },
    capabilities: Object.entries({
        'cloudless.synchronization.immutable-record-log': 2,
        'cloudless.synchronization.blobs': 2,
        'cloudless.content-views': 1,
    }).map(([identity, minor]) => ({ identity, major: 1, minMinor: minor, maxMinor: minor })),
};
await writeFile(join(directory, 'cloudless.package.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
