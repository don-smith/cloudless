import Ajv from 'ajv';
import contract from '../../ui-contract.json';
// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from './index';
import { FrameLinks } from '../../../../apps/teamarness-desktop/src/package-frame/links';
import { LinkHost } from '../../../../apps/teamarness-desktop/src/package-frame/link-host';
import { FRAME_CONNECT_TIMEOUT_MS } from '../../../../apps/teamarness-desktop/src/package-frame/deadline';
import { createFakePackageClient, createTestMountContext, createPackageRequestError } from '../../../teamarness-package-ui-sdk/src/testing';
import type { FrameToShellMessage } from '../../../../apps/teamarness-desktop/src/package-frame/protocol';
import { parseInternalLink } from '@teamarness/package-ui-sdk';
import { parseLinkTarget } from '../../../../apps/teamarness-desktop/src/package-frame/protocol';
import type { ConversationsContract } from './contract.generated';
import type { PackageValue, LinkTarget } from '../../../teamarness-package-ui-sdk/src/index';

const channel = '1'.repeat(32), other = '2'.repeat(32), messageA = 'a'.repeat(32), messageB = 'b'.repeat(32);
const targetA = { segments: ['channels', channel, 'messages', messageA] };
const targetB = { segments: ['channels', other, 'messages', messageB] };
const channelTarget = { segments: ['channels', channel] };
const snapshot = { availability: 'current', channels: [
  { id: channel, slug: 'known-a', canHide: true, unreadCount: 0 },
  { id: other, slug: 'known-b', canHide: true, unreadCount: 0 },
] };
type OpenPage = ConversationsContract['requests']['conversations.channel.open']['response'];
type JumpPage = ConversationsContract['requests']['conversations.channel.jump']['response'];
const ordinaryPage = (id = messageA): OpenPage => ({
  messages: [{ id, position: '0'.repeat(82), author: 'd'.repeat(64), markdown: 'Remote history arrived', isLocal: false }],
  pending: [], epoch: 'e'.repeat(32), revision: '1',
});
const windowPage = (id = messageA, status: NonNullable<JumpPage['target']> = 'ready'): JumpPage => ({
  ...ordinaryPage(id), target: status,
  messages: status === 'ready' ? ordinaryPage(id).messages : [],
  pending: status === 'pending' || status === 'unavailable' ? [{ id, position: '0'.repeat(82), status }] : [],
});
const historyPage = (operation: string, id = messageA): OpenPage | JumpPage =>
  operation === 'open' ? ordinaryPage(id) : windowPage(id);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); vi.useRealTimers(); });

