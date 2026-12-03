// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEAMARNESS_THEME_TOKENS,
  formatInternalLinkMarkdown, type LinkTarget, type CurrentResource, type PackageTier,
  describePackageError,
  isPackageRequestError,
  packageErrorCode,
  type PackageClient,
  type PackageMountContext,
  type PackageUnmount,
  type PackageValue,
} from "@teamarness/package-ui-sdk";
import { renderMarkdownInto as renderTicket } from "../../../../packages/backlog-package/ui/src/markdown";
import { renderMarkdownInto as renderMessage } from "../../../../packages/conversations-package/ui/src/markdown";
import { renderMarkdownInto as renderComment } from "../../../../packages/documents-package/ui/src/markdown";
import { PackageLinksRouter } from "../package-links";
import type { LinkHostActions } from "./link-host";
import type { HostUiEvent, PackageHostTransport, PackageInstanceKey } from "../package-contracts";
import { PackagePortHost, type PackageUiFaultSource } from "../package-port-host";
import { PACKAGE_HOST_ELEMENT_ID, runPackageFrame, type FrameEnvironment } from "./runtime";
import { CONNECT_KIND, FRAME_BRIDGE_PROTOCOL, type ThemeSnapshot } from "./protocol";

const instance: PackageInstanceKey = {
  packageIdentity: "dev.teamarness.reference",
  workspaceId: "ff".repeat(16),
};

function themeSnapshot(): ThemeSnapshot {
  const values: Record<string, string> = {};
  for (const token of TEAMARNESS_THEME_TOKENS) values[token] = "#101010";
  return { colorScheme: "light", values } as ThemeSnapshot;
}

type HostCall = Readonly<{ method: string; mount: string; input: Record<string, unknown> }>;

function sharedTransport(): {
  transport: PackageHostTransport;
  calls: HostCall[];
  answer(request: string, value: PackageValue): void;
  reject(request: string, error: unknown): void;
  deliver(event: HostUiEvent): void;
} {
  const calls: HostCall[] = [];
  const pending = new Map<string, (value: PackageValue) => void>();
  const rejections = new Map<string, (error: unknown) => void>();
  const streams = new Map<string, (event: HostUiEvent) => void>();
  const record = (method: string, input: { mount: string }): void => {
    calls.push({ method, mount: input.mount, input: input as unknown as Record<string, unknown> });
  };
  return {
    calls,
    answer: (request, value) => { pending.get(request)?.(value); },
    reject: (request, error) => { rejections.get(request)?.(error); },
    deliver: (event) => { streams.get(`${event.mount}/${event.subscription}`)?.(event); },
    transport: {
      request: (input) => new Promise((resolve, rejectRequest) => {
        record("request", input);
        pending.set(input.request, resolve);
        rejections.set(input.request, rejectRequest);
      }),
      cancelRequest: async (input) => { record("cancelRequest", input); },
      openSubscription: async (input, deliver) => {
        record("openSubscription", input);
        streams.set(`${input.mount}/${input.subscription}`, deliver);
      },
      acknowledgeEvents: async (input) => { record("acknowledgeEvents", input); },
      closeSubscription: async (input) => { record("closeSubscription", input); },
      reportUiFault: async (input) => { record("reportUiFault", input); },
    },
  };
}

type Mount = {
  host: PackagePortHost;
  faults: PackageUiFaultSource[];
  client: Promise<PackageClient>;
  forge(message: unknown): void;
  close(): Promise<void>;
};

const mounts: Mount[] = [];

