// @vitest-environment happy-dom
import type { PackageValue, PackageClient, LinkTarget, CurrentResource } from '@teamarness/package-ui-sdk';
import type { Snapshot, Change } from './contract.generated';
import type { FrameToShellMessage } from '../../../../apps/teamarness-desktop/src/package-frame/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import Ajv from 'ajv';
import contract from '../../ui-contract.json';
import { mount } from './index';
import { FrameLinks } from '../../../../apps/teamarness-desktop/src/package-frame/links';
import { parseLinkTarget, parseFrameMessage, parseShellMessage } from '../../../../apps/teamarness-desktop/src/package-frame/protocol';
import { LinkHost } from '../../../../apps/teamarness-desktop/src/package-frame/link-host';
import { createFakePackageClient, createTestMountContext, createPackageRequestError } from '../../../teamarness-package-ui-sdk/src/testing';
import { parseInternalLink } from '../../../teamarness-package-ui-sdk/src/index';
import type { WindowPage, Page, Message } from './contract.generated';

const ajv = new Ajv({ allErrors: true });
const check = (schema: object, value: unknown) => {
  const validate = ajv.compile({ ...schema, $defs: contract.$defs });
  if (!validate(value)) throw new Error(JSON.stringify(validate.errors));
  return value as PackageValue;
};
const channel = '1'.repeat(32), other = '2'.repeat(32), targetId = 'a'.repeat(32);
const remoteId = 'b'.repeat(32), localId = 'c'.repeat(32), epoch = 'e'.repeat(32);
const position = (n: number) => n.toString(16).padStart(82, '0');
const row = (id: string, n: number, markdown = 'Remote insert', isLocal = false): Message => ({ id, position: position(n), author: 'd'.repeat(64), markdown, isLocal });
const general = { id: '0'.repeat(32), slug: 'general', canHide: false, unreadCount: 0 };
const snapshot: Snapshot = { availability: 'current', channels: [
  general,
  { id: channel, slug: 'known-a', canHide: true, unreadCount: 0 },
  { id: other, slug: 'known-b', canHide: true, unreadCount: 0 },
] };
function decodedTarget(href: string) {
  const link = parseInternalLink(href)!;
  const target = parseLinkTarget({ segments: link.segments });
  expect(target).not.toBeNull(); return target!;
}
const channelTarget = decodedTarget(`teamarness://dev.teamarness.conversations.team/channels/${channel}`);
const messageTarget = decodedTarget(`teamarness://dev.teamarness.conversations.team/channels/${channel}/messages/${targetId}`);
const storageFailure = () => createPackageRequestError({ stage: 'ui', retryable: true, packageError: { code: 'conversations.storage_failed', retryable: true } });
const emptyWindow = (): WindowPage => ({ messages: [], pending: [], epoch, revision: '0', target: 'missing' });
const cursor = (direction: string, n: number) => btoa(JSON.stringify({ version: 1, channel, epoch, direction, position: position(n) })).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); vi.useRealTimers(); });
async function tick() { await vi.advanceTimersByTimeAsync(0); }

