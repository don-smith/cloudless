// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { Shell } from '../shell';
import { PackageShell, BrowserPackageShellView } from '../package-shell';
import type { PackageMountBridge, PackageFrameDom, PackageLinkOrigin } from '../package-mount';
import type { Membership } from '../contracts';
import type { PackageHostSnapshot, PackageManagementBridge } from '../package-contracts';
import type { PackageMountContext, PackageSubscription, CurrentResource, LinkTarget, PackageTier } from '@teamarness/package-ui-sdk';
import type { FrameToShellMessage, ShellToFrameMessage } from './protocol';
import type { FrameWindow } from './runtime';
import { PackageMountController } from '../package-mount';
import { runPackageFrame, PACKAGE_HOST_ELEMENT_ID } from './runtime';
import { parseFrameMessage, parseShellMessage } from './protocol';
import { parseInternalLink } from '../../../../packages/teamarness-package-ui-sdk/src/links';
import { createInstallationPackageVisibility } from '../package-visibility';
import { mount as mountBacklog } from '../../../../packages/backlog-package/ui/src/index';
import { createFakeBacklog, recordId, order } from '../../../../packages/backlog-package/ui/src/test-support/fake-backend';
import { renderMarkdownInto as ticket } from '../../../../packages/backlog-package/ui/src/markdown';
import { renderMarkdownInto as message } from '../../../../packages/conversations-package/ui/src/markdown';
import { renderMarkdownInto as comment } from '../../../../packages/documents-package/ui/src/markdown';
import fixture from '../../contracts/fixtures/bridge-contract.json';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const idA = recordId(2), idB = recordId(3), epic = recordId(1);
const identity = 'com.example.backlog';
const key = { packageIdentity: identity, workspaceId: fixture.workspace.id };
const prefix = `teamarness://${identity}.team/`;