function mountFrame(
  mount: string,
  transport: PackageHostTransport,
  packageMount: (client: PackageClient) => void | Promise<void> = () => undefined,
  settings?: { onOpenSettings(): Promise<void>; context(value: PackageMountContext): PackageUnmount },
  links?: { actions: LinkHostActions; mount(context: PackageMountContext): Promise<PackageUnmount> | PackageUnmount },
  mountInstance = instance,
): Mount {
  const channel = new MessageChannel();
  const faults: PackageUiFaultSource[] = [];
  const parent = { name: `parent-${mount}` };
  let resolveClient: (client: PackageClient) => void = () => undefined;
  const client = new Promise<PackageClient>((resolve) => { resolveClient = resolve; });
  const connectListeners: Array<(event: unknown) => void> = [];

  const env: FrameEnvironment = {
    window: {
      parent,
      addEventListener: (type, listener) => {
        if (type === "message") connectListeners.push(listener as (event: unknown) => void);
      },
      removeEventListener: () => undefined,
    },
    document: {
      getElementById: (id) => (id === PACKAGE_HOST_ELEMENT_ID
        ? { attachShadow: () => ({}) as unknown as ShadowRoot }
        : null),
      adoptedStyleSheets: [],
    },
    runtimeUrl: `teamarness-package://localhost/${"A".repeat(32)}/__teamarness/frame-runtime.js`,
    importModule: async () => ({
      mount: async (context: PackageMountContext) => {
        resolveClient(context.client);
        await packageMount(context.client);
        if (links) return await links.mount(context);
        return settings?.context(context) ?? (() => undefined);
      },
    }),
    createStyleSheet: () => ({ replaceSync: () => undefined }) as unknown as CSSStyleSheet,
  };

  const host = new PackagePortHost({
    mount,
    instance: mountInstance,
    packageIdentity: mountInstance.packageIdentity,
    port: channel.port1,
    transport,
    onFault: (source) => faults.push(source),
    onOpenSettings: settings?.onOpenSettings,
    links: links?.actions,
  });
  host.start();
  runPackageFrame(env);
  for (const listener of connectListeners) {
    listener({ source: parent, data: { kind: CONNECT_KIND, protocol: FRAME_BRIDGE_PROTOCOL }, ports: [channel.port2] });
  }

  const record: Mount = {
    host,
    faults,
    client,
    forge: (message) => { channel.port2.postMessage(message); },
    close: async () => {
      await host.dispose();
      channel.port2.close();
    },
  };
  mounts.push(record);
  return record;
}

const settle = async (): Promise<void> => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function sendMount(mount: Mount, openSettings = false, initialTarget: LinkTarget | null = null, tier: PackageTier = "team", packageIdentity = instance.packageIdentity): Promise<void> {
  await mount.host.ready;
  mount.host.sendMount({
    entrypoint: "ui/index.js",
    package: {
      identity: packageIdentity,
      version: "1.0.0",
      displayName: "Reference Package",
      source: "bundled",
      tier,
      trust: "application_bundled",
      lifecycle: "active",
      processGeneration: "1",
    },
    workspace: { id: instance.workspaceId, name: "Workspace" },
    view: "main",
    uiHostVersion: 4,
    openSettings,
    initialTarget,
    theme: themeSnapshot(),
  });
  await mount.host.mounted;
}

afterEach(async () => {
  while (mounts.length > 0) await mounts.pop()?.close();
});