// Only the public backend boundary is scripted. Every request and successful response/event
// is checked against the real closed UI contract. No controller field/method is patched.
async function setup(options: { target?: LinkTarget; snapshotFails?: boolean; snapshotValue?: Snapshot; beforeDelivery?: Snapshot; window?: WindowPage; held?: boolean; holdMetadata?: boolean } = {}) {
  vi.useFakeTimers();
  const target = options.target ?? messageTarget;
  let revision = Number(options.window?.revision ?? 0);
  const messages: Message[] = [];
  const events: Change[] = [];
  let window: WindowPage = options.window ?? emptyWindow();
  let held = options.held ?? false;
  const reads: { operation: string; resolve: (v: PackageValue) => void; reject: (e: unknown) => void }[] = [];
  const drafts = new Map<string, string>();
  const closed: string[] = [];
  const changesAfter: string[] = [];
  const add = (m: Message) => {
    messages.push(m); revision++;
    events.push({ kind: 'insert', id: m.id, position: m.position, revision: String(revision), status: 'ready', message: m });
  };
  let snapshotRequests = 0;
  const handlers: Record<string, (p: PackageValue) => PackageValue | Promise<PackageValue>> = {
    'conversations.snapshot': () => { if (++snapshotRequests > 1 && options.holdMetadata) return new Promise((resolve, reject) => reads.push({ operation: 'snapshot', resolve, reject })); if (options.snapshotFails) throw storageFailure(); return options.snapshotValue ?? snapshot; },
    'conversations.channel.jump': () => held ? new Promise((resolve, reject) => reads.push({ operation: 'jump', resolve, reject })) : window,
    'conversations.channel.open': () => held ? new Promise((resolve, reject) => reads.push({ operation: 'open', resolve, reject })) : ({ messages: [...messages].reverse(), pending: [], epoch, revision: String(revision) } satisfies Page),
    'conversations.channel.changes': p => {
      const { after } = p as { after: string }; changesAfter.push(after);
      return { events: events.filter(e => BigInt(e.revision) > BigInt(after)), continuation: String(revision), highWater: String(revision) };
    },
    'conversations.message.post': p => { add(row(localId, 2, (p as {markdown:string}).markdown, true)); return { ok: true }; },
    'conversations.draft.get': p => ({ text: drafts.get((p as {channelId:string}).channelId) ?? '' }),
    'conversations.draft.set': p => { drafts.set((p as {channelId:string}).channelId, (p as {text:string}).text); return {}; },
    'conversations.channel.resolve': () => ({ messages: [], pending: [], missing: [] }),
  };
  const fake = createFakePackageClient({ contract, requests: Object.fromEntries(Object.entries(handlers).map(([op, fn]) => [op, async (p: PackageValue) => {
    check((contract.requests as Record<string, {request:object; response:object}>)[op]!.request, p);
    return check((contract.requests as Record<string, {request:object; response:object}>)[op]!.response, await fn(p));
  }])), subscriptions: { 'conversations.changes': () => undefined, 'conversations.principals': () => undefined } });
  const client: PackageClient = { ...fake.client, subscribe: async (operation, payload, handler, options) => {
    const sub = await fake.client.subscribe(operation, payload, handler, options);
    return { close: async () => { closed.push(operation); await sub.close(); } };
  } };
  const outcomes: string[] = [], wire: FrameToShellMessage[] = [], resources: (CurrentResource | null)[] = [];
  const frame = new FrameLinks(target, m => { const parsed = parseFrameMessage(m); expect(parsed).not.toBeNull(); wire.push(parsed!); host?.receive(parsed!); });
  const host = new LinkHost(target, raw => {
    const m = parseShellMessage(raw)!; expect(m).not.toBeNull();
    if (m.kind === 'links_navigate') frame.navigate(m.revision, m.target);
    if (m.kind === 'links_cancel') frame.cancel(m.revision);
  }, { current: r => resources.push(r), follow: async () => undefined, copy: async () => ({ ok: true }), outcome: o => outcomes.push(o) });
  const element = document.createElement('div'); document.body.append(element);
  const root = element.attachShadow({ mode: 'open' });
  const unmount = await mount(createTestMountContext({ root, client, links: frame.api, displayName: 'Conversations' }));
  const before = root.textContent;
  if (options.beforeDelivery) await fake.emit('conversations.changes', check(contract.subscriptions['conversations.changes'].event, options.beforeDelivery));
  host.didMount(); frame.mounted(); await tick();
  let disposed = false;
  const close = async () => { if (disposed) return; disposed = true; host.dispose(); frame.dispose(); await unmount(); element.remove(); };
  cleanups.push(close);
  const emit = async (value = snapshot) => { await fake.emit('conversations.changes', check(contract.subscriptions['conversations.changes'].event, value)); await tick(); };
  const rows = () => [...root.querySelectorAll('[data-message-id]')].map(e => e.getAttribute('data-message-id'));
  const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text)!;
  return { root, before, fake, host, frame, outcomes, wire, resources, closed, changesAfter, add, rows, button, emit, close, drafts, reads,
    setSnapshotFailure: (v: boolean) => { options.snapshotFails = v; }, setWindow: (v: WindowPage) => { window = v; }, setHeld: (v: boolean) => { held = v; },
    historyCalls: () => fake.calls.filter(c => c.operation === 'conversations.channel.open' || c.operation === 'conversations.channel.jump') };
}