async function harness(custom?: { identity: string; tier: PackageTier; cold: boolean }) {
  const mountedIdentities: string[] = [], seen: LinkTarget[] = [];
  const destination = custom?.identity ?? identity;
  const destinationKey = { ...key, packageIdentity: destination };
  const backend = createFakeBacklog({ epics: [{ epicId: epic, title: 'Epic', archived: false, createdOrder: order(1) }],
    tickets: [{ ticketId: idA, epicId: epic, title: 'Ticket A', body: '[bad](teamarness:bad)' }, { ticketId: idB, epicId: epic, title: 'Ticket B' }] });
  let snapshot: PackageHostSnapshot = { revision: 1, state: 'running', packages: [{ identity: destination, version: '1.0.0', displayName: 'Backlog', source: 'bundled', trust: 'application_bundled', uiContractDigest: 'a'.repeat(64) }],
    instances: [{ key: destinationKey, lifecycle: 'active', processGeneration: 1, mountState: 'mounted' }], diagnostics: [], registrations: [] };
  if (custom?.tier === 'personal') snapshot = { ...snapshot, registrations: [{ expectedIdentity: destination, directory: '/fixture', tier: 'personal', override: false, status: { kind: 'admitted' } }] };
  if (custom?.cold) snapshot = { ...snapshot,
    packages: [...snapshot.packages, { ...snapshot.packages[0]!, identity: 'org.example.source' }],
    instances: [...snapshot.instances, { ...snapshot.instances[0]!, key: { ...key, packageIdentity: 'org.example.source' } }],
  };
  let rejectRefresh = false, opens = 0, follows = 0, settledFollows = 0, refreshes = 0;
  let refreshGate: Promise<void> | null = null;
  let context: PackageMountContext, root: ShadowRoot, origin: PackageLinkOrigin;
  const ports: MessagePort[] = [], wire: FrameToShellMessage[] = [], incoming: ShellToFrameMessage[] = [], faults: { mount: string; code: "ui_exception" }[] = [], copied: string[] = [], reported: (CurrentResource | null)[] = [];
  const subscriptions = new Map<string, PackageSubscription>();
  const frame = { workspaceRail: document.createElement('div'), contextualNavigation: document.createElement('div'),
    shellScreen: document.createElement('div'), packageMount: document.createElement('div'), packageLinks: document.createElement('div') };
  const bridge: PackageMountBridge = {
    transport: {
      request: async (input) => backend.client.request(input.operation, input.payload),
      cancelRequest: async () => {},
      openSubscription: async (input, deliver) => {
        let sequence = 0;
        const sub = await backend.client.subscribe(input.operation, input.payload, payload => deliver({ mount: input.mount, subscription: input.subscription, sequence: String(sequence++), payload }));
        subscriptions.set(input.subscription, sub);
      },
      acknowledgeEvents: async () => {},
      closeSubscription: async (input) => { await subscriptions.get(input.subscription)?.close(); subscriptions.delete(input.subscription); },
      reportUiFault: async (input) => { faults.push(input); },
    },
    openMount: async (requested, view) => ({ mount: `mount-${++opens}`, loader: {
      token: 'a'.repeat(32), entrypoint: 'ui/index.js', view, uiHostVersion: 4, contractDigest: 'a'.repeat(64), nestedContent: false,
      package: { identity: requested.packageIdentity, version: '1.0.0', displayName: 'Backlog', source: 'bundled', tier: requested.packageIdentity === destination ? (custom?.tier ?? 'team') : 'team', trust: 'application_bundled', lifecycle: 'active', processGeneration: 1 },
      workspace: { id: fixture.workspace.id, name: 'Workspace' },
    } }),
    closeMount: async () => {}, reportUiFault: async (input) => { faults.push(input); },
    suspendBackend: async () => {}, recoverBackend: async () => {}, disposeBackend: async () => {},
  };
  const dom: PackageFrameDom = { create: () => {
    const host = document.createElement('div');
    const parent = {};
    const listeners: Parameters<FrameWindow["addEventListener"]>[1][] = [];
    runPackageFrame({
      window: { parent, addEventListener: (type, listener) => { if (type === 'message') listeners.push(listener); }, removeEventListener: () => {} },
      document: { getElementById: id => id === PACKAGE_HOST_ELEMENT_ID ? host : null, adoptedStyleSheets: [] },
      runtimeUrl: `teamarness-package://localhost/${'a'.repeat(32)}/__teamarness/frame-runtime.js`,
      importModule: async () => ({ mount: async (ctx: PackageMountContext) => {
        context = ctx; root = ctx.root; mountedIdentities.push(ctx.package.identity);
        if (!custom) return mountBacklog(ctx);
        const node = document.createElement('p'); node.textContent = 'Initial'; root.append(node);
        const unregister = ctx.links!.onNavigate(target => {
          seen.push(target); node.textContent = 'Custom target opened';
          ctx.links!.setCurrentResource({ target, label: 'Custom' });
        });
        return unregister;
      } }),
      createStyleSheet: () => new CSSStyleSheet(),
    });
    return {
      contentWindow: { postMessage: (data, _target, transfer) => {
        const port = transfer[0] as MessagePort; ports.push(port);
        port.addEventListener('message', (event) => incoming.push(event.data));
        for (const listener of listeners) listener({ source: parent, data, ports: transfer } as never);
      } },
      onLoad: (listener) => { queueMicrotask(listener); return () => {}; }, remove: () => {},
    };
  } };
  const mounts = new PackageMountController(bridge, dom, undefined, undefined, () => {
    const channel = new MessageChannel();
    channel.port1.addEventListener('message', event => wire.push(event.data));
    return channel;
  }, undefined, {
    opened: value => { origin = value; shell.packageLinkOpened(value); },
    current: (value, resource) => { reported.push(resource); shell.reportCurrentResource(value, resource); },
    cancelFollow: value => shell.cancelPackageFollow(value),
    follow: async (value, href) => { follows++; await shell.followPackageLink(value, href); settledFollows++; },
    copy: (value, resource) => shell.copyPackageLink(value, resource),
    outcome: (value, outcome) => shell.packageLinkOutcome(value, outcome),
  });
  const packageShell = new PackageShell({ snapshot: async () => { refreshes++; if (refreshGate) await refreshGate; if (rejectRefresh) throw new Error('offline'); return snapshot; }, subscribeHostState: async () => {} }, mounts, new BrowserPackageShellView(frame.packageMount));
  const noop = async () => {};
  const shell: Shell = new Shell(frame, {
    packageShell, copy: async text => { copied.push(text); },
    theme: { getPreference: () => 'system', selectPreference: () => {}, subscribe: () => () => {} },
    packageVisibility: createInstallationPackageVisibility({ storage: null }),
    packageManagement: {
      chooseDirectory: async () => null, inspectDirectory: async () => { throw new Error('unused'); },
      install: async () => { throw new Error('unused'); }, reload: async () => { throw new Error('unused'); },
      remove: async () => { throw new Error('unused'); }, writeOverride: async () => { throw new Error('unused'); },
      restart: noop, restartPackage: noop, authoringCatalog: async () => [],
    } satisfies PackageManagementBridge,
    workspaceActions: { selectWorkspace: () => {}, createWorkspace: noop, joinWorkspace: noop, rename: noop, renameWorkspace: noop, deleteWorkspace: noop, addAgent: noop, removeAgent: noop, renameAgent: noop, copyInvitation: noop, refreshMembership: noop, retry: noop, dismissError: () => {}, dismissMembershipRefreshWarning: () => {} },
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
  });
  cleanup.push(async () => { await mounts.unmount(); for (const port of ports) port.close(); });
  const model = { installation: fixture.installation, workspaces: [fixture.workspace], memberships: { [fixture.workspace.id]: fixture.membership as Membership }, principals: {}, activeWorkspaceId: fixture.workspace.id, loading: false, error: null, notice: null, membershipRefreshUnavailable: null, feedbackSection: null };
  await shell.updateWorkspace(model);
  shell.updatePackages(snapshot);
  await shell.navigate({ kind: 'package-instance', instance: custom?.cold ? { ...key, packageIdentity: 'org.example.source' } : destinationKey });
  await backend.publish();
  async function select(id: string) {
    const button = root.querySelector<HTMLButtonElement>(`[data-ticket-id="${id}"] .ticket-title`);
    expect(button, 'actual Backlog local-selection control').not.toBeNull(); button!.click();
    await vi.waitFor(() => expect(reported.at(-1)?.target.segments).toEqual(['tickets', id]));
    expect(backend.reads().at(-1)).toBe(id);
    expect(root.querySelector(`[data-ticket-id="${id}"] .ticket-title`)?.getAttribute('aria-current')).toBe('true');
  }
  if (custom) await vi.waitFor(() => expect(mountedIdentities).toHaveLength(1));
  else {
    await vi.waitFor(() => expect(root?.querySelector(`[data-ticket-id="${idA}"] .ticket-title`)).toBeTruthy());
    await select(idA);
  }
  return { shell, frame, backend, select, mountedIdentities, seen, wire, incoming, faults, copied, reported, snapshot, model,
    close: cleanup.at(-1)!,
    holdRefresh: () => {
      let fail!: (error: Error) => void;
      refreshGate = new Promise<void>((_resolve, reject) => { fail = reject; });
      return () => { fail(new Error("offline")); };
    },
    get refreshes() { return refreshes; }, get settledFollows() { return settledFollows; },
    get context() { return context; }, get root() { return root; }, get origin() { return origin; }, get opens() { return opens; }, get follows() { return follows; },
    rejectRefresh: (value: boolean) => { rejectRefresh = value; },
  };
}

