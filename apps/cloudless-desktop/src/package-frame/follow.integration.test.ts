/// <reference types="node" />
import Ajv from 'ajv';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import exhibitContract from '../../../../packages/exhibits-package/ui-contract.json';
import backlogContract from '../../../../packages/backlog-package/ui-contract.json';
const ajv = new Ajv({allErrors:true});
const validators = new Map<string, import("ajv").ValidateFunction>();
const violations: string[] = [];
function validate(operation: string, kind:'request'|'response'|'event', value: unknown) {
 const contract=operation.startsWith('backlog.') ? backlogContract : exhibitContract;
 const key=operation+':'+kind;
 let check=validators.get(key);
 if(!check) {check=ajv.compile({$defs:contract.$defs,...((contract.requests as Record<string, Record<string, object>>)[operation] ?? (contract.subscriptions as Record<string, Record<string, object>>)[operation])![kind]});validators.set(key,check);}
 if(!check(value)) {const message=`Fixture schema violation ${key}: ${JSON.stringify(check.errors)}`;violations.push(message);throw new Error(message);}
}
import { mount as mountExhibits } from '../../../../packages/exhibits-package/ui/src/index';
import { createFakePackageClient } from '@cloudless/package-ui-sdk/testing';
// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { Shell } from '../shell';
import { PackageShell, BrowserPackageShellView } from '../package-shell';
import type { PackageMountBridge, PackageFrameDom, PackageLinkOrigin } from '../package-mount';
import type { Membership } from '../contracts';
import type { PackageHostSnapshot, PackageManagementBridge } from '../package-contracts';
import type { PackageMountContext, PackageSubscription, CurrentResource, LinkTarget, PackageTier } from '@cloudless/package-ui-sdk';
import type { FrameToShellMessage, ShellToFrameMessage } from './protocol';
import type { FrameWindow } from './runtime';
import { PackageMountController } from '../package-mount';
import { runPackageFrame, PACKAGE_HOST_ELEMENT_ID } from './runtime';
import { parseFrameMessage, parseShellMessage } from './protocol';
import { parseInternalLink } from '../../../../packages/cloudless-package-ui-sdk/src/links';
import { createInstallationPackageVisibility } from '../package-visibility';
import { mount as mountBacklog } from '../../../../packages/backlog-package/ui/src/index';
import { createFakeBacklog, recordId, order } from '../../../../packages/backlog-package/ui/src/test-support/fake-backend';
import { renderMarkdownInto as ticket } from '../../../../packages/backlog-package/ui/src/markdown';
import { renderMarkdownInto as message } from '../../../../packages/conversations-package/ui/src/markdown';
import { renderMarkdownInto as comment } from '../../../../packages/documents-package/ui/src/markdown';
import fixture from '../../contracts/fixtures/bridge-contract.json';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); expect(violations.splice(0),'all fixture payloads obey production schema').toEqual([]); });
const idA = recordId(2), idB = recordId(3), epic = recordId(1);
const identity = 'com.example.backlog';
const key = { packageIdentity: identity, workspaceId: fixture.workspace.id };
const prefix = `cloudless://${identity}.team/`;