it('unavailable metadata stays operational and unchanged-link retry reacquires metadata', async () => {
  const h = await setup({ target: channelTarget, snapshotFails: true });
  expect(h.before).toContain('Conversations is temporarily unavailable.');
  expect(h.root.textContent).toContain('Conversations is temporarily unavailable.');
  expect(h.root.textContent).not.toContain('Channel not found');
  expect(h.historyCalls()).toHaveLength(0);
  expect(h.outcomes).toEqual(['complete']);
  const reads = () => h.fake.calls.filter(c => c.operation === 'conversations.snapshot').length;
  const before = reads();
  h.host.navigate(channelTarget); await tick();
  expect(reads()).toBe(before + 1);
  expect(h.root.textContent).not.toContain('Channel not found');
  h.setSnapshotFailure(false);
  h.root.querySelector<HTMLButtonElement>('.retry-older')!.click(); await tick();
  expect(reads()).toBe(before + 2);
  expect(h.historyCalls()).toHaveLength(1);
  expect(h.root.textContent).not.toContain('temporarily unavailable');
  expect(h.root.textContent).toContain('#known-a');
  await h.close(); expect(h.closed.sort()).toEqual(['conversations.changes', 'conversations.principals']);
  const after = h.root.innerHTML; await h.emit(); expect(h.root.innerHTML).toBe(after);
});
it('late successful metadata allows explicit Message retry without losing the intended target', async () => {
  const h = await setup({ snapshotFails: true });
  expect(h.root.textContent).not.toContain('Channel not found');
  await h.emit();
  h.host.navigate(messageTarget); await tick();
  expect(h.historyCalls().map(c => c.operation)).toEqual(['conversations.channel.jump']);
  expect(h.root.textContent).toContain('Message not found');
});

it('CR008 schema-empty control: authoritative empty metadata is not-found (native normally includes general)', async () => {
  const h = await setup({ target: channelTarget, snapshotValue: { availability: 'current', channels: [] } });
  expect(h.before).not.toContain('temporarily unavailable');
  expect(h.root.textContent).toContain('Channel not found'); expect(h.historyCalls()).toHaveLength(0);
});
it('CR008 control: failed snapshot with successful stream metadata before delivery opens the valid Channel', async () => {
  const h = await setup({ target: channelTarget, snapshotFails: true, beforeDelivery: snapshot });
  expect(h.historyCalls()).toHaveLength(1); expect(h.outcomes).toEqual(['complete']);
  expect(h.root.textContent).not.toContain('Channel not found'); expect(h.root.textContent).not.toContain('temporarily unavailable');
});
it('acknowledged stream termination without metadata retains operational feedback', async () => {
  const h = await setup({ target: channelTarget, snapshotFails: true });
  h.fake.terminate('conversations.changes', null); await tick();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.root.textContent).not.toContain('Channel not found');
  expect(h.fake.calls.filter(c => c.operation === 'conversations.changes')).toHaveLength(1);
  expect(h.outcomes).toEqual(['complete']);
});