for (const [name, href, expected] of [
  ['malformed', 'teamarness:bad', 'Invalid Internal Link.'],
  ['wrong-tier', `teamarness://${identity}.personal/tickets/${idA}`, 'different Package admission tier'],
  ['missing-package', 'teamarness://com.example.missing.team/widgets/a', 'not installed'],
  ['availability-failure', `${prefix}tickets/${idA}`, 'Could not establish Package availability'],
] as const) it(`Backlog local selection restores copying after ${name} without a remount`, async () => {
  const h = await harness();
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  expect(await h.context.links!.copyLink({ target: { segments: ['tickets', idA] }, label: 'Ticket A' })).toEqual({ ok: true });
  h.rejectRefresh(name === 'availability-failure');
  if (name === 'malformed') {
    const anchor = h.root.querySelector<HTMLAnchorElement>('a[href="teamarness:bad"]');
    expect(anchor).not.toBeNull(); anchor!.click();
  } else h.context.links!.follow(href);
  await vi.waitFor(() => expect(h.frame.packageLinks.textContent).toContain(expected));
  expect(h.origin.isCurrent()).toBe(true);
  expect(h.opens).toBe(1);
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: false, error: 'No resource selected' });
  await h.select(idB);
  const freshReport = h.wire.filter(m => m.kind === 'links_current').at(-1)!;
  expect(freshReport.resource!.label).toBe('Ticket B');
  expect(freshReport.revision).toBe(h.incoming.filter(m => m.kind === 'links_cancel').at(-1)!.revision);
  expect(h.reported.at(-1)).toEqual(freshReport.resource);
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  expect(await h.context.links!.copyLink({ target: { segments: ['tickets', idB] }, label: 'Ticket B' })).toEqual({ ok: true });
  expect(h.copied.at(-1)).toBe(`[Ticket B](${prefix}tickets/${idB})`);
  expect(h.faults).toEqual([]);
  h.rejectRefresh(false);
  h.context.links!.follow(`${prefix}tickets/${idA}`);
  await vi.waitFor(() => expect(h.reported.at(-1)?.target.segments).toEqual(['tickets', idA]));
  expect(h.opens).toBe(1);
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  await h.select(idB);
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  expect(await h.context.links!.copyLink({ target: { segments: ['tickets', idB] }, label: 'Ticket B' })).toEqual({ ok: true });
});

