// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from './index';
import { FrameLinks } from '../../../../apps/teamarness-desktop/src/package-frame/links';
import { LinkHost } from '../../../../apps/teamarness-desktop/src/package-frame/link-host';
import { FRAME_CONNECT_TIMEOUT_MS } from '../../../../apps/teamarness-desktop/src/package-frame/deadline';
import { createFakePackageClient, createTestMountContext } from '../../../teamarness-package-ui-sdk/src/testing';
import type { FrameToShellMessage } from '../../../../apps/teamarness-desktop/src/package-frame/protocol';
import type { PackageValue, LinkTarget } from '../../../teamarness-package-ui-sdk/src/index';

const channel = '1'.repeat(32), other = '2'.repeat(32), messageA = 'a'.repeat(32), messageB = 'b'.repeat(32);
const targetA = { segments: ['channels', channel, 'messages', messageA] };
const targetB = { segments: ['channels', other, 'messages', messageB] };
const channelTarget = { segments: ['channels', channel] };
const snapshot = { availability: 'current', channels: [
  { id: channel, slug: 'known-a', canHide: true, unreadCount: 0 },
  { id: other, slug: 'known-b', canHide: true, unreadCount: 0 },
] };
const page = (id = messageA, status = 'ready'): PackageValue => ({
  messages: status === 'ready' ? [{ id, position: '40', author: 'Alice', markdown: 'Remote history arrived', isLocal: false }] : [],
  pending: status === 'ready' ? [] : [{ id, position: '40', status }],
  epoch: 'e'.repeat(32), revision: '1', target: status,
});
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); vi.useRealTimers(); });

// Only the public PackageClient backend boundary is controlled. Production mount,
// registration, controller, view, FrameLinks, and (optionally) LinkHost are untouched.
async function setup(initialTarget: LinkTarget, withHost = false) {
  vi.useFakeTimers();
  const wire: FrameToShellMessage[] = [], outcomes: string[] = [];
  const reads: { operation: string; payload: PackageValue; resolve(value: PackageValue): void; reject(error: Error): void }[] = [];
  const requestHistory = (operation: string) => (payload: PackageValue) => new Promise<PackageValue>((resolve, reject) => reads.push({ operation, payload, resolve, reject }));
  const backend = createFakePackageClient({ requests: {
    'conversations.snapshot': () => snapshot,
    'conversations.draft.get': () => ({ text: '' }),
    'conversations.draft.set': () => ({}),
    'conversations.channel.open': requestHistory('open'),
    'conversations.channel.jump': requestHistory('jump'),
    'conversations.channel.changes': () => ({ events: [], continuation: '1', highWater: '1' }),
  }, subscriptions: { 'conversations.changes': () => undefined, 'conversations.principals': () => undefined } });
  let host: LinkHost | undefined;
  const frame = new FrameLinks(initialTarget, value => { wire.push(value); host?.receive(value); });
  if (withHost) host = new LinkHost(initialTarget, value => {
    if (value.kind === 'links_cancel') frame.cancel(value.revision);
    else if (value.kind === 'links_navigate') frame.navigate(value.revision, value.target);
  }, { current: () => undefined, follow: async () => undefined, copy: async () => ({ ok: true }), outcome: value => outcomes.push(value) });
  const element = document.createElement('div'); document.body.append(element);
  const root = element.attachShadow({ mode: 'open' });
  const unmount = await mount(createTestMountContext({ root, client: backend.client, links: frame.api, displayName: 'Conversations' }));
  host?.didMount(); frame.mounted();
  cleanup.push(async () => { host?.dispose(); frame.dispose(); await unmount(); element.remove(); });
  await vi.advanceTimersByTimeAsync(0);
  const completions = () => wire.filter(m => m.kind === 'links_complete');
  const status = () => root.querySelector('.history-status')?.textContent;
  const rows = () => [...root.querySelectorAll('[data-message-id]')].map(row => row.getAttribute('data-message-id'));
  return { root, frame, host, reads, completions, status, rows, outcomes, close: cleanup.at(-1)! };
}


