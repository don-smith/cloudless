// @vitest-environment happy-dom
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import { TextSelection } from 'prosemirror-state';
import { typedPackageClient } from '@teamarness/package-ui-sdk';
import { createFakePackageClient } from '@teamarness/package-ui-sdk/testing';
import uiContract from '../../../ui-contract.json';
import { DocumentsController } from '../controller';
import { DocumentsView } from '../view';
import { DocumentEditor } from './view';
import { schema } from './schema';
import type { DocumentsContract } from '../contract.generated';

function fixtureSnapshot(count: number): Uint8Array {
  const loro = new LoroDoc();
  loro.import(new Uint8Array(readFileSync(join(import.meta.dirname, '../../../fixtures/body-trees/from-rust/00-genesis.loro'))));
  const editor = new DocumentEditor({ guard: { unsentBytes: () => 0, flush: () => undefined },
    onCopyMarkdown: () => undefined, onComment: () => undefined });
  editor.bind(loro, true);
  const pm = editor.editorView!;
  pm.dispatch(pm.state.tr.replaceWith(0, pm.state.doc.content.size, [
    schema.node('paragraph', null, schema.text('Start')),
    ...Array.from({ length: count }, () => schema.node('heading', { level: 2 }, schema.text('repeat'))),
  ]));
  pm.state.doc.check();
  expect(pm.state.doc.childCount).toBe(count + 1);
  loro.commit();
  const bytes = loro.export({ mode: 'snapshot' });
  editor.destroy();
  return bytes;
}


import { headingLinks } from './heading-links';

function countChecks<T>(run: () => T): { value: T; count: number; ms: number } {
  let count = 0;
  const original = Set.prototype.has;
  Set.prototype.has = function(value: unknown) { if (typeof value === 'string' && /^repeat(?:-\d+)*$/.test(value)) count++; return original.call(this, value); };
  const start = performance.now();
  try { const value = run(); return { value, count, ms: performance.now() - start }; }
  finally { Set.prototype.has = original; }
}
it('CR011 real allocator deterministic duplicate checks and literal collisions', () => {
  for (const n of [16, 32, 64, 128, 256, 512]) {
    const doc = schema.node('doc', null, Array.from({ length: n }, () => schema.node('heading', { level: 2 }, schema.text('repeat'))));
    doc.check(); const before = doc.toJSON();
    const result = countChecks(() => headingLinks(doc));
    expect(result.count).toBeLessThanOrEqual(2 * n);
    expect(result.value.map(h => h.slug)).toEqual(Array.from({ length: n }, (_, i) => i === 0 ? 'repeat' : `repeat-${i}`));
    expect(doc.toJSON()).toEqual(before);
    const distinct = schema.node('doc', null, Array.from({ length: n }, (_, i) => schema.node('heading', { level: 2 }, schema.text(`repeat-${i}`))));
    const control = countChecks(() => headingLinks(distinct)); expect(control.count).toBe(n);
  }
  const literal = schema.node('doc', null, ['repeat', 'repeat-1', 'repeat', 'repeat-2', 'repeat'].map(text => schema.node('heading', { level: 2 }, schema.text(text))));
  expect(headingLinks(literal).map(h => h.slug)).toEqual(['repeat', 'repeat-1', 'repeat-2', 'repeat-2-1', 'repeat-3']);
});
it('CR011 mounted DocumentsView actual selection transactions reallocate unchanged body each time', async () => {
  const id = '3'.repeat(64), collectionId = '1'.repeat(64), n = 128;
  const snapshot = { availability: 'current', warnings: [], collections: [{ id: collectionId, name: 'Planning', archived: false }],
    documents: [{ id, collectionId, folder: '', title: 'Q4 plan', archived: false }] };
  const fake = createFakePackageClient({ contract: uiContract, requests: { 'documents.snapshot': () => snapshot, 'documents.comments': () => ({ comments: [] }), 'documents.place.set': () => ({}) }, subscriptions: { 'documents.document.session': () => undefined } });
  const host = document.createElement('div'); document.body.append(host); const root = host.attachShadow({ mode: 'open' });
  const reports: (import("@teamarness/package-ui-sdk").CurrentResource | null)[] = [];
  const controller = new DocumentsController(typedPackageClient<DocumentsContract>(fake.client), () => view?.render());
  const view = new DocumentsView(root, controller, 'Documents', () => undefined, r => reports.push(r));
  try {
    await controller.initialize(true); await controller.navigate({ segments: ['documents', id] }, new AbortController().signal);
    const bytes = fixtureSnapshot(n);
    await fake.emit('documents.document.session', { event: 'begin', documentId: id, sessionPeer: '7', version: '0', chunks: 1, editable: true });
    await fake.emit('documents.document.session', { event: 'chunk', documentId: id, chunkIndex: 0, chunk: Buffer.from(bytes).toString('base64') });
    await fake.emit('documents.document.session', { event: 'end', documentId: id });
    const editor = (view as unknown as { editor: DocumentEditor }).editor, pm = editor.editorView!;
    pm.state.doc.check(); expect(root.querySelectorAll('.ProseMirror h2')).toHaveLength(n);
    const docBefore = pm.state.doc, bodyBefore = docBefore.toJSON(), loroBefore = controller.editorSession!.doc!.toJSON(), versionBefore = [...controller.editorSession!.doc!.version().encode()];
    const pos = pm.state.doc.child(0).nodeSize;
    for (const offset of [1, 2, 3, 4]) {
      const result = countChecks(() => pm.dispatch(pm.state.tr.setSelection(TextSelection.create(pm.state.doc, pos + offset))));
      expect(result.count).toBeLessThanOrEqual(2 * n); expect(pm.state.doc).toBe(docBefore);
      expect(reports.at(-1)).toEqual({ target: { segments: ['documents', id], fragment: 'repeat' }, label: 'Q4 plan — repeat' });
    }
    const range = countChecks(() => pm.dispatch(pm.state.tr.setSelection(TextSelection.create(pm.state.doc, pos + 1, pos + 3)))); expect(range.count).toBe(0);
    const paragraph = countChecks(() => pm.dispatch(pm.state.tr.setSelection(TextSelection.create(pm.state.doc, 1)))); expect(paragraph.count).toBe(0);
    expect(reports.at(-1)).toEqual({ target: { segments: ['documents', id] }, label: 'Q4 plan' });
    expect(pm.state.doc.toJSON()).toEqual(bodyBefore); expect(controller.editorSession!.doc!.toJSON()).toEqual(loroBefore); expect([...controller.editorSession!.doc!.version().encode()]).toEqual(versionBefore);
  } finally { controller.dispose(); view.dispose(); host.remove(); }
});