for (const [surface, render] of Object.entries({ ticket, message, comment })) {
  for (const size of [8191, 8192, 8193]) it(`SF-002 ${surface} rendered href ${size} bytes through production mount`, async () => {
    const h = await harness();
    const href = prefix + 'x'.repeat(size - prefix.length);
    expect(new TextEncoder().encode(href).length).toBe(size);
    const valid = size <= 8192;
    expect(parseInternalLink(href) !== null).toBe(valid);
    expect(parseFrameMessage({ kind: 'links_follow', href }) !== null).toBe(valid);
    const root = document.createElement('div');
    const before = h.follows;
    const unbind = render(root, `[go](${href})`, h.context.links!.follow);
    expect(h.follows).toBe(before);
    const anchor = root.querySelector('a')!;
    expect(anchor.getAttribute('href')).toBe(href);
    expect(anchor.hasAttribute('target')).toBe(false);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true }); anchor.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(valid ? h.root.textContent : h.frame.packageLinks.textContent).toContain(valid ? 'Unsupported Backlog link.' : 'Invalid Internal Link.'));
    if (valid) {
      expect(h.faults).toEqual([]);
      expect(h.follows).toBe(before + 1);
      expect(h.root.textContent).toContain('Unsupported Backlog link.');
      expect(h.origin.isCurrent()).toBe(true);
    } else {
      expect(h.faults).toEqual([]);
      expect(h.follows).toBe(before + 1);
      expect(h.frame.packageLinks.textContent).toContain('Invalid Internal Link.');
      expect(h.origin.isCurrent()).toBe(true);
      expect(h.frame.packageMount.textContent).not.toContain('This Package interface failed.');
    }
    unbind();
  });
}