describe("Package UI frame and Shell host over a real channel", () => {
  it("round-trips a request, a cancelled request and an ordered acknowledged stream end to end", async () => {
    const host = sharedTransport();
    const mount = mountFrame("mount-a", host.transport);
    await sendMount(mount);
    const client = await mount.client;

    const answered = client.request("reference.read", { a: 1 });
    await settle();
    host.answer("r1", { counter: 9 });
    await expect(answered).resolves.toEqual({ counter: 9 });

    const controller = new AbortController();
    const cancelling = client.request("reference.read", {}, { signal: controller.signal });
    await settle();
    controller.abort();
    await expect(cancelling).rejects.toMatchObject({ name: "AbortError" });
    await settle();
    expect(host.calls.filter(({ method }) => method === "cancelRequest")).toEqual([
      { method: "cancelRequest", mount: "mount-a", input: { mount: "mount-a", request: "r2" } },
    ]);

    const seen: PackageValue[] = [];
    const subscription = await client.subscribe("reference.changes", {}, (event) => { seen.push(event); });
    await settle();
    host.deliver({ mount: "mount-a", subscription: "s1", sequence: "0", payload: { step: 1 } });
    host.deliver({ mount: "mount-a", subscription: "s1", sequence: "1", payload: { step: 2 } });
    await settle();

    expect(seen).toEqual([{ step: 1 }, { step: 2 }]);
    expect(host.calls.filter(({ method }) => method === "acknowledgeEvents").map(({ input }) => input.throughSequence))
      .toEqual(["0", "1"]);
    await subscription.close();
    await settle();
    expect(host.calls.at(-1)?.method).toBe("closeSubscription");
    expect(mount.faults).toEqual([]);
  });

  it("a Package error from the transport reaches the Package module as a typed error", async () => {
    const host = sharedTransport();
    const mount = mountFrame("mount-a", host.transport);
    await sendMount(mount);
    const client = await mount.client;

    const answered = client.request("reference.read", {});
    await settle();
    host.reject("r1", {
      version: 2,
      namespace: "teamarness.package-host",
      code: "backend_error",
      stage: "ui",
      affectedPackage: instance.packageIdentity,
      affectedInstance: instance,
      retryable: false,
      recovery: "none",
      diagnosticId: "diag-1",
      packageError: { code: "fixture.rejected", retryable: false, details: { field: "value" } },
    });

    const error = await answered.then(() => undefined, (reason: unknown) => reason);
    expect(isPackageRequestError(error)).toBe(true);
    expect(packageErrorCode(error)).toBe("fixture.rejected");
    expect(describePackageError(error)).toBe("fixture.rejected");
    expect(mount.faults).toEqual([]);
  });

  it("a Package module cannot reach another mount through forged messages", async () => {
    const host = sharedTransport();
    const first = mountFrame("mount-a", host.transport);
    const second = mountFrame("mount-b", host.transport);
    await sendMount(first);
    await sendMount(second);
    const client = await first.client;

    const answered = client.request("reference.read", {});
    await settle();
    first.forge({ kind: "request", id: 500, operation: "reference.read", payload: {}, mount: "mount-b" });
    first.forge({ kind: "subscribe", id: 501, operation: "reference.changes", payload: {}, mount: "mount-b" });
    await settle();
    host.answer("r1", null);
    await expect(answered).resolves.toBeNull();
    await settle();

    expect(new Set(host.calls.map(({ mount }) => mount))).toEqual(new Set(["mount-a"]));
    expect(host.calls.filter(({ mount }) => mount === "mount-b")).toEqual([]);
    expect(first.faults).toEqual(["protocol"]);
    expect(second.faults).toEqual([]);
  });
});

it("delivers the public settings intent and completes its own runtime/request/stream cleanup without a response promise", async () => {
  const transport = sharedTransport();
  let context: PackageMountContext | undefined;
  const abort = new AbortController();
  let navigated = 0;
  let finish: (() => void) | undefined;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const mount = mountFrame("settings-origin", transport.transport, undefined, {
    context: (value) => {
      context = value;
      return async () => { abort.abort(); await subscription.close(); };
    },
    onOpenSettings: async () => {
      navigated += 1;
      expect(await mount.host.requestUnmount()).toBe(true);
      await mount.host.dispose();
      finish?.();
    },
  });
  await sendMount(mount, true);
  const client = await mount.client;
  const subscription = await client.subscribe("reference.changes", {}, () => undefined);
  const pending = client.request("reference.read", {}, { signal: abort.signal }).catch((error: unknown) => error);
  await settle();
  expect(context?.navigation?.openSettings()).toBeUndefined();
  context?.navigation?.openSettings();
  await done;
  expect(navigated).toBe(1);
  expect((await pending as Error).name).toBe("AbortError");
  expect(transport.calls).toEqual([
    { method: "openSubscription", mount: "settings-origin", input: { mount: "settings-origin", subscription: "s1", operation: "reference.changes", payload: {} } },
    { method: "request", mount: "settings-origin", input: { mount: "settings-origin", request: "r1", operation: "reference.read", payload: {} } },
    { method: "cancelRequest", mount: "settings-origin", input: { mount: "settings-origin", request: "r1" } },
    { method: "closeSubscription", mount: "settings-origin", input: { mount: "settings-origin", subscription: "s1" } },
  ]);
  expect(mount.faults).toEqual([]);
});

