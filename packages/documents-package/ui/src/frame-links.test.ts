// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LoroDoc } from 'loro-crdt';
import { mount } from './index';
import { DocumentEditor } from './editor/view';
import { schema } from './editor/schema';
import { FrameLinks } from '../../../../apps/teamarness-desktop/src/package-frame/links';
import { LinkHost } from '../../../../apps/teamarness-desktop/src/package-frame/link-host';
import { createPortPackageClient } from '../../../../apps/teamarness-desktop/src/package-frame/port-client';
import { FRAME_CONNECT_TIMEOUT_MS } from '../../../../apps/teamarness-desktop/src/package-frame/deadline';
import { parseFrameMessage, type FrameToShellMessage, type ShellToFrameMessage } from '../../../../apps/teamarness-desktop/src/package-frame/protocol';
import { createTestMountContext } from '@teamarness/package-ui-sdk/testing';
import type { LinkTarget, PackageValue } from '@teamarness/package-ui-sdk';

const A = 'a'.repeat(64), B = 'b'.repeat(64), collection = 'c'.repeat(64);
const target = (id = A, heading = false): LinkTarget => ({ segments: ['documents', id], ...(heading ? { fragment: 'later-heading' } : {}) });
const snapshot = { availability: 'current', warnings: [], collections: [{ id: collection, name: 'Plans', archived: false }], documents: [A, B].map((id, i) => ({ id, collectionId: collection, folder: '', title: `Document ${i ? 'B' : 'A'}`, archived: false })) };
const closes: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0)) await close(); vi.restoreAllMocks(); vi.useRealTimers(); });
const tick = () => vi.advanceTimersByTimeAsync(0);
type Subscribe = Extract<FrameToShellMessage, { kind: 'subscribe' }>;
type Request = Extract<FrameToShellMessage, { kind: 'request' }>;

// Script only the backend wire boundary. Actual PortPackageClient owns subscription
// establishment, event ACKs and close. Host UI ACK does not await backend body readiness.
async function setup(initial: LinkTarget | null = target(), options: { prompt?: boolean; host?: boolean; holdUpdates?: boolean } = {}) {
  vi.useFakeTimers();
  const wire: FrameToShellMessage[] = [], hostWire: ShellToFrameMessage[] = [], outcomes: string[] = [], faults: string[] = [];
  const sessions: Subscribe[] = [], updates: Request[] = [], subscribed = new Set<number>(), closed = new Set<number>();
  let host: LinkHost | undefined;
  const client = createPortPackageClient({ postMessage(value) {
    const message = parseFrameMessage(value);
    if (!message) throw new Error('Invalid Client wire message');
    if (message.kind === 'request') {
      if (message.operation === 'documents.document.update') { updates.push(message); if (options.holdUpdates) return; }
      const value: PackageValue = message.operation === 'documents.snapshot' ? snapshot : message.operation === 'documents.comments' ? { comments: [] } : {};
      queueMicrotask(() => client.handle({ kind: 'response', id: message.id, ok: true, value }));
    } else if (message.kind === 'subscribe') {
      if (message.operation === 'documents.document.session') sessions.push(message);
      if (message.operation !== 'documents.document.session' || options.prompt) queueMicrotask(() => release(message));
    } else if (message.kind === 'unsubscribe') {
      closed.add(message.id);
      queueMicrotask(() => client.handle({ kind: 'unsubscribed', id: message.id }));
    }
  } }, { onListenerFault: () => faults.push('listener fault') });
  function release(session: Subscribe) { subscribed.add(session.id); client.handle({ kind: 'subscribed', id: session.id }); }
  const sequences = new Map<number, number>();
  function event(session: Subscribe, payload: PackageValue) {
    if (!subscribed.has(session.id) || closed.has(session.id)) throw new Error('event outside open subscription');
    const sequence = sequences.get(session.id) ?? 0; sequences.set(session.id, sequence + 1);
    client.handle({ kind: 'event', id: session.id, sequence: String(sequence), payload });
  }
  const frame = new FrameLinks(initial, message => { wire.push(message); host?.receive(message); });
  if (options.host !== false) host = new LinkHost(initial, message => {
    hostWire.push(message);
    if (message.kind === 'links_cancel') frame.cancel(message.revision);
    if (message.kind === 'links_navigate') frame.navigate(message.revision, message.target);
  }, { current: () => {}, follow: async () => {}, copy: async () => ({ ok: true }), outcome: value => outcomes.push(value) });
  const element = document.createElement('div'); document.body.append(element);
  const root = element.attachShadow({ mode: 'open' });
  const unmount = await mount(createTestMountContext({ root, client: client.client, links: frame.api, displayName: 'Documents' }));
  host?.didMount(); frame.mounted(); await tick();
  closes.push(async () => { host?.dispose(); frame.dispose(); await unmount(); await client.dispose(); element.remove(); });
  const completion = () => wire.filter(message => message.kind === 'links_complete');
  const state = () => ({ title: root.querySelector('.editor-title')?.textContent, status: root.querySelector('.editor-status')?.textContent, body: root.querySelector('.ProseMirror')?.textContent ?? null });
  async function body(session: Subscribe, pending = false) {
    const id = (session.payload as { documentId: string }).documentId;
    const bytes = pending ? null : bodyBytes();
    event(session, { event: 'begin', documentId: id, sessionPeer: String(1000 + session.id), version: '0', chunks: bytes ? 1 : 0, editable: !pending });
    if (bytes) event(session, { event: 'chunk', documentId: id, chunkIndex: 0, chunk: Buffer.from(bytes).toString('base64') });
    event(session, { event: 'end', documentId: id }); await tick();
  }
  return { frame, host, root, sessions, updates, release, body, state, completion, outcomes, hostWire, faults, closed, client, unmount };
}