it('SF-002 UTF-8 byte limit, not JS character count', async () => {
  const h = await harness();
  const href = prefix + 'é'.repeat(Math.floor((8192 - prefix.length) / 2) + 1);
  expect(href.length).toBeLessThan(8192);
  expect(new TextEncoder().encode(href).length).toBeGreaterThan(8192);
  expect(parseInternalLink(href)).toBeNull();
  expect(parseFrameMessage({ kind: 'links_follow', href })).toBeNull();
  const root = document.createElement('div');
  const unbind = ticket(root, `[go](${href})`, h.context.links!.follow);
  expect(root.querySelector('a')?.getAttribute('href')).toBe(href);
  root.querySelector<HTMLAnchorElement>('a')!.click();
  await vi.waitFor(() => expect(h.frame.packageLinks.textContent).toContain('Invalid Internal Link.'));
  expect(h.faults).toEqual([]);
  expect(h.frame.packageLinks.textContent).toContain('Invalid Internal Link.');
  unbind();
});

it('SF-002 stored Ticket body activation explains oversize without faulting its source', async () => {
  const h = await harness();
  const href = 'teamarness://a.b.team/' + 'x'.repeat(8192); // Original claim's exact example.
  const body = `[go](${href})`;
  expect(new TextEncoder().encode(body).length).toBeLessThan(65536);
  h.backend.remoteChange(idA, { body });
  await h.backend.publish();
  await vi.waitFor(() => expect(h.root.querySelector('a')?.getAttribute('href')).toBe(href));
  const anchor = h.root.querySelector<HTMLAnchorElement>('a');
  expect(anchor?.getAttribute('href')).toBe(href);
  expect(h.faults).toEqual([]);
  expect(h.follows).toBe(0);
  anchor!.click();
  await vi.waitFor(() => expect(h.frame.packageLinks.textContent).toContain('Invalid Internal Link.'));
  expect(h.faults).toEqual([]);
  expect(h.frame.packageLinks.textContent).toContain('Invalid Internal Link.');
  expect(h.origin.isCurrent()).toBe(true);
  expect(h.follows).toBe(1);
  await h.select(idB);
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
});

for (const change of ["Workspace", "generation", "tier", "update", "disposal"] as const) {
  it(`does not resume a retired source when availability fails after ${change} changes`, async () => {
    const h = await harness();
    const fail = h.holdRefresh();
    const before = h.refreshes;
    h.context.links!.follow(`${prefix}tickets/${idA}`);
    await vi.waitFor(() => expect(h.refreshes).toBe(before + 1));
    if (change === "Workspace") await h.shell.updateWorkspace({ ...h.model, activeWorkspaceId: "other",
      workspaces: [...h.model.workspaces, { ...fixture.workspace, id: "other" }] });
    if (change === "update") h.shell.setApplicationUpdating(true);
    if (change === "disposal") await h.close();
    if (change === "generation" || change === "tier") h.shell.updatePackages({ ...h.snapshot, revision: 2,
      instances: [{ ...h.snapshot.instances[0]!, processGeneration: 2 }],
      registrations: change === "tier" ? [{ directory: "/test/personal", expectedIdentity: identity, override: false,
        tier: "personal", status: { kind: "admitted" } }] : [] });
    fail();
    await vi.waitFor(() => expect(h.settledFollows).toBe(1));
    const resource = { target: { segments: ["tickets", idB] }, label: "Ticket B" };
    h.context.links!.setCurrentResource(resource);
    expect(await h.shell.copyCurrentLink()).toEqual({ ok: false, error: "No resource selected" });
    expect(await h.shell.copyPackageLink(h.origin, resource)).toEqual({ ok: false, error: "No resource selected" });
    expect(h.frame.packageLinks.textContent).not.toContain("Could not establish Package availability");
    expect(h.faults).toEqual([]);
  });
}