// Only the public PackageClient backend boundary is controlled. Production mount,
// registration, controller, view, FrameLinks, and (optionally) LinkHost are untouched.
async function setup(initialTarget: LinkTarget, withHost = false) {
  vi.useFakeTimers();
  const wire: FrameToShellMessage[] = [], outcomes: string[] = [];
  const reads: { operation: string; payload: PackageValue; resolve(value: PackageValue): void; reject(error: unknown): void }[] = [];
  const requestHistory = (operation: string) => (payload: PackageValue) => new Promise<PackageValue>((resolve, reject) => reads.push({ operation, payload, resolve: value => {
    const schema = operation === 'open' ? contract.$defs.page : contract.$defs.windowPage;
    const validate = new Ajv().compile({ ...schema, $defs: contract.$defs });
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true); resolve(value);
  }, reject }));
  const drafts = new Map<string, string>();
  const backend = createFakePackageClient({ contract, requests: {
    'conversations.snapshot': () => snapshot,
    'conversations.draft.get': payload => ({ text: drafts.get((payload as { channelId: string }).channelId) ?? '' }),
    'conversations.draft.set': payload => {
      const { channelId, text } = payload as { channelId: string; text: string };
      drafts.set(channelId, text); return {};
    },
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
  return { root, frame, host, reads, backend, completions, status, rows, outcomes, close: cleanup.at(-1)! };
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
  h.reads[0]!.resolve(historyPage(h.reads[0]!.operation)); await vi.advanceTimersByTimeAsync(0);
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
  h.reads[1]!.resolve(historyPage(h.reads[1]!.operation, messageB)); await vi.advanceTimersByTimeAsync(0);
  h.reads[0]!.resolve(historyPage(h.reads[0]!.operation)); await vi.advanceTimersByTimeAsync(0);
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
  h.reads[0]!.resolve(historyPage(h.reads[0]!.operation)); await vi.advanceTimersByTimeAsync(0);
  expect(h.root.textContent).not.toContain('Remote history arrived');
});

it('keeps prompt pending readiness beyond the deadline', async () => {
  const h = await setup(targetA);
  h.reads[0]!.resolve(windowPage(messageA, 'pending')); await vi.advanceTimersByTimeAsync(0);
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
  h.reads[1]!.resolve(historyPage(h.reads[1]!.operation, messageB)); await vi.advanceTimersByTimeAsync(0);
  h.reads[0]!.reject(new Error('old history failed')); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([messageB]);
  expect(h.root.textContent).toContain('#known-b');
  expect(h.root.textContent).not.toContain('temporarily unavailable');
});

it.each([targetA, channelTarget])('cancels background history after loading has completed navigation', async target => {
  const h = await setup(target);
  expect(h.completions()).toEqual([{ kind: 'links_complete', revision: 1, outcome: 'complete' }]);
  h.frame.cancel(2);
  h.reads[0]!.resolve(historyPage(h.reads[0]!.operation)); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([]);
  expect(h.status()).not.toBe('Loading Channel history…');
  h.root.querySelector<HTMLButtonElement>(`[data-channel-id="${other}"]`)!.click();
  await vi.advanceTimersByTimeAsync(0);
  h.reads[1]!.resolve(historyPage(h.reads[1]!.operation, messageB)); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([messageB]);
});

const storageFailure = () => createPackageRequestError({ stage: 'ui', retryable: true,
  packageError: { code: 'conversations.storage_failed', retryable: true } });
const retryButton = (root: ShadowRoot) => root.querySelector<HTMLButtonElement>('.retry-older')!;
async function deliverHref(h: Awaited<ReturnType<typeof setup>>, href: string) {
  const link = parseInternalLink(href);
  expect(link).not.toBeNull();
  const target = parseLinkTarget({ segments: link!.segments, ...(link!.fragment ? { fragment: link!.fragment } : {}) });
  expect(target).not.toBeNull();
  h.frame.navigate(2, target!); await vi.advanceTimersByTimeAsync(0);
}

it.each([false, true])('retires failed Message retry on unsupported delivery (snapshot first: %s)', async snapshotFirst => {
  const h = await setup(targetA);
  h.reads[0]!.reject(storageFailure()); await vi.advanceTimersByTimeAsync(0);
  expect(retryButton(h.root).hidden).toBe(false);
  await deliverHref(h, 'teamarness://dev.teamarness.conversations.team/unsupported');
  if (snapshotFirst) { await h.backend.emit('conversations.changes', snapshot); await vi.advanceTimersByTimeAsync(0); }
  expect(h.root.textContent).toContain('Unsupported Conversations link');
  expect(retryButton(h.root).hidden).toBe(true);
  // Even a queued activation on the old rendered control cannot erase the explanation.
  retryButton(h.root).click(); await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(60_000);
  await h.backend.emit('conversations.changes', snapshot); await vi.advanceTimersByTimeAsync(0);
  expect(h.root.textContent).toContain('Unsupported Conversations link');
  expect(h.status()).toBe(''); expect(h.reads).toHaveLength(1);
  expect(h.root.querySelector('[data-channel-id][aria-current="true"]')).toBeNull();
  h.root.querySelector<HTMLButtonElement>(`[data-channel-id="${channel}"]`)!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(2); expect(h.reads[1]!.operation).toBe('open');
  h.reads[1]!.resolve(historyPage(h.reads[1]!.operation)); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([messageA]); expect(h.status()).toBe('');
});

it('retires failed history ownership for an absent non-null Channel without requesting it', async () => {
  const h = await setup(targetA);
  h.reads[0]!.reject(storageFailure()); await vi.advanceTimersByTimeAsync(0);
  await deliverHref(h, `teamarness://dev.teamarness.conversations.team/channels/${'f'.repeat(32)}`);
  expect(h.root.textContent).toContain('Channel not found'); expect(retryButton(h.root).hidden).toBe(true);
  retryButton(h.root).click(); await vi.advanceTimersByTimeAsync(0);
  await h.backend.emit('conversations.changes', snapshot); await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(1); expect(h.status()).toBe('');
  expect(h.root.textContent).toContain('Channel not found');
});

it.each([['Message', targetA, 'jump'], ['Channel', channelTarget, 'open']] as const)('keeps ordinary %s history Retry applicable', async (_kind, target, operation) => {
  const h = await setup(target);
  h.reads[0]!.reject(storageFailure()); await vi.advanceTimersByTimeAsync(0);
  expect(retryButton(h.root).hidden).toBe(false); retryButton(h.root).click(); await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(2); expect(h.reads[1]!.operation).toBe(operation);
  expect(h.reads[1]!.payload).toEqual(h.reads[0]!.payload);
  h.reads[1]!.resolve(historyPage(h.reads[1]!.operation)); await vi.advanceTimersByTimeAsync(0);
  expect(h.rows()).toEqual([messageA]); expect(retryButton(h.root).hidden).toBe(true); expect(h.status()).toBe('');
});

it.each(['conversations.unknown_channel', 'conversations.channel_hidden'])('keeps %s distinct from retryable history failure', async code => {
  const h = await setup(targetA);
  h.reads[0]!.reject(createPackageRequestError({ packageError: { code } })); await vi.advanceTimersByTimeAsync(0);
  expect(h.root.textContent).toContain('Channel not found'); expect(retryButton(h.root).hidden).toBe(true);
  await deliverHref(h, 'teamarness://dev.teamarness.conversations.team/unsupported');
  expect(h.root.textContent).toContain('Unsupported Conversations link'); expect(h.status()).toBe('');
});

it('keeps a missing Message in its known Channel without a stale Retry', async () => {
  const h = await setup(targetA);
  h.reads[0]!.resolve(windowPage(messageA, 'missing')); await vi.advanceTimersByTimeAsync(0);
  expect(h.root.textContent).toContain('#known-a'); expect(h.root.textContent).toContain('Message not found');
  expect(retryButton(h.root).hidden).toBe(true);
});

it('retires retry ownership when a snapshot makes an explicit failed Channel unavailable', async () => {
  const h = await setup(targetA);
  h.reads[0]!.reject(storageFailure()); await vi.advanceTimersByTimeAsync(0);
  await h.backend.emit('conversations.changes', { ...snapshot, channels: [snapshot.channels[1]!] });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.root.textContent).toContain('Channel not found'); expect(retryButton(h.root).hidden).toBe(true);
  retryButton(h.root).click(); await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(1); expect(h.status()).toBe('');
});