function bodyBytes() {
  const loro = new LoroDoc();
  loro.import(new Uint8Array(readFileSync(join(import.meta.dirname, '../../fixtures/body-trees/from-rust/00-genesis.loro'))));
  const editor = new DocumentEditor({ guard: { unsentBytes: () => 0, flush: () => {} }, onCopyMarkdown: () => {}, onComment: () => {} });
  editor.bind(loro, true);
  const pm = editor.editorView!;
  pm.dispatch(pm.state.tr.replaceWith(0, pm.state.doc.content.size, [schema.node('paragraph', null, schema.text('Start body')), schema.node('heading', { level: 2 }, schema.text('Later heading'))]));
  loro.commit(); const bytes = loro.export({ mode: 'snapshot' }); editor.destroy(); return bytes;
}

for (const initial of [true, false]) for (const heading of [true, false]) {
  it(`completes ${initial ? 'initial' : 'live'} ${heading ? 'heading' : 'plain'} presentation before Client ACK, retaining location beyond 10 seconds`, async () => {
    const scroll = vi.spyOn(DocumentEditor.prototype, 'scrollToLocation'); // call-through, not a scroll stub
    const h = await setup(initial ? target(A, heading) : null);
    if (!initial) { h.host!.navigate(target(A, heading)); await tick(); }
    expect(h.state()).toEqual({ title: 'Document A', status: 'Opening…', body: null });
    expect(h.sessions).toHaveLength(1); expect(h.outcomes).toEqual(['complete']);
    await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
    expect(h.outcomes).toEqual(['complete']);
    expect(h.hostWire.some(message => message.kind === 'links_cancel')).toBe(false);
    h.release(h.sessions[0]!); await tick(); await h.body(h.sessions[0]!);
    expect(h.state().body).toBe('Start bodyLater heading');
    expect(scroll.mock.calls).toEqual([[heading ? 'later-heading' : undefined]]);
    expect(h.faults).toEqual([]);
  });
}

it.each([false, true])('prompt ACK with delayed body (%s heading) does not wait for remote content', async heading => {
  const scroll = vi.spyOn(DocumentEditor.prototype, 'scrollToLocation');
  const h = await setup(target(A, heading), { prompt: true });
  expect(h.outcomes).toEqual(['complete']); expect(h.state().status).toBe('Opening…');
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  await h.body(h.sessions[0]!);
  expect(scroll.mock.calls).toEqual([[heading ? 'later-heading' : undefined]]);
  expect(h.outcomes).toEqual(['complete']);
});