describe("third-party resource links through the production bridge", () => {
  it.each(["team", "personal"] as const)("delivers cold and same-mount custom targets and copies Markdown with %s admission", async (tier) => {
    const transport = sharedTransport();
    const seen: LinkTarget[] = [];
    const current: Array<CurrentResource | null> = [];
    const clipboard: string[] = [];
    const followed: string[] = [];
    let context!: PackageMountContext;
    let mounts = 0;
    let unmounts = 0;
    const frame = mountFrame("custom", transport.transport, undefined, undefined, {
      actions: {
        current: (resource) => { current.push(resource); },
        follow: async (href) => { followed.push(href); },
        copy: async (resource) => {
          clipboard.push(formatInternalLinkMarkdown({ packageIdentity: instance.packageIdentity, tier, ...resource.target }, resource.label));
          return { ok: true };
        },
        outcome: () => undefined,
      },
      mount: (value) => {
        context = value; mounts += 1;
        expect(context.links?.initialTarget).toEqual({ segments: ["widgets", "café"] });
        context.links!.onNavigate((target) => {
          seen.push(target);
          context.links!.setCurrentResource({ target, label: "Widget [α]" });
        });
        expect(seen).toEqual([]);
        return () => { unmounts += 1; };
      },
    });
    await sendMount(frame, false, { segments: ["widgets", "café"] }, tier);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({ segments: ["widgets", "café"] });
    frame.host.navigate({ segments: ["unbundled", "second"] });
    await vi.waitFor(() => expect(current.at(-1)?.target).toEqual({ segments: ["unbundled", "second"] }));
    expect(seen).toHaveLength(2); expect(mounts).toBe(1); expect(unmounts).toBe(0);
    expect(await context.links!.copyLink({ target: { segments: ["unbundled", "second"] }, label: "Widget [α]" })).toEqual({ ok: true });
    expect(clipboard).toEqual([`[Widget \\[α\\]](teamarness://dev.teamarness.reference.${tier}/unbundled/second)`]);
    expect(context.links!.follow("teamarness://org.example.other.personal/custom/one")).toBeUndefined();
    await vi.waitFor(() => expect(followed).toEqual(["teamarness://org.example.other.personal/custom/one"]));
    expect(transport.calls).toEqual([]);
    expect(frame.faults).toEqual([]);
    expect(await frame.host.requestUnmount()).toBe(true);
    expect(unmounts).toBe(1);
    expect((await context.links!.copyLink({ target: { segments: ["old"] }, label: "Old" })).ok).toBe(false);
  });

  it("does not await a cross-Package follow that closes its own frame", async () => {
    const transport = sharedTransport();
    let context!: PackageMountContext;
    let closed = false;
    const frame = mountFrame("follow-away", transport.transport, undefined, undefined, {
      actions: {
        current: () => undefined, outcome: () => undefined, copy: async () => ({ ok: false, error: "Clipboard refused" }),
        follow: async () => { expect(await frame.host.requestUnmount()).toBe(true); await frame.close(); closed = true; },
      },
      mount: (value) => { context = value; return () => undefined; },
    });
    await sendMount(frame);
    expect(await context.links!.copyLink({ target: { segments: ["custom"] }, label: "Custom" })).toEqual({ ok: false, error: "Clipboard refused" });
    context.links!.follow("teamarness://org.example.other.team/custom");
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(frame.faults).toEqual([]);
  });
});

it("supersedes a cold target during asynchronous initialization without opening restored state", async () => {
  const transport = sharedTransport();
  const seen: LinkTarget[] = [];
  let context!: PackageMountContext;
  let finishMount!: () => void;
  let entered!: () => void;
  const enteredMount = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { finishMount = resolve; });
  const frame = mountFrame("initial-race", transport.transport, undefined, undefined, {
    actions: { current: () => undefined, follow: async () => undefined, copy: async () => ({ ok: true }), outcome: () => undefined },
    mount: async (value) => {
      context = value;
      context.links!.onNavigate((target) => { seen.push(target); });
      if (context.links!.initialTarget === null) seen.push({ segments: ["remembered"] });
      entered(); await gate;
      return () => undefined;
    },
  });
  const mounting = sendMount(frame, false, { segments: ["cold", "A"] });
  await enteredMount;
  frame.host.navigate({ segments: ["cold", "B"] });
  // The real channel must receive the newer target while mount remains unresolved.
  await settle();
  expect(seen).toEqual([]);
  finishMount(); await mounting;
  await vi.waitFor(() => expect(seen).toEqual([{ segments: ["cold", "B"] }]));
  expect(context.links!.initialTarget).toEqual({ segments: ["cold", "A"] });
  expect(frame.faults).toEqual([]);
});