it('exhausted empty missing-Message window renders remote and acknowledged local inserts without following the tail', async () => {
  const h = await setup();
  expect(h.root.textContent).toContain('Message not found'); expect(h.rows()).toEqual([]);
  const textarea = h.root.querySelector<HTMLTextAreaElement>('textarea')!;
  textarea.value = 'Unsent draft'; textarea.dispatchEvent(new Event('input'));
  h.add(row(remoteId, 1)); await h.emit();
  expect(h.rows()).toEqual([remoteId]); expect(textarea.value).toBe('Unsent draft');
  expect(h.changesAfter).toEqual(['0']);
  textarea.value = 'Acknowledged local post'; textarea.dispatchEvent(new Event('input'));
  expect(h.button('Send').disabled).toBe(false);
  h.button('Send').click(); await tick();
  expect(h.fake.calls.filter(c => c.operation === 'conversations.message.post')).toHaveLength(1);
  expect(textarea.value).toBe(''); expect(h.rows()).toEqual([remoteId, localId]);
  expect(h.root.textContent).toContain('Acknowledged local post');
  expect(h.changesAfter).toEqual(['0', '1']);
  await h.emit();
  expect(h.changesAfter).toEqual(['0', '1', '2']); expect(h.rows()).toEqual([remoteId, localId]);
  expect(h.historyCalls()).toHaveLength(1); // No implicit head read/tail follow.
  expect(h.root.querySelector<HTMLButtonElement>('.retry-changes')!.hidden).toBe(true);
  textarea.value = 'Draft kept on latest'; textarea.dispatchEvent(new Event('input'));
  h.button('Jump to latest').click(); await tick();
  expect(h.rows()).toEqual([remoteId, localId]); expect(h.root.textContent).toContain('Acknowledged local post');
  expect(textarea.value).toBe('Draft kept on latest');
  expect(h.historyCalls().map(c => c.operation)).toEqual(['conversations.channel.jump', 'conversations.channel.open']);
  await h.close(); const html = h.root.innerHTML; await h.emit(); expect(h.root.innerHTML).toBe(html);
});
it('CR009 control: target insertion reopens a missing empty window', async () => {
  const h = await setup(); const m = row(targetId, 1, 'Target arrived');
  h.add(m); h.setWindow({ messages: [m], pending: [], epoch, revision: '1', target: 'ready' });
  await h.emit(); expect(h.rows()).toEqual([targetId]); expect(h.root.textContent).not.toContain('Message not found');
  expect(h.historyCalls().map(c => c.operation)).toEqual(['conversations.channel.jump', 'conversations.channel.jump']);
});
it('CR009 control: nonempty missing fallback with exhausted edges accepts remote and local posts', async () => {
  const neighbor = row('f'.repeat(32), 0, 'Neighbor');
  const h = await setup({ window: { messages: [neighbor], pending: [], epoch, revision: '1', target: 'missing' } });
  h.add(row(remoteId, 1)); await h.emit(); expect(h.rows()).toEqual([neighbor.id, remoteId]);
  const textarea = h.root.querySelector<HTMLTextAreaElement>('textarea')!;
  textarea.value = 'Visible local post'; textarea.dispatchEvent(new Event('input')); h.button('Send').click(); await tick();
  expect(h.rows()).toEqual([neighbor.id, remoteId, localId]); expect(textarea.value).toBe('');
});
it('CR009 control: genuine unloaded gap excludes disjoint tail while an interior row is admitted', async () => {
  const loaded = Array.from({ length: 32 }, (_, i) => row((i + 100).toString(16).padStart(32, '0'), 80 + 2 * i));
  loaded[15] = row(targetId, 110);
  const h = await setup({ window: { messages: loaded, pending: [], epoch, revision: '32', target: 'ready', older: cursor('older', 80), newer: cursor('newer', 142) } });
  h.add(row(remoteId, 200)); await h.emit(); expect(h.rows()).not.toContain(remoteId);
  const inside = row('9'.repeat(32), 81); h.add(inside); await h.emit(); expect(h.rows()).toContain(inside.id);
  expect(h.rows()).toHaveLength(33);
});
it('controls: stale linked read cannot replace local selection, drafts survive; ordinary history Retry remains functional', async () => {
  const h = await setup({ held: true });
  expect(h.reads).toHaveLength(1);
  const textarea = h.root.querySelector<HTMLTextAreaElement>('textarea')!;
  textarea.value = 'Retain original draft'; textarea.dispatchEvent(new Event('input'));
  h.root.querySelector<HTMLButtonElement>(`[data-channel-id="${other}"]`)!.click(); await tick();
  expect(h.reads).toHaveLength(2);
  h.reads[1]!.reject(storageFailure()); await tick();
  expect(h.root.querySelector<HTMLButtonElement>('.retry-older')!.hidden).toBe(false);
  h.root.querySelector<HTMLButtonElement>('.retry-older')!.click(); await tick();
  const m = row(remoteId, 1, 'Other Channel');
  h.reads[2]!.resolve({ messages: [m], pending: [], epoch, revision: '1' }); await tick();
  h.reads[0]!.resolve({ messages: [row(targetId, 1, 'Stale target')], pending: [], epoch, revision: '0', target: 'ready' }); await tick();
  expect(h.rows()).toEqual([remoteId]); expect(h.root.textContent).not.toContain('Stale target');
  h.root.querySelector<HTMLButtonElement>(`[data-channel-id="${channel}"]`)!.click(); await tick();
  h.reads[3]!.resolve({ messages: [], pending: [], epoch, revision: '0' }); await tick();
  expect(textarea.value).toBe('Retain original draft');
  h.host.navigate(messageTarget); await tick(); expect(h.reads).toHaveLength(5);
  await h.close(); const html = h.root.innerHTML;
  h.reads[4]!.resolve({ messages: [row(targetId, 1)], pending: [], epoch, revision: '0', target: 'ready' }); await tick();
  expect(h.root.innerHTML).toBe(html); expect(h.closed).toHaveLength(2);
});