it('starts B promptly while A ACK is unresolved and closes late A without replacing B', async () => {
  const scroll = vi.spyOn(DocumentEditor.prototype, 'scrollToLocation');
  const h = await setup(target(A, true));
  h.host!.navigate(target(B, true)); await tick();
  expect(h.sessions).toHaveLength(2); expect(h.state().title).toBe('Document B');
  expect(h.outcomes).toEqual(['complete', 'complete']);
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  h.release(h.sessions[1]!); await tick(); await h.body(h.sessions[1]!);
  // Queued A opening is legal after ACK but before the late stream is closed.
  h.release(h.sessions[0]!); await h.body(h.sessions[0]!);
  expect(h.closed.has(h.sessions[0]!.id)).toBe(true);
  expect(h.state().title).toBe('Document B'); expect(h.state().body).toBe('Start bodyLater heading');
  expect(scroll.mock.calls).toEqual([['later-heading']]); expect(h.faults).toEqual([]);
  expect(h.outcomes).toEqual(['complete', 'complete']);
});

it('FrameLinks alone completes while the subscription is unacknowledged', async () => {
  const h = await setup(target(A, true), { host: false });
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  expect(h.completion()).toEqual([{ kind: 'links_complete', revision: 1, outcome: 'complete' }]);
});

it('keeps pending-history location and reuses the same Document session', async () => {
  const scroll = vi.spyOn(DocumentEditor.prototype, 'scrollToLocation');
  const h = await setup(target(A, true), { prompt: true });
  await h.body(h.sessions[0]!, true);
  expect(h.state().status).toBe('Waiting for history');
  h.host!.navigate(target(A)); await tick();
  expect(h.sessions).toHaveLength(1); expect(h.outcomes).toEqual(['complete', 'complete']);
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  await h.body(h.sessions[0]!);
  expect(scroll.mock.calls).toEqual([[undefined]]);
});

it('completes unknown Documents without a session or fallback', async () => {
  const h = await setup(target('f'.repeat(64), true));
  expect(h.state().title).toBe('Document not found'); expect(h.sessions).toEqual([]); expect(h.outcomes).toEqual(['complete']);
});

it('explicit cancellation invalidates the deferred heading but retains the selected editor', async () => {
  const scroll = vi.spyOn(DocumentEditor.prototype, 'scrollToLocation');
  const h = await setup(target(A, true));
  expect(h.outcomes).toEqual(['complete']); h.host!.cancel();
  h.release(h.sessions[0]!); await tick(); await h.body(h.sessions[0]!);
  expect(h.outcomes).toEqual(['complete']); expect(scroll.mock.calls).toEqual([]);
  expect(h.state().title).toBe('Document A'); expect(h.state().body).toBe('Start bodyLater heading');
});

it('disposal closes a late-established subscription and never renders its body', async () => {
  const h = await setup(target(A, true));
  expect(h.outcomes).toEqual(['complete']);
  h.host!.dispose(); h.frame.dispose(); await h.unmount(); await tick();
  h.release(h.sessions[0]!); await h.body(h.sessions[0]!);
  expect(h.root.querySelector('.editor-title')).toBeNull();
  expect(h.closed.has(h.sessions[0]!.id)).toBe(true); expect(h.outcomes).toEqual(['complete']);
});

it('local selection invalidates A location while its ACK remains unresolved', async () => {
  const scroll = vi.spyOn(DocumentEditor.prototype, 'scrollToLocation');
  const h = await setup(target(A, true));
  const button = [...h.root.querySelectorAll('button')].find(value => value.textContent === 'Document B');
  expect(button).toBeDefined(); button!.click(); await tick();
  expect(h.sessions).toHaveLength(2); expect(h.state().title).toBe('Document B');
  h.release(h.sessions[1]!); await tick(); await h.body(h.sessions[1]!);
  h.release(h.sessions[0]!); await h.body(h.sessions[0]!);
  expect(h.closed.has(h.sessions[0]!.id)).toBe(true); expect(scroll.mock.calls).toEqual([]);
  expect(h.state().title).toBe('Document B');
});