it('clears destination-owned pending history feedback without losing a Channel draft', async () => {
  const h = await setup(targetA);
  h.reads[0]!.resolve(windowPage(messageA, 'pending')); await vi.advanceTimersByTimeAsync(0);
  const composer = h.root.querySelector<HTMLTextAreaElement>('textarea')!;
  composer.value = 'Unsent draft'; composer.dispatchEvent(new Event('input'));
  await deliverHref(h, 'teamarness://dev.teamarness.conversations.team/unsupported');
  expect(h.status()).toBe(''); expect(h.root.textContent).toContain('Unsupported Conversations link');
  h.root.querySelector<HTMLButtonElement>(`[data-channel-id="${channel}"]`)!.click(); await vi.advanceTimersByTimeAsync(0);
  h.reads[1]!.resolve(historyPage(h.reads[1]!.operation)); await vi.advanceTimersByTimeAsync(0);
  expect(composer.value).toBe('Unsent draft');
});

it('history fixtures satisfy the operation-specific closed response schemas', () => {
  const ajv = new Ajv();
  const window = ajv.compile({ ...contract.$defs.windowPage, $defs: contract.$defs });
  const ordinary = ajv.compile({ ...contract.$defs.page, $defs: contract.$defs });
  expect(window(windowPage(messageA, 'missing')), JSON.stringify(window.errors)).toBe(true);
  expect(ordinary(ordinaryPage()), JSON.stringify(ordinary.errors)).toBe(true);
});