it('CR008 production-shaped negative control: successful general-only metadata establishes target absence', async () => {
  const h = await setup({ target: channelTarget, snapshotValue: { availability: 'current', channels: [general], warnings: [] } });
  expect(h.before).not.toContain('temporarily unavailable');
  expect(h.root.textContent).toContain('Channel not found'); expect(h.historyCalls()).toHaveLength(0);
  expect(h.root.querySelector('[data-channel-id="' + general.id + '"][aria-current="page"]')).toBeNull();
});

it.each(['supersession', 'local selection', 'disposal'] as const)('held metadata settles navigation promptly and cannot replace %s', async action => {
  const h = await setup({ snapshotFails: true, holdMetadata: true });
  expect(h.reads).toHaveLength(1);
  expect(h.outcomes).toEqual(['complete']);
  await vi.advanceTimersByTimeAsync(10_001);
  expect(h.outcomes).toEqual(['complete']);
  expect(h.root.textContent).not.toContain('Channel not found');
  if (action === 'disposal') {
    await h.close();
    const before = h.root.innerHTML;
    h.reads[0]!.resolve(snapshot); await tick();
    expect(h.root.innerHTML).toBe(before);
    return;
  }
  await h.emit();
  if (action === 'local selection') h.root.querySelector<HTMLButtonElement>(`[data-channel-id="${other}"]`)!.click();
  else h.host.navigate({ segments: ['channels', other] });
  await tick();
  const composer = h.root.querySelector<HTMLTextAreaElement>('textarea')!;
  composer.value = 'New selection draft'; composer.dispatchEvent(new Event('input'));
  h.reads[0]!.resolve(snapshot); await tick();
  expect(h.root.querySelector('[data-channel-id][aria-current="page"]')?.getAttribute('data-channel-id')).toBe(other);
  expect(h.historyCalls()).toHaveLength(1);
  expect(h.historyCalls()[0]!.payload).toEqual({ channelId: other, limit: 32 });
  expect(composer.value).toBe('New selection draft');
});
it('held metadata success opens the intended Message only after a successful snapshot', async () => {
  const h = await setup({ snapshotFails: true, holdMetadata: true });
  expect(h.historyCalls()).toHaveLength(0); expect(h.outcomes).toEqual(['complete']);
  h.reads[0]!.resolve(snapshot); await tick();
  expect(h.historyCalls()).toHaveLength(1);
  expect(h.historyCalls()[0]!.payload).toEqual({ channelId: channel, messageId: targetId, limit: 32 });
  expect(h.root.textContent).toContain('Message not found');
});