it('awaits old unsaved-edit flush before B presentation, but not B subscription ACK after presentation', async () => {
  const bind = vi.spyOn(DocumentEditor.prototype, 'bind');
  const h = await setup(target(), { holdUpdates: true });
  h.release(h.sessions[0]!); await tick(); await h.body(h.sessions[0]!);
  const editor = bind.mock.contexts.find((value): value is DocumentEditor => value instanceof DocumentEditor && value.element.getRootNode() === h.root)!;
  const pm = editor.editorView!;
  pm.dispatch(pm.state.tr.insertText('unsaved ', 1));
  h.host!.navigate(target(B, true)); await tick();
  expect(h.updates).toHaveLength(1);
  const update = h.updates[0]!;
  expect(update.payload).toMatchObject({ documentId: A });
  expect(h.sessions).toHaveLength(1); expect(h.state().title).toBe('Choose a Document');
  await vi.advanceTimersByTimeAsync(500);
  expect(h.sessions).toHaveLength(1); expect(h.outcomes).toEqual(['complete']);
  h.client.handle({ kind: 'response', id: update.id, ok: true, value: { requestId: (update.payload as { requestId: string }).requestId } });
  await tick();
  expect(h.closed.has(h.sessions[0]!.id)).toBe(true); expect(h.sessions).toHaveLength(2);
  expect(h.state()).toEqual({ title: 'Document B', status: 'Opening…', body: null });
  expect(h.outcomes).toEqual(['complete', 'complete']);
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  expect(h.outcomes).toEqual(['complete', 'complete']);
  h.release(h.sessions[1]!); await tick();
  expect(h.outcomes).toEqual(['complete', 'complete']);
});

it('retries rejected subscription setup independently of completed navigation', async () => {
  const scroll = vi.spyOn(DocumentEditor.prototype, 'scrollToLocation');
  const h = await setup(target(A, true));
  expect(h.outcomes).toEqual(['complete']);
  h.client.handle({ kind: 'subscribe_failed', id: h.sessions[0]!.id, error: { version: 1, namespace: 'teamarness.package-host', code: 'overloaded', stage: 'protocol', affectedPackage: null, affectedInstance: null, retryable: true, recovery: 'none', diagnosticId: 'fixture-subscribe-failure', packageError: null } });
  await tick(); expect(h.state().status).toBe('Opening…');
  await vi.advanceTimersByTimeAsync(1000); expect(h.sessions).toHaveLength(2);
  h.release(h.sessions[1]!); await tick(); await h.body(h.sessions[1]!);
  expect(h.state().body).toBe('Start bodyLater heading'); expect(h.faults).toEqual([]);
  expect(scroll.mock.calls).toEqual([['later-heading']]); expect(h.outcomes).toEqual(['complete']);
});

it('reuses an unacknowledged same-Document session and keeps only the latest location', async () => {
  const scroll = vi.spyOn(DocumentEditor.prototype, 'scrollToLocation');
  const h = await setup(target(A, true));
  h.host!.navigate(target(A)); await tick();
  expect(h.sessions).toHaveLength(1); expect(h.outcomes).toEqual(['complete', 'complete']);
  h.release(h.sessions[0]!); await tick(); await h.body(h.sessions[0]!);
  expect(scroll.mock.calls).toEqual([[undefined]]);
});

it('does not retry rejected startup for an obsolete session after B commits', async () => {
  const h = await setup(target(A, true));
  h.host!.navigate(target(B, true)); await tick();
  expect(h.sessions).toHaveLength(2); expect(h.state().title).toBe('Document B');
  h.client.handle({ kind: 'subscribe_failed', id: h.sessions[0]!.id, error: { version: 1, namespace: 'teamarness.package-host', code: 'overloaded', stage: 'protocol', affectedPackage: null, affectedInstance: null, retryable: true, recovery: 'none', diagnosticId: 'fixture-obsolete-subscribe', packageError: null } });
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  expect(h.sessions).toHaveLength(2); expect(h.outcomes).toEqual(['complete', 'complete']);
  h.release(h.sessions[1]!); await tick(); await h.body(h.sessions[1]!);
  expect(h.state().title).toBe('Document B'); expect(h.faults).toEqual([]);
});
