// @vitest-environment happy-dom
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import { TextSelection } from 'prosemirror-state';
import { typedPackageClient } from '@teamarness/package-ui-sdk';
import { createFakePackageClient } from '@teamarness/package-ui-sdk/testing';
import uiContract from '../../ui-contract.json';
import { DocumentsController } from './controller';
import { DocumentsView } from './view';
import { DocumentEditor } from './editor/view';
import { schema } from './editor/schema';
import type { DocumentsContract } from './contract.generated';

function fixtureSnapshot(text: string): Uint8Array {
  const loro = new LoroDoc();
  loro.import(new Uint8Array(readFileSync(join(import.meta.dirname, '../../fixtures/body-trees/from-rust/00-genesis.loro'))));
  const editor = new DocumentEditor({ guard: { unsentBytes: () => 0, flush: () => undefined },
    onCopyMarkdown: () => undefined, onComment: () => undefined });
  editor.bind(loro, true);
  const pm = editor.editorView!;
  pm.dispatch(pm.state.tr.replaceWith(0, pm.state.doc.content.size, [
    schema.node('paragraph', null, schema.text('Start')),
    schema.node('heading', { level: 2 }, schema.text(text)),
    schema.node('heading', { level: 2 }, schema.text('Plain heading')),
  ]));
  pm.state.doc.check();
  expect(pm.state.doc.child(1).textContent).toBe(text);
  loro.commit();
  const bytes = loro.export({ mode: 'snapshot' });
  editor.destroy();
  return bytes;
}

// These controls survive Markdown import and the body schema (markdown_corpus.rs).
const headingControls = Array.from({ length: 0xa0 }, (_, code) => code)
  .filter(code => (code > 0 && code < 0x20 && code !== 0x0a && code !== 0x0d) || code >= 0x7f);
const cases = headingControls.map(code => ({ name: `U+${code.toString(16)}`, text: `Hello${String.fromCodePoint(code)}world`,
  slug: /\s/u.test(String.fromCodePoint(code)) ? 'hello-world' : 'helloworld', label: 'Q4 plan — Hello world' }));
cases.push({ name: 'bounded Unicode', text: 'é'.repeat(300) + '\u001b', slug: 'é'.repeat(128), label: 'Q4 plan — ' + 'é'.repeat(250) },
  { name: 'mixed Unicode controls', text: '雪\u001b\u0085\t😀 café', slug: '雪-café', label: 'Q4 plan — 雪 😀 café' });
it.each(cases)('reports safe $name on selection, render and after blur without body changes', async ({ text, slug, label }) => {
  const id = '3'.repeat(64);
  const collectionId = '1'.repeat(64);
  const snapshot = { availability: 'current', warnings: [],
    collections: [{ id: collectionId, name: 'Planning', archived: false }],
    documents: [{ id, collectionId, folder: '', title: 'Q4 plan', archived: false }] };
  const fake = createFakePackageClient({ contract: uiContract, requests: {
    'documents.snapshot': () => snapshot,
    'documents.comments': () => ({ comments: [] }),
    'documents.place.set': () => ({}),
  }, subscriptions: { 'documents.document.session': () => undefined } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = host.attachShadow({ mode: 'open' });
  const reports: unknown[] = [];
  // Same production construction and render/report callbacks as index.ts:37-42.
  const controller = new DocumentsController(typedPackageClient<DocumentsContract>(fake.client), () => view?.render());
  const view = new DocumentsView(root, controller, 'Documents', () => undefined, (resource) => reports.push(resource));
  try {
    await controller.initialize(true);
    await controller.navigate({ segments: ['documents', id] }, new AbortController().signal);
    const bytes = fixtureSnapshot(text);
    await fake.emit('documents.document.session', { event: 'begin', documentId: id, sessionPeer: '7', version: '0', chunks: 1, editable: true });
    await fake.emit('documents.document.session', { event: 'chunk', documentId: id, chunkIndex: 0, chunk: Buffer.from(bytes).toString('base64') });
    await fake.emit('documents.document.session', { event: 'end', documentId: id });
    expect(root.querySelector('.ProseMirror')).not.toBeNull();
    // Read the owned editor solely to drive real selection transactions. No method is replaced.
    const editor = (view as unknown as { editor: DocumentEditor }).editor;
    const pm = editor.editorView!;
    pm.state.doc.check();
    const tabPos = pm.state.doc.child(0).nodeSize;
    const plainPos = tabPos + pm.state.doc.child(1).nodeSize;
    pm.dispatch(pm.state.tr.setSelection(TextSelection.create(pm.state.doc, plainPos + 1)));
    expect(reports.at(-1)).toEqual({ target: { segments: ['documents', id], fragment: 'plain-heading' }, label: 'Q4 plan — Plain heading' });
    pm.dispatch(pm.state.tr.setSelection(TextSelection.create(pm.state.doc, tabPos + 1, tabPos + 3)));
    expect(reports.at(-1)).toEqual({ target: { segments: ['documents', id] }, label: 'Q4 plan' });
    const before = pm.state.doc.toJSON();
    const loroBefore = controller.editorSession!.doc!.toJSON();
    const versionBefore = [...controller.editorSession!.doc!.version().encode()];
    expect(() => pm.dispatch(pm.state.tr.setSelection(TextSelection.create(pm.state.doc, tabPos + 2)))).not.toThrow();
    expect(editor.currentHeading).toEqual({ slug, text, pos: tabPos });
    const expected = { target: { segments: ['documents', id], fragment: slug }, label };
    expect(reports.at(-1)).toEqual(expected);
    expect(new TextEncoder().encode(label).length).toBeLessThanOrEqual(512);
    expect(() => view!.render()).not.toThrow();
    pm.dom.dispatchEvent(new FocusEvent('blur'));
    expect(() => view.render()).not.toThrow();
    expect(root.querySelector('.ProseMirror h2')?.textContent).toBe(text);
    expect(reports.at(-1)).toEqual(expected);
    expect(pm.state.doc.toJSON()).toEqual(before);
    expect(controller.editorSession!.doc!.toJSON()).toEqual(loroBefore);
    expect([...controller.editorSession!.doc!.version().encode()]).toEqual(versionBefore);
    // Moving back outside the heading recovers the report in this non-native harness.
    pm.dispatch(pm.state.tr.setSelection(TextSelection.create(pm.state.doc, 1)));
    expect(reports.at(-1)).toEqual({ target: { segments: ['documents', id] }, label: 'Q4 plan' });
  } finally {
    controller.dispose();
    view.dispose();
    host.remove();
  }
});