it.each([['Message', targetA, 'jump'], ['Channel', channelTarget, 'open']] as const)('%s completes on committed loading and accepts current history beyond the deadline', async (_kind, target, operation) => {
  const h = await setup(target, true);
  expect(FRAME_CONNECT_TIMEOUT_MS).toBe(10_000);
  expect(h.reads).toHaveLength(1); expect(h.reads[0]!.operation).toBe(operation);
  expect(h.root.textContent).toContain('#known-a');
  expect(h.status()).toBe('Loading Channel history…');
  expect(h.outcomes).toEqual(['complete']);
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  expect(h.status()).toBe('Loading Channel history…');
  expect(h.outcomes).toEqual(['complete']);
  h.reads[0]!.resolve(page()); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([messageA]);
});

it.each([targetA, channelTarget])('starts B while A history is unresolved and rejects late A results', async target => {
  const h = await setup(target);
  h.frame.navigate(2, targetB); await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(2);
  expect(h.status()).toBe('Loading Channel history…');
  expect(h.completions()).toEqual([
    { kind: 'links_complete', revision: 1, outcome: 'complete' },
    { kind: 'links_complete', revision: 2, outcome: 'complete' },
  ]);
  h.reads[1]!.resolve(page(messageB)); await vi.advanceTimersByTimeAsync(0);
  h.reads[0]!.resolve(page()); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([messageB]);
});

it.each([targetA, channelTarget])('presents rejected history as a Package error after navigation completes', async target => {
  const h = await setup(target, true);
  expect(h.outcomes).toEqual(['complete']);
  h.reads[0]!.reject(new Error('storage failure')); await vi.advanceTimersByTimeAsync(0);
  expect(h.status()).not.toBe('Loading Channel history…');
  expect(h.root.textContent).toMatch(/unavailable|load|retry/i);
  expect(h.root.textContent).not.toContain('Channel not found');
  expect(h.outcomes).toEqual(['complete']);
});

it('ignores history after disposal', async () => {
  const h = await setup(targetA);
  await h.close();
  h.reads[0]!.resolve(page()); await vi.advanceTimersByTimeAsync(0);
  expect(h.root.textContent).not.toContain('Remote history arrived');
});

it('keeps prompt pending readiness beyond the deadline', async () => {
  const h = await setup(targetA);
  h.reads[0]!.resolve(page(messageA, 'pending')); await vi.advanceTimersByTimeAsync(0);
  expect(h.root.textContent).toContain('Message awaiting history access');
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  expect(h.root.textContent).toContain('Message awaiting history access');
  expect(h.completions()).toEqual([{ kind: 'links_complete', revision: 1, outcome: 'complete' }]);
});

it('completes an unknown Channel without reading history or falling back to general', async () => {
  const h = await setup({ segments: ['channels', 'f'.repeat(32), 'messages', messageA] });
  expect(h.root.textContent).toContain('Channel not found'); expect(h.reads).toEqual([]);
  await vi.advanceTimersByTimeAsync(FRAME_CONNECT_TIMEOUT_MS + 1);
  expect(h.completions()).toEqual([{ kind: 'links_complete', revision: 1, outcome: 'complete' }]);
});

it.each([targetA, channelTarget])('local Channel selection invalidates late link history and its failure', async target => {
  const h = await setup(target);
  h.root.querySelector<HTMLButtonElement>(`[data-channel-id="${other}"]`)!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(2);
  h.reads[1]!.resolve(page(messageB)); await vi.advanceTimersByTimeAsync(0);
  h.reads[0]!.reject(new Error('old history failed')); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([messageB]);
  expect(h.root.textContent).toContain('#known-b');
  expect(h.root.textContent).not.toContain('temporarily unavailable');
});

it.each([targetA, channelTarget])('cancels background history after loading has completed navigation', async target => {
  const h = await setup(target);
  expect(h.completions()).toEqual([{ kind: 'links_complete', revision: 1, outcome: 'complete' }]);
  h.frame.cancel(2);
  h.reads[0]!.resolve(page()); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([]);
  expect(h.status()).not.toBe('Loading Channel history…');
  h.root.querySelector<HTMLButtonElement>(`[data-channel-id="${other}"]`)!.click();
  await vi.advanceTimersByTimeAsync(0);
  h.reads[1]!.resolve(page(messageB)); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([messageB]);
});