for (const cold of [false, true]) for (const tier of ['team', 'personal'] as const) {
  for (const identity of ['a.b', 'a'.repeat(63) + '.' + 'b'.repeat(62) + '.c']) {
    it(`rejects canonical expansion before ${cold ? 'cold' : 'live'} delivery with ${identity}.${tier}`, async () => {
      const h = await harness({ identity, tier, cold });
      const prefix = `teamarness://${identity}.${tier}/`;
      const beforeRefresh = h.refreshes;
      for (const [raw, encoded] of [['!', '%21'], ['é', '%C3%A9']]) {
        for (const fragment of [false, true]) {
          const start = prefix + (fragment ? 'item#' : '');
          const count = Math.floor((8192 - start.length) / encoded!.length);
          const padding = 'x'.repeat(8193 - start.length - count * encoded!.length);
          const href = start + raw!.repeat(count) + padding;
          expect(new TextEncoder().encode(href).length).toBeLessThan(8192);
          const follows = h.settledFollows;
          const root = document.createElement('div');
          const unbind = ticket(root, `[go](${href})`, h.context.links!.follow);
          const anchor = root.querySelector<HTMLAnchorElement>('a')!;
          expect(anchor.getAttribute('href')).toBe(href); anchor.click();
          await vi.waitFor(() => expect(h.settledFollows).toBe(follows + 1));
          expect(h.frame.packageLinks.textContent).toContain('Invalid Internal Link.');
          expect(anchor.getAttribute('href')).toBe(href);
          expect(h.wire.filter(message => message.kind === 'links_follow').at(-1)).toEqual({ kind: 'links_follow', href });
          expect(h.seen).toEqual([]); expect(h.opens).toBe(1); expect(h.faults).toEqual([]);
          expect(h.refreshes).toBe(beforeRefresh); // reject before changing destination availability/mount
          expect(h.incoming.some(message => message.kind === 'links_navigate')).toBe(false);
          unbind();
        }
      }
    });
    it(`delivers exact 8192-byte raw and encoded custom targets ${cold ? 'cold' : 'live'} with ${identity}.${tier}`, async () => {
      const h = await harness({ identity, tier, cold });
      const prefix = `teamarness://${identity}.${tier}/`;
      for (const [raw, encoded] of [['!', '%21'], ['é', '%C3%A9']]) {
        for (const fragment of [false, true]) {
          const start = prefix + (fragment ? 'item#' : '');
          const count = Math.floor((8192 - start.length) / encoded!.length);
          const padding = 'x'.repeat(8192 - start.length - count * encoded!.length);
          const decoded = raw!.repeat(count) + padding;
          const expected = fragment ? { segments: ['item'], fragment: decoded } : { segments: [decoded] };
          const canonical = start + encoded!.repeat(count) + padding;
          expect(canonical).toHaveLength(8192);
          for (const href of [start + decoded, canonical]) {
            const before = h.seen.length;
            h.context.links!.follow(href);
            await vi.waitFor(() => expect(h.seen).toHaveLength(before + 1));
            expect(h.seen.at(-1)).toEqual(expected);
            await vi.waitFor(() => expect(h.reported.at(-1)?.target).toEqual(expected));
            expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
            expect(h.copied.at(-1)).toBe(`[Custom](${canonical})`);
            expect(h.faults).toEqual([]);
          }
        }
      }
      expect(h.opens).toBe(cold ? 2 : 1);
      expect(h.mountedIdentities).toEqual(cold ? ['org.example.source', identity] : [identity]);
      expect(h.incoming.filter(message => message.kind === 'mount' || message.kind === 'links_navigate').every(message => parseShellMessage(message) !== null)).toBe(true);
    });
  }
}

it('rejects malformed own-resource copies without wire emission or source retirement', async () => {
  const h = await harness();
  for (const segments of [new Array<string>(1), Object.assign(new Array<string>(3), { 0: 'items', 2: 'one' }), [undefined], [], ['']]) {
    expect(await h.context.links!.copyLink({ target: { segments: segments as string[] }, label: 'Resource' }))
      .toEqual({ ok: false, error: 'Invalid Current Resource' });
  }
  expect(h.wire.some(message => message.kind === 'links_copy')).toBe(false);
  expect(h.faults).toEqual([]); expect(h.origin.isCurrent()).toBe(true); expect(h.copied).toEqual([]);
  expect(await h.context.links!.copyLink({ target: { segments: ['tickets', idA] }, label: 'Ticket A' })).toEqual({ ok: true });
  expect(h.copied).toEqual([`[Ticket A](${prefix}tickets/${idA})`]);
});