async function harness(custom?: { identity: string; tier: PackageTier; cold: boolean }, exhibits = false, actions: { copyInvitation?: (workspaceId: string) => Promise<boolean | void> } = {}) {
  const mountedIdentities: string[] = [], seen: LinkTarget[] = [];
  const destination = custom?.identity ?? identity;
  const destinationKey = { ...key, packageIdentity: destination };
  const exhibitBackend = exhibitsFixture();
  const backend = createFakeBacklog({ epics: [{ epicId: epic, title: 'Epic', archived: false, createdOrder: order(1) }],
    tickets: [{ ticketId: idA, epicId: epic, title: 'Ticket A', creator:'a'.repeat(64), lastEditor:'a'.repeat(64), body: `[bad](cloudless:bad) [self](${prefix}tickets/${idA}) [exhibit](cloudless://com.example.exhibits.team/snapshots/${snapshotA.snapshotId})` }, { ticketId: idB, epicId: epic, title: 'Ticket B', creator:'a'.repeat(64), lastEditor:'a'.repeat(64) }] });
  // These checks drive the List's rows; a fresh Backlog would open on the Board.
  backend.remembered = { view: 'list', lanes: 'none', filters: { epicId: null, priority: null, assignee: null, status: 'not_done', text: '' }, showArchived: false, drafts: {} };
  let snapshot: PackageHostSnapshot = { revision: 1, state: 'running', packages: [{ identity: destination, version: '1.0.0', displayName: 'Backlog', source: 'bundled', trust: 'application_bundled', uiContractDigest: 'a'.repeat(64) }],
    instances: [{ key: destinationKey, lifecycle: 'active', processGeneration: 1, mountState: 'mounted' }], diagnostics: [], registrations: [] };
  if (custom?.tier === 'personal') snapshot = { ...snapshot, registrations: [{ expectedIdentity: destination, directory: '/fixture', tier: 'personal', override: false, status: { kind: 'admitted' } }] };
  if (custom?.cold) snapshot = { ...snapshot,
    packages: [...snapshot.packages, { ...snapshot.packages[0]!, identity: 'org.example.source' }],
    instances: [...snapshot.instances, { ...snapshot.instances[0]!, key: { ...key, packageIdentity: 'org.example.source' } }],
  };
  if (exhibits) snapshot = { ...snapshot, packages: [...snapshot.packages, {...snapshot.packages[0]!, identity: exhibitIdentity}], instances: [...snapshot.instances, {...snapshot.instances[0]!, key: {...key, packageIdentity: exhibitIdentity}}] };
  let rejectCopy = false;
  const heldReads: {operation:string; value:unknown; release:()=>void}[] = [];
  let holdOperation: string | null = null;
  let rejectRefresh = false, opens = 0, follows = 0, settledFollows = 0, refreshes = 0;
  let refreshGate: Promise<void> | null = null;
  let context: PackageMountContext, root: ShadowRoot, origin: PackageLinkOrigin;
  const ports: MessagePort[] = [], wire: FrameToShellMessage[] = [], incoming: ShellToFrameMessage[] = [], faults: { mount: string; code: "ui_exception" }[] = [], copied: string[] = [], reported: (CurrentResource | null)[] = [];
  const subscriptions = new Map<string, PackageSubscription>();
  const frame = { toolbar: document.body.appendChild(document.createElement('header')),
    shellScreen: document.createElement('div'), packageMount: document.createElement('div'), notifications: document.createElement('div') };
  const bridge: PackageMountBridge = {
    transport: {
      request: async (input) => {
        const client = input.operation.startsWith('backlog.') ? backend.client : exhibitBackend.client;
        validate(input.operation,'request',input.payload);
        const value = await client.request(input.operation, input.payload);
        validate(input.operation,'response',value);
        if (input.operation === holdOperation) await new Promise<void>(release => heldReads.push({operation: input.operation, value, release}));
        return value;
      },
      cancelRequest: async () => {},
      openSubscription: async (input, deliver) => {
        let sequence = 0;
        validate(input.operation,'request',input.payload);
        const sub = await (input.operation.startsWith('backlog.') ? backend.client : exhibitBackend.client).subscribe(input.operation, input.payload, payload => {validate(input.operation,'event',payload);deliver({ mount: input.mount, subscription: input.subscription, sequence: String(sequence++), payload });});
        subscriptions.set(input.subscription, sub);
      },
      acknowledgeEvents: async () => {},
      closeSubscription: async (input) => { await subscriptions.get(input.subscription)?.close(); subscriptions.delete(input.subscription); },
      reportUiFault: async (input) => { faults.push(input); },
    },
    openMount: async (requested, view) => ({ mount: `mount-${++opens}`, loader: {
      token: 'a'.repeat(32), entrypoint: 'ui/index.js', view, uiHostVersion: 4, contractDigest: 'a'.repeat(64), nestedContent: requested.packageIdentity === exhibitIdentity,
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
      runtimeUrl: `cloudless-package://localhost/${'a'.repeat(32)}/__cloudless/frame-runtime.js`,
      importModule: async () => ({ mount: async (ctx: PackageMountContext) => {
        context = ctx; root = ctx.root; mountedIdentities.push(ctx.package.identity);
        if (ctx.package.identity === exhibitIdentity) return mountExhibits(ctx);
        if (!custom) return mountBacklog(ctx);
        const node = document.createElement('p'); node.textContent = 'Initial'; root.append(node);
        const draft = document.createElement('textarea'); draft.dataset.draft = ''; root.append(draft);
        const b = document.createElement('button'); b.dataset.selectB = ''; b.textContent = 'Select B'; root.append(b);
        const local = () => { node.textContent = 'B'; ctx.links!.setCurrentResource({ target: { segments: ['widgets', 'b'] }, label: 'B' }); };
        b.addEventListener('click', local);
        const unregister = ctx.links!.onNavigate(target => {
          seen.push(target);
          if (target.segments[1] === 'reject') { node.textContent = 'Navigation failed'; throw new Error('Unexpected custom navigation failure'); }
          node.textContent = 'Custom target opened';
          ctx.links!.setCurrentResource({ target, label: 'Custom' });
        });
        return () => { b.removeEventListener('click', local); unregister(); };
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
    packageShell, copy: async text => { if (rejectCopy) throw new DOMException('Clipboard permission denied', 'NotAllowedError'); copied.push(text); },
    theme: { getPreference: () => 'system', selectPreference: () => {}, subscribe: () => () => {} },
    packageVisibility: createInstallationPackageVisibility({ storage: null }),
    packageManagement: {
      chooseDirectory: async () => null, inspectDirectory: async () => { throw new Error('unused'); },
      install: async () => { throw new Error('unused'); }, reload: async () => { throw new Error('unused'); },
      remove: async () => { throw new Error('unused'); }, writeOverride: async () => { throw new Error('unused'); },
      restart: noop, restartPackage: noop, authoringCatalog: async () => [],
    } satisfies PackageManagementBridge,
    workspaceActions: { selectWorkspace: () => {}, createWorkspace: noop, joinWorkspace: noop, rename: noop, renameWorkspace: noop, deleteWorkspace: noop, addAgent: noop, removeAgent: noop, renameAgent: noop, removePerson: noop, removeDevice: noop, copyDevicePairingInvitation: noop, linkDevice: async () => false, copyInvitation: actions.copyInvitation ?? noop, refreshMembership: noop, retry: noop, dismissError: () => {}, dismissMembershipRefreshWarning: () => {} },
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
  });
  cleanup.push(async () => { await mounts.unmount(); for (const port of ports) port.close(); shell.dispose(); frame.toolbar.remove(); });
  const model = { installation: fixture.installation, workspaces: [fixture.workspace], memberships: { [fixture.workspace.id]: fixture.membership as Membership }, principals: {}, activeWorkspaceId: fixture.workspace.id, loading: false, error: null, notice: null, membershipRefreshUnavailable: null, memberRemovals: {}, feedbackSection: null };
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
  return { shell, frame, backend, exhibitBackend, heldReads,
    holdReads: (operation: string | null) => { holdOperation = operation; },
    rejectCopy: (value: boolean) => { rejectCopy = value; }, select, mountedIdentities, seen, wire, incoming, faults, copied, reported, snapshot, model,
    close: cleanup.at(-1)!,
    stallRefresh: () => {
      let release!:()=>void;
      refreshGate=new Promise<void>(r=>{release=()=>{refreshGate=null;r();};});
      return release;
    },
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


const exhibitIdentity = 'com.example.exhibits';
const snapshotA = {snapshotId: '1'.repeat(64), rootId: '1'.repeat(64), exhibitId:'shared-demo', title:'Snapshot A',
 author:'e'.repeat(64), orderKey:'0'.repeat(82), archived:false, locallyRemoved:false, conflict:false, defaultVisible:true, historicalNewest:true};
function exhibitsFixture() {
 let removed = false, openNumber = 0;
 const status = () => ({snapshotId:snapshotA.snapshotId, ready:!removed, locallyRemoved:removed, states:removed ? [] : [{state:'present',reason:'none',count:1}]});
 const fake = createFakePackageClient({ contract: exhibitContract, requests:{
 'exhibit.list': () => ({exhibits:[]}),
 'snapshot.preferences': () => ({showArchived:false}),
 'snapshot.list': () => ({snapshots:[{...snapshotA, locallyRemoved:removed}], highWater:'0'.repeat(64), showArchived:false}),
 'snapshot.read': () => ({...snapshotA, locallyRemoved:removed, entry:'index.html', files:[{path:'index.html',size:20,blobId:'b'.repeat(64),sha256:'c'.repeat(64)}],fileCount:1}),
 'snapshot.status': status,
 'snapshot.open': () => ({...status(), ...(removed ? {} : {url:`cloudless-content://localhost/${(++openNumber).toString(16).padStart(32,'0')}/index.html`})}),
 'snapshot.restore': () => {removed=false;return status();},
 'view.state': () => ({expanded:[]}),
 }, subscriptions:{'exhibits.changed':()=>undefined, 'snapshots.changed':()=>undefined}});
 return {...fake, removed: (value:boolean)=>{removed=value;}};
}

for (const [name, href, expected] of [
  ['malformed', 'cloudless:bad', 'Invalid Internal Link.'],
  ['wrong-tier', `cloudless://${identity}.personal/tickets/${idA}`, 'different Package admission tier'],
  ['missing-package', 'cloudless://com.example.missing.team/widgets/a', 'not installed'],
  ['availability-failure', `${prefix}tickets/${idA}`, 'Could not establish Package availability'],
] as const) it(`Backlog local selection restores copying after ${name} without a remount`, async () => {
  const h = await harness();
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  expect(await h.context.links!.copyLink({ target: { segments: ['tickets', idA] }, label: 'Ticket A' })).toEqual({ ok: true });
  h.rejectRefresh(name === 'availability-failure');
  if (name === 'malformed') {
    const anchor = h.root.querySelector<HTMLAnchorElement>('a[href="cloudless:bad"]');
    expect(anchor).not.toBeNull(); anchor!.click();
  } else h.context.links!.follow(href);
  await vi.waitFor(() => expect(h.frame.notifications.textContent).toContain(expected));
  expect(h.origin.isCurrent()).toBe(true);
  expect(h.opens).toBe(1);
  // The failed follow cleared the resource; until Backlog reports one, Copy link copies the Package root (ADR 0055).
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  expect(h.copied.at(-1)).toMatch(/\]\(cloudless:\/\/[^/)]+\/\)$/u);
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
    await vi.waitFor(() => expect(valid ? h.root.textContent : h.frame.notifications.textContent).toContain(valid ? 'Unsupported Backlog link.' : 'Invalid Internal Link.'));
    if (valid) {
      expect(h.faults).toEqual([]);
      expect(h.follows).toBe(before + 1);
      expect(h.root.textContent).toContain('Unsupported Backlog link.');
      expect(h.origin.isCurrent()).toBe(true);
    } else {
      expect(h.faults).toEqual([]);
      expect(h.follows).toBe(before + 1);
      expect(h.frame.notifications.textContent).toContain('Invalid Internal Link.');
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
  await vi.waitFor(() => expect(h.frame.notifications.textContent).toContain('Invalid Internal Link.'));
  expect(h.faults).toEqual([]);
  expect(h.frame.notifications.textContent).toContain('Invalid Internal Link.');
  unbind();
});

it('SF-002 stored Ticket body activation explains oversize without faulting its source', async () => {
  const h = await harness();
  const href = 'cloudless://a.b.team/' + 'x'.repeat(8192); // Original claim's exact example.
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
  await vi.waitFor(() => expect(h.frame.notifications.textContent).toContain('Invalid Internal Link.'));
  expect(h.faults).toEqual([]);
  expect(h.frame.notifications.textContent).toContain('Invalid Internal Link.');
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
    // The retired source's report never becomes what Copy link copies.
    await h.shell.copyCurrentLink();
    expect(h.copied.some((text) => text.includes("Ticket B"))).toBe(false);
    expect(await h.shell.copyPackageLink(h.origin, resource)).toEqual({ ok: false, error: "No resource selected" });
    expect(h.frame.notifications.textContent).not.toContain("Could not establish Package availability");
    expect(h.faults).toEqual([]);
  });
}

for (const cold of [false, true]) for (const tier of ['team', 'personal'] as const) {
  for (const identity of ['a.b', 'a'.repeat(63) + '.' + 'b'.repeat(62) + '.c']) {
    it(`rejects canonical expansion before ${cold ? 'cold' : 'live'} delivery with ${identity}.${tier}`, async () => {
      const h = await harness({ identity, tier, cold });
      const prefix = `cloudless://${identity}.${tier}/`;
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
          expect(h.frame.notifications.textContent).toContain('Invalid Internal Link.');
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
      const prefix = `cloudless://${identity}.${tier}/`;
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

// Bounded event-loop draining after an observed protocol response, not a delay used to manufacture races.
async function drain() { for (let i=0;i<20;i++) await new Promise<void>(r=>setTimeout(r, 0)); }
function button(root: ShadowRoot | HTMLElement, label: string) {
 const found=[...root.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent===label || b.getAttribute('aria-label')===label);
 expect(found, `actual rendered button ${label}`).toBeTruthy(); return found!;
}
function click(root: ShadowRoot | HTMLElement, label:string) { const b=button(root,label); expect(b.disabled).toBe(false); expect(b.getAttribute('aria-disabled')).not.toBe('true'); b.click(); }
async function linkedA(h: Awaited<ReturnType<typeof harness>>) {
 h.root.querySelector<HTMLAnchorElement>(`a[href="${prefix}tickets/${idA}"]`)!.click();
 await vi.waitFor(()=>expect(h.wire.some(m=>m.kind==='links_complete' && m.outcome==='complete')).toBe(true));
 await vi.waitFor(()=>expect(h.root.querySelector('.ticket-body a[href="cloudless:bad"]')).toBeTruthy());
 await drain();
 expect(h.opens).toBe(1); expect(h.reported.at(-1)?.label).toBe('Ticket A');
}
async function failedFollow(h: Awaited<ReturnType<typeof harness>>) {
 h.root.querySelector<HTMLAnchorElement>('a[href="cloudless:bad"]')!.click();
 await vi.waitFor(()=>expect(h.frame.notifications.textContent).toContain('Invalid Internal Link.'));
 await drain();
 expect(h.origin.isCurrent()).toBe(true); expect(h.opens).toBe(1);
 expect(h.root.querySelector('.ticket-detail-title')?.textContent).toBe('Ticket A');
}
async function remoteV2(h: Awaited<ReturnType<typeof harness>>) {
 h.backend.remoteChange(idA,{title:'Ticket A V2',body:'Remote V2 body'});
 const version=h.backend.snapshot().tickets.find(t=>t.ticketId===idA)!.version;
 await h.backend.publish();
 await vi.waitFor(()=>expect(h.incoming.some(m=>m.kind==='response' && m.ok && (m.value as {version?: string})?.version===version)).toBe(true));
 await drain(); return version;
}
function sameRow(h: Awaited<ReturnType<typeof harness>>) { h.root.querySelector<HTMLButtonElement>(`[data-ticket-id="${idA}"] .ticket-title`)!.click(); }
function edit(h: Awaited<ReturnType<typeof harness>>) {
 click(h.root,'Edit Ticket'); const area=h.root.querySelector<HTMLTextAreaElement>('textarea.ticket-body-input')!;
 area.value='Unsaved local draft'; area.dispatchEvent(new Event('input',{bubbles:true}));
}
for (const draft of [false,true]) it(`CR007 desired same-row recovery after cancelled V2 read; draft=${draft}`,async()=>{
 const h=await harness(); await linkedA(h); await failedFollow(h); if(draft) edit(h);
 await remoteV2(h); const reads=h.backend.reads().length;
 sameRow(h); await drain(); await h.backend.publish(); await drain();
 const actual={readsBefore:reads,readsAfter:h.backend.reads().length, tree:h.root.querySelector(`[data-ticket-id="${idA}"] .ticket-title`)?.textContent,
 title:h.root.querySelector('.ticket-detail-title')?.textContent, body:h.root.querySelector('.ticket-body')?.textContent,
 draft:h.root.querySelector<HTMLTextAreaElement>('textarea.ticket-body-input')?.value, resource:h.reported.at(-1), opens:h.opens};
 if(draft) expect(actual.draft).toBe('Unsaved local draft');
 expect(h.faults).toEqual([]);
 expect(h.reported.at(-1)?.label).toBe('Ticket A V2');
 if(!draft) expect(actual.body?.trim()).toBe('Remote V2 body');
 // Recovery and edit preservation: changing selection really resets read ownership.
 await h.select(idB); await h.select(idA); await drain();
 expect(h.reported.at(-1)?.label).toBe('Ticket A V2');
 if(draft) {expect(h.root.querySelector<HTMLTextAreaElement>('textarea.ticket-body-input')?.value).toBe('Unsaved local draft');click(h.root,'Cancel');}
 expect(h.root.querySelector('.ticket-body')?.textContent?.trim()).toBe('Remote V2 body');
 expect(h.backend.requests().filter(c=>c.operation==='backlog.ticket.update')).toHaveLength(0);
});
it('CR007 control: linked updates normally refresh and preserve unsaved draft without cancellation',async()=>{
 const h=await harness();await linkedA(h);edit(h);await remoteV2(h);
 expect(h.reported.at(-1)?.label).toBe('Ticket A V2');
 expect(h.root.querySelector<HTMLTextAreaElement>('textarea.ticket-body-input')?.value).toBe('Unsaved local draft');
 click(h.root,'Cancel'); expect(h.root.querySelector('.ticket-body')?.textContent?.trim()).toBe('Remote V2 body');
});
it('CR007 control: same-row reacquisition before V2 permits refresh; late V2 after B cannot replace B',async()=>{
 const h=await harness();await linkedA(h);await failedFollow(h);sameRow(h);await remoteV2(h);
 expect(h.reported.at(-1)?.label).toBe('Ticket A V2');
 h.holdReads('backlog.ticket.get');h.backend.remoteChange(idA,{title:'Obsolete A',body:'Obsolete A body'});await h.backend.publish();
 await vi.waitFor(()=>expect(h.heldReads).toHaveLength(1));h.holdReads(null);
 await h.select(idB);h.heldReads[0]!.release();await drain();
 expect(h.root.querySelector('.ticket-detail-title')?.textContent).toBe('Ticket B');expect(h.reported.at(-1)?.label).toBe('Ticket B');
 expect(h.faults).toEqual([]);
});

async function linkedSnapshot(h: Awaited<ReturnType<typeof harness>>) {
 h.root.querySelector<HTMLAnchorElement>(`a[href="cloudless://com.example.exhibits.team/snapshots/${snapshotA.snapshotId}"]`)!.click();
 await vi.waitFor(()=>expect(h.root.querySelector('iframe')?.getAttribute('src')).toMatch(/^cloudless-content:\/\/localhost\/[0-9a-f]{32}\/index.html$/));
 await vi.waitFor(()=>expect(h.reported.at(-1)?.target.segments).toEqual(['snapshots',snapshotA.snapshotId]));
 await vi.waitFor(()=>expect(h.wire.some(m=>m.kind==='links_complete' && m.outcome==='complete')).toBe(true));
 await drain();expect(h.opens).toBe(2);expect(button(h.root,'More actions').disabled).toBe(false);
}
async function shellRetryFailure(h: Awaited<ReturnType<typeof harness>>) {
 h.rejectCopy(true);click(h.frame.toolbar,'Copy link');
 await vi.waitFor(()=>expect(h.frame.notifications.textContent).toContain('Could not copy link.'));
 expect(button(h.frame.notifications,'Retry link')).toBeTruthy();
 const release=h.stallRefresh();click(h.frame.notifications,'Retry link');
 // Actual production 10,000ms availability deadline; no fabricated backend error or forced signal.
 await vi.waitFor(()=>expect(h.frame.notifications.textContent).toContain('Could not establish Package availability.'),{timeout:11000});
 release();
 await drain();expect(h.opens).toBe(2);expect(h.origin.isCurrent()).toBe(true);
}
async function checkAvailability(h: Awaited<ReturnType<typeof harness>>) {
 click(h.root,'More actions');click(h.root,'Check availability');
 await vi.waitFor(()=>expect(h.wire.filter(m=>m.kind==='request' && m.operation==='snapshot.status').length).toBeGreaterThan(0));
 const req=h.wire.filter(m=>m.kind==='request').filter(m=>m.operation==='snapshot.status').at(-1)!;
 await vi.waitFor(()=>expect(h.incoming.some(m=>m.kind==='response' && m.id===req.id && m.ok && (m.value as {snapshotId?: string})?.snapshotId===snapshotA.snapshotId)).toBe(true));
 await drain();
}
it('CR012 desired Check availability settlement after actual Shell Copy refusal and Retry link failure',async()=>{
 const h=await harness(undefined,true);await linkedSnapshot(h); const viewer=h.root.querySelector('iframe');
 await shellRetryFailure(h);
 expect(h.root.querySelector('iframe')).toBe(viewer);expect(button(h.root,'More actions').disabled).toBe(false);
 await checkAvailability(h);
 expect(h.faults).toEqual([]);
 expect(button(h.root,'More actions').disabled).toBe(false);
 expect(h.reported.at(-1)?.target.segments).toEqual(['snapshots',snapshotA.snapshotId]);
 // Sidebar reselection takes new local ownership and recovers without a remount.
 const row=h.root.querySelector<HTMLButtonElement>('.exhibits-revision[aria-current="true"]')!;expect(row).toBeTruthy();row.click();
 await vi.waitFor(()=>expect(button(h.root,'More actions').disabled).toBe(false));await checkAvailability(h);
 expect(button(h.root,'More actions').disabled).toBe(false);expect(h.reported.at(-1)?.label).toBe('Snapshot A');
 expect(h.exhibitBackend.calls.some(c=>['snapshot.restore','snapshot.publish','snapshot.continue','snapshot.remove'].includes(c.operation))).toBe(false);
}, 20_000);
it('CR012 control: Copy failure alone leaves local Check availability usable; explicit Download only after removed selection',async()=>{
 const h=await harness(undefined,true);await linkedSnapshot(h);
 h.rejectCopy(true);click(h.frame.toolbar,'Copy link');await vi.waitFor(()=>expect(h.frame.notifications.textContent).toContain('Could not copy link.'));
 await checkAvailability(h);expect(button(h.root,'More actions').disabled).toBe(false);expect(h.reported.at(-1)?.label).toBe('Snapshot A');
 h.exhibitBackend.removed(true);await h.exhibitBackend.emit('snapshots.changed',{});
 await vi.waitFor(()=>expect(h.root.textContent).toContain('Removed from this device. Download it to view it again.'));
 expect(h.root.querySelector('iframe')).toBeNull();expect(h.exhibitBackend.calls.some(c=>c.operation==='snapshot.restore')).toBe(false);
 click(h.root,'Download to this device');
 await vi.waitFor(()=>expect(h.root.querySelector('iframe')).toBeTruthy());
 expect(h.exhibitBackend.calls.filter(c=>c.operation==='snapshot.restore')).toHaveLength(1);
 expect(button(h.root,'More actions').disabled).toBe(false);
});
it('CR012 control: pending manifest from real Retry stays fenced after local sidebar selection',async()=>{
 const h=await harness(undefined,true);await linkedSnapshot(h);
 // Get an actual Retry control, then successfully retry with the new manifest response held.
 h.rejectCopy(true);click(h.frame.toolbar,'Copy link');await vi.waitFor(()=>expect(h.frame.notifications.textContent).toContain('Could not copy link.'));
 h.holdReads('snapshot.read');click(h.frame.notifications,'Retry link');
 await vi.waitFor(()=>expect(h.heldReads).toHaveLength(1));expect(h.root.textContent).toContain('Opening Snapshot…');
 // Local row selection is an allowed controller takeover while link-owned read is pending.
 h.root.querySelector<HTMLButtonElement>('.exhibits-revision')!.click();
 await vi.waitFor(()=>expect(h.root.querySelector('iframe')).toBeTruthy());
 const viewer=h.root.querySelector('iframe');h.holdReads(null);h.heldReads[0]!.release();await drain();
 expect(h.root.querySelector('iframe')).toBe(viewer);expect(button(h.root,'More actions').disabled).toBe(false);
 expect(h.exhibitBackend.calls.filter(c=>c.operation==='snapshot.open')).toHaveLength(2);
 expect(h.faults).toEqual([]);
 await h.close();await h.exhibitBackend.emit('snapshots.changed',{});await drain();
 expect(h.root.querySelector('.exhibits-page')).toBeNull();
});

it('CR012 control: failed Shell retry cancels pending open; old open cannot replace local reacquisition',async()=>{
 const h=await harness(undefined,true);h.holdReads('snapshot.open');
 h.root.querySelector<HTMLAnchorElement>(`a[href="cloudless://com.example.exhibits.team/snapshots/${snapshotA.snapshotId}"]`)!.click();
 await vi.waitFor(()=>expect(h.heldReads).toHaveLength(1));
 await vi.waitFor(()=>expect(h.reported.at(-1)?.label).toBe('Snapshot A'));
 expect(h.root.querySelector('iframe')).toBeNull();
 await shellRetryFailure(h);
 h.holdReads(null);h.root.querySelector<HTMLButtonElement>('.exhibits-revision')!.click();
 await vi.waitFor(()=>expect(h.root.querySelector('iframe')).toBeTruthy());
 const viewer=h.root.querySelector('iframe'), freshUrl=viewer?.getAttribute('src');
 expect(freshUrl).not.toBe((h.heldReads[0]!.value as {url:string}).url);
 h.heldReads[0]!.release();await drain();
 expect(h.root.querySelector('iframe')?.getAttribute('src')).toBe(freshUrl);
 expect(h.root.querySelector('iframe')).toBe(viewer);expect(button(h.root,'More actions').disabled).toBe(false);
 expect(h.reported.at(-1)?.label).toBe('Snapshot A');expect(h.faults).toEqual([]);
}, 20_000);
const custom = { identity: 'org.example.widgets', tier: 'team' as const, cold: false };
const ownB = { target: { segments: ['widgets', 'b'] }, label: 'B' };
async function follow(h: Awaited<ReturnType<typeof harness>>, leaf: string) {
  h.context.links!.follow(`cloudless://org.example.widgets.team/widgets/${leaf}`);
  await vi.waitFor(() => expect(h.seen.at(-1)?.segments).toEqual(['widgets', leaf]));
  await vi.waitFor(() => expect(h.wire.filter(m => m.kind === 'links_complete').at(-1)?.outcome).toBe(leaf === 'reject' ? 'failed' : 'complete'));
}
async function localB(h: Awaited<ReturnType<typeof harness>>) {
  const before = h.wire.filter(m => m.kind === 'links_current').length;
  h.root.querySelector<HTMLButtonElement>('[data-select-b]')!.click();
  await vi.waitFor(() => expect(h.wire.filter(m => m.kind === 'links_current').length).toBeGreaterThan(before));
  expect(h.wire.filter(m => m.kind === 'links_current').at(-1)?.resource).toEqual(ownB);
  expect(h.root.querySelector('p')!.textContent).toBe('B');
}
it('SF006 real mounted custom handler rejection then actual local B control', async () => {
  const h = await harness(custom);
  const draft = h.root.querySelector<HTMLTextAreaElement>('[data-draft]')!; draft.value = 'unsaved draft';
  await localB(h);
  h.frame.toolbar.querySelector<HTMLButtonElement>('[data-copy-link]')!.click();
  await vi.waitFor(() => expect(h.copied).toHaveLength(1));
  await follow(h, 'reject');
  await vi.waitFor(() => expect(h.frame.notifications.textContent).toContain('Resource navigation failed'));
  await localB(h);
  expect(h.origin.isCurrent()).toBe(true); expect(h.opens).toBe(1); expect(h.faults).toEqual([]);
  expect(draft.value).toBe('unsaved draft');
  const result = await h.context.links!.copyLink(ownB);
  const button = h.frame.toolbar.querySelector<HTMLButtonElement>('[data-copy-link]')!;
  expect(button.getAttribute('aria-disabled'), 'Fresh local B should restore header copying').toBeNull();
  expect(button.getAttribute('aria-label')).toBe('Copy link');
  expect(result).toEqual({ ok: true });
  button.click();
  await vi.waitFor(() => expect(h.copied).toHaveLength(3));
  await follow(h, 'good');
  await localB(h);
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  expect(await h.context.links!.copyLink(ownB)).toEqual({ ok: true });
  expect(draft.value).toBe('unsaved draft');
  await follow(h, 'reject');
  const old = h.context.links!;
  h.frame.notifications.querySelector<HTMLButtonElement>('[data-link-reload]')!.click();
  await vi.waitFor(() => expect(h.opens).toBe(2));
  await vi.waitFor(() => expect(h.context.links).not.toBe(old));
  await vi.waitFor(() => expect(h.wire.filter(m => m.kind === 'links_complete' && m.outcome === 'failed')).toHaveLength(3));
  // Reload retains the explicit failing destination; ordinary sidebar selection clears it.
  await h.shell.navigate({ kind: 'package-instance', instance: { ...key, packageIdentity: custom.identity } });
  await vi.waitFor(() => expect(h.opens).toBe(3));
  await vi.waitFor(() => expect(h.root.querySelector('[data-select-b]')).not.toBeNull());
  await localB(h);
  expect(await h.context.links!.copyLink(ownB)).toEqual({ ok: true });
  expect(await old.copyLink(ownB)).toEqual({ ok: false, error: 'Copy link is unavailable' });
});
it('SF006 controls: normal completion and malformed router failure recover local copying', async () => {
  const h = await harness(custom);
  await follow(h, 'good'); await localB(h);
  expect(await h.context.links!.copyLink(ownB)).toEqual({ ok: true });
  h.context.links!.follow('cloudless:bad');
  await vi.waitFor(() => expect(h.frame.notifications.textContent).toContain('Invalid Internal Link.'));
  // No Current Resource after the failed follow: Copy link falls back to the Package root.
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  expect(h.copied.at(-1)).toMatch(/\]\(cloudless:\/\/[^/)]+\/\)$/u);
  await localB(h);
  expect(await h.context.links!.copyLink(ownB)).toEqual({ ok: true });
  expect(await h.shell.copyCurrentLink()).toEqual({ ok: true });
  expect(h.opens).toBe(1); expect(h.faults).toEqual([]);
});

// B2: the global Copy link, through the real Shell toolbar and a mounted Backlog.
const copyButton = (h: Awaited<ReturnType<typeof harness>>) => h.frame.toolbar.querySelector<HTMLButtonElement>('[data-copy-link]')!;
const iconState = (element: Element) => element.querySelector<HTMLElement>('[data-cloudless-copy-icon]')?.dataset.cloudlessCopyIcon;
async function flush() { for (let i = 0; i < 50; i++) await Promise.resolve(); }
it('B2 global Copy link is an accent icon with a tooltip, and an explanatory no-op without a shared resource', async () => {
  const css = readFileSync(join(import.meta.dirname, '../styles.css'), 'utf8');
  expect(css).toMatch(/\.toolbar-copy \{[^}]*color: var\(--cloudless-color-accent\)/);
  expect(css).toMatch(/\.toolbar-button\[aria-disabled="true"\] \{[^}]*color: var\(--cloudless-color-text-muted\)/);
  const h = await harness();
  const enabled = copyButton(h);
  expect(enabled.getAttribute('aria-label')).toBe('Copy link');
  expect(enabled.title).toBe('Copy link');
  expect(enabled.classList.contains('toolbar-copy')).toBe(true);
  expect(enabled.hasAttribute('aria-disabled')).toBe(false);
  expect(enabled.textContent).toBe('');
  expect(iconState(enabled)).toBe('copy');

  h.context.links!.follow(`cloudless://${identity}.personal/tickets/${idA}`);
  await vi.waitFor(() => expect(copyButton(h).getAttribute('aria-disabled')).toBe('true'));
  const idle = copyButton(h);
  expect(idle.getAttribute('aria-label')).toBe('No link to copy');
  expect(idle.title).toBe('No link to copy');
  // Not `disabled`, so WKWebView still shows the tooltip.
  expect(idle.disabled).toBe(false);
  expect(idle.hasAttribute('disabled')).toBe(false);
  expect(iconState(idle)).toBe('copy');
  expect(h.frame.notifications.textContent).not.toContain('No resource selected');
  const copies = h.copied.length;
  const feedback = h.frame.notifications.textContent;
  idle.click(); await drain();
  expect(h.copied).toHaveLength(copies);
  expect(h.frame.notifications.textContent).toBe(feedback);
  expect(iconState(copyButton(h))).toBe('copy');
});
it('B2 success swaps the icon and restores it without a "Link copied." message; failure keeps its feedback', async () => {
  const h = await harness();
  h.rejectCopy(true); click(h.frame.toolbar, 'Copy link');
  await vi.waitFor(() => expect(h.frame.notifications.textContent).toContain('Could not copy link.'));
  expect(h.frame.notifications.querySelector('[role="alert"]')).not.toBeNull();
  expect(button(h.frame.notifications, 'Reload UI')).toBeTruthy();
  expect(iconState(copyButton(h))).toBe('copy');
  h.rejectCopy(false);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const copies = h.copied.length;
    click(h.frame.toolbar, 'Copy link'); await flush();
    expect(h.copied).toHaveLength(copies + 1);
    expect(iconState(copyButton(h))).toBe('copied');
    expect(h.frame.notifications.textContent).not.toContain('Link copied.');
    expect(h.frame.notifications.textContent).not.toContain('Could not copy link.');
    const live = h.frame.toolbar.querySelector<HTMLElement>('[data-link-announcement]')!;
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.classList.contains('visually-hidden')).toBe(true);
    expect(live.textContent).toBe('Link copied');
    vi.advanceTimersByTime(1999);
    expect(iconState(copyButton(h))).toBe('copied');
    // A repeated click restarts the confirmation instead of stacking restores.
    click(h.frame.toolbar, 'Copy link'); await flush();
    expect(h.copied).toHaveLength(copies + 2);
    vi.advanceTimersByTime(1999);
    expect(iconState(copyButton(h))).toBe('copied');
    vi.advanceTimersByTime(1);
    expect(iconState(copyButton(h))).toBe('copy');
    expect(live.textContent).toBe('');
  } finally { vi.useRealTimers(); }
});
it('B3 a Package-originated copy is confirmed by the Package, not by the Shell toolbar', async () => {
  const h = await harness();
  expect(await h.context.links!.copyLink({ target: { segments: ['tickets', idA] }, label: 'Ticket A' })).toEqual({ ok: true });
  expect(iconState(copyButton(h))).toBe('copy');
  expect(h.frame.toolbar.querySelector('[data-link-announcement]')?.textContent).toBe('');
  expect(h.frame.notifications.textContent).not.toContain('Link copied');
});

// B4: Shell-rendered copy actions use the SDK icon and confirm on the button that was used.
it('B4 Package homepage Copy is an icon-only "Copy homepage" control that confirms on success and keeps failure text', async () => {
  const h = await harness();
  h.shell.updatePackages({ ...h.snapshot, revision: h.snapshot.revision + 1,
    packages: h.snapshot.packages.map(entry => ({ ...entry, homepage: 'https://example.com/backlog' })) });
  await h.shell.navigate({ kind: 'package-page', ...key });
  const homepage = () => h.frame.shellScreen.querySelector<HTMLButtonElement>('[data-package-page-action="copy-homepage"]')!;
  await vi.waitFor(() => expect(homepage()).toBeTruthy());
  expect(homepage().textContent).toBe('');
  expect(homepage().getAttribute('aria-label')).toBe('Copy homepage');
  expect(homepage().title).toBe('Copy homepage');
  expect(iconState(homepage())).toBe('copy');
  h.rejectCopy(true); homepage().click();
  await vi.waitFor(() => expect(h.frame.shellScreen.textContent).toContain('Could not copy the homepage.'));
  expect(iconState(homepage())).toBe('copy');
  h.rejectCopy(false); homepage().click();
  await vi.waitFor(() => expect(h.copied.at(-1)).toBe('https://example.com/backlog'));
  await vi.waitFor(() => expect(iconState(homepage())).toBe('copied'));
  expect(h.frame.shellScreen.textContent).not.toContain('Could not copy the homepage.');
});
it('B4 Copy Workspace Invitation keeps its text after the copy icon and confirms only a completed copy', async () => {
  const results = [false, true];
  const h = await harness(undefined, false, { copyInvitation: async () => results.shift() });
  await h.shell.navigate({ kind: 'workspace-settings', workspaceId: fixture.workspace.id, tab: 'members' });
  const invitation = () => h.frame.shellScreen.querySelector<HTMLButtonElement>('#copy-invitation')!;
  await vi.waitFor(() => expect(invitation()).toBeTruthy());
  expect(invitation().textContent).toBe('Copy Workspace Invitation');
  expect(invitation().firstElementChild?.matches('[data-cloudless-copy-icon]')).toBe(true);
  expect(iconState(invitation())).toBe('copy');
  invitation().click(); await drain();
  expect(iconState(invitation())).toBe('copy');
  invitation().click(); await drain();
  expect(iconState(invitation())).toBe('copied');
  expect(invitation().textContent).toBe('Copy Workspace Invitation');
});