// Production runtime, strict protocol, port host and router; DOM is simulated, not native webview proof.
it.each([["Ticket body", renderTicket], ["Channel Message", renderMessage], ["Document Comment", renderComment]] as const)(
  "%s follows to an unrelated custom Package over two production channels without preflight or destination data", async (_name, render) => {
    const transport = sharedTransport();
    const destination = { ...instance, packageIdentity: "org.example.widgets" };
    const seen: LinkTarget[] = []; const reports: Array<CurrentResource | null> = []; const failures: string[] = [];
    let sourceContext!: PackageMountContext; let destinationContext!: PackageMountContext;
    let refreshes = 0; let destinationMounts = 0;
    const targetFrame = mountFrame("target", transport.transport, undefined, undefined, {
      actions: { current: r => { reports.push(r); }, follow: async () => undefined, copy: async () => ({ ok: true }), outcome: () => undefined },
      mount: context => { destinationContext = context; destinationMounts++;
        context.links!.onNavigate(target => { seen.push(target); context.links!.setCurrentResource({ target, label: "Custom widget" }); });
        return () => undefined;
      },
    }, destination);
    await sendMount(targetFrame, false, null, "team", destination.packageIdentity);
    const router = new PackageLinksRouter({
      workspace: () => instance.workspaceId, blocked: () => false, clear: () => undefined, fail: message => { failures.push(message); },
      refresh: async () => { refreshes++; return {
        state: "running", revision: 1, registrations: [], diagnostics: [],
        packages: [{ identity: destination.packageIdentity, version: "1", displayName: "Widgets", source: "bundled", trust: "application_bundled", uiContractDigest: "fixture" }],
        instances: [{ key: destination, lifecycle: "active", processGeneration: 1, mountState: "mounted" }],
      }; },
      open: async route => { expect(route.instance).toEqual(destination); targetFrame.host.navigate(route.target); },
    });
    const sourceFrame = mountFrame("source", transport.transport, undefined, undefined, {
      actions: { current: () => undefined, copy: async () => ({ ok: true }), outcome: () => undefined,
        follow: async href => { await router.follow(href); } },
      mount: context => { sourceContext = context; return () => undefined; },
    });
    await sendMount(sourceFrame);
    const root = document.createElement("div");
    const cleanup = render(root, "[Widget](teamarness://org.example.widgets.team/custom/caf%C3%A9)", href => sourceContext.links!.follow(href));
    expect(refreshes).toBe(0); expect(transport.calls).toEqual([]); expect(seen).toEqual([]);
    const anchor = root.querySelector("a")!; expect(anchor.hasAttribute("target")).toBe(false);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true }); anchor.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(reports.at(-1)).toEqual({ target: { segments: ["custom", "café"] }, label: "Custom widget" }));
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(destinationMounts).toBe(1); expect(refreshes).toBe(2); expect(failures).toEqual([]);
    expect(sourceFrame.faults).toEqual([]); expect(targetFrame.faults).toEqual([]); expect(transport.calls).toEqual([]);
    expect(sourceContext.links!.initialTarget).toBeNull(); expect(destinationContext.package.identity).toBe(destination.packageIdentity);
    cleanup();
  },
);

// Copied labels are plain text, unlike user-authored Markdown entity syntax.
for (const [name, render] of Object.entries({ ticket: renderTicket, message: renderMessage, comment: renderComment })) {
  it(`${name} preserves literal copied labels and exact hrefs through its real renderer`, () => {
    const link = { packageIdentity: "dev.teamarness.backlog", tier: "team" as const, segments: ["tickets", "a".repeat(64)] };
    const href = `teamarness://dev.teamarness.backlog.team/tickets/${"a".repeat(64)}`;
    for (const label of ["&copy;", "&nbsp;", "A &amp; B", "A & B", "Café 中文", "&#169;", "A [B]\\*C*_`D`\nnext (x)! <y>"]) {
      const root = document.createElement("div");
      const follow = vi.fn();
      const release = render(root, formatInternalLinkMarkdown(link, label), follow);
      expect(root.querySelector("a")?.textContent).toBe(label.replace("\n", " "));
      expect(root.querySelector("a")?.getAttribute("href")).toBe(href);
      expect(follow).not.toHaveBeenCalled();
      release();
    }
    const root = document.createElement("div");
    const release = render(root, `[&copy;](${href})`, () => undefined);
    expect(root.querySelector("a")?.textContent).toBe("©");
    release();
  });
}
