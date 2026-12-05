import { afterEach, describe, expect, it, vi } from "vitest";

import { PACKAGE_REQUEST_ERROR_KIND, describePackageError, isPackageRequestError, packageErrorCode } from "./index";
import type { PackageClient, PackageRequestError, PackageValue } from "./index";
import {
  createContractValidator,
  createFakePackageClient,
  createPackageRequestError,
  createTestMountContext,
  deliberatelyMalformedReply,
  withContractValidation,
} from "./testing";

/** A small contract in the shape of a Package's `ui-contract.json`. */
const contract = {
  schemaVersion: 1,
  $defs: { id: { type: "string", pattern: "^[0-9a-f]{4}$" } },
  requests: {
    "demo.read": {
      request: { type: "object" },
      response: {
        type: "object",
        required: ["echoed"],
        properties: { echoed: { type: "object" }, id: { $ref: "#/$defs/id" } },
        additionalProperties: false,
      },
    },
    "demo.save": {
      request: { type: "object" },
      response: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  subscriptions: {
    "demo.changes": {
      request: { type: "object" },
      event: {
        type: "object",
        required: ["step"],
        properties: { step: { type: "integer", minimum: 1 } },
        additionalProperties: false,
      },
    },
  },
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Collects what the fake client escalates outside the UI's own error handling. */
function captureEscalations(): Array<() => void> {
  const escalations: Array<() => void> = [];
  vi.stubGlobal("queueMicrotask", (callback: () => void) => {
    escalations.push(callback);
  });
  return escalations;
}

describe("createPackageRequestError", () => {
  it("createPackageRequestError builds a branded error recognised by isPackageRequestError", () => {
    const plain = createPackageRequestError();
    expect(plain.kind).toBe(PACKAGE_REQUEST_ERROR_KIND);
    expect(isPackageRequestError(plain)).toBe(true);
    expect(Object.isFrozen(plain)).toBe(true);
    expect(plain.packageError).toBeNull();

    const owned = createPackageRequestError({
      code: "backend_error",
      stage: "backend",
      packageError: { code: "demo.rejected", retryable: true, details: { reason: "no" } },
    });
    expect(isPackageRequestError(owned)).toBe(true);
    expect(packageErrorCode(owned)).toBe("demo.rejected");
    expect(owned.packageError?.retryable).toBe(true);
    expect(owned.packageError?.details.reason).toBe("no");

    const unbound = createPackageRequestError({
      code: "principal_not_bound", stage: "capability", recovery: "correct_package_source",
    });
    expect(isPackageRequestError(unbound)).toBe(true);
    expect(packageErrorCode(unbound)).toBeNull();
    expect(describePackageError(unbound)).toBe("principal_not_bound (capability)");
  });
});

describe("createFakePackageClient", () => {
  it("fake client records calls, answers handlers, and rejects unknown operations as ui_contract_violation", async () => {
    const fake = createFakePackageClient({
      contract,
      requests: {
        "demo.read": (payload) => ({ echoed: payload }),
      },
    });

    await expect(fake.client.request("demo.read", { a: 1 })).resolves.toEqual({
      echoed: { a: 1 },
    });
    expect(fake.calls).toEqual([{ operation: "demo.read", payload: { a: 1 } }]);

    const failure = await fake.client
      .request("demo.absent", {})
      .then(() => null, (error: unknown) => error);
    expect(isPackageRequestError(failure)).toBe(true);
    expect((failure as PackageRequestError).code).toBe("ui_contract_violation");
    expect((failure as PackageRequestError).stage).toBe("ui");
    expect(fake.calls).toHaveLength(2);
  });

  it("fake subscriptions deliver emitted events and terminate with an error or null", async () => {
    const fake = createFakePackageClient({ contract, subscriptions: { "demo.changes": () => undefined } });
    const events: PackageValue[] = [];
    const endings: Array<PackageRequestError | null> = [];

    const subscription = await fake.client.subscribe(
      "demo.changes",
      {},
      (event) => {
        events.push(event);
      },
      { onTerminated: (error) => endings.push(error) },
    );
    await fake.emit("demo.changes", { step: 1 });
    await fake.emit("demo.changes", { step: 2 });
    expect(events).toEqual([{ step: 1 }, { step: 2 }]);

    fake.terminate("demo.changes", createPackageRequestError({ code: "overloaded" }));
    expect(endings).toHaveLength(1);
    expect(endings[0]?.code).toBe("overloaded");

    // A terminated subscription receives nothing further, and closing it is harmless.
    await fake.emit("demo.changes", { step: 3 });
    expect(events).toHaveLength(2);
    await subscription.close();

    const second = createFakePackageClient({ contract, subscriptions: { "demo.changes": () => undefined } });
    const normal: Array<PackageRequestError | null> = [];
    await second.client.subscribe("demo.changes", {}, () => undefined, {
      onTerminated: (error) => normal.push(error),
    });
    second.terminate("demo.changes", null);
    expect(normal).toEqual([null]);
  });

  it("rejects a subscription the handlers do not describe", async () => {
    const fake = createFakePackageClient({ contract });
    const failure = await fake.client
      .subscribe("demo.absent", {}, () => undefined)
      .then(() => null, (error: unknown) => error);
    expect(packageErrorCode(failure)).toBeNull();
    expect((failure as PackageRequestError).code).toBe("ui_contract_violation");
  });
});

describe("createFakePackageClient contract validation", () => {
  it("refuses a reply the contract's response schema rejects and names the operation", async () => {
    const escalations = captureEscalations();
    const fake = createFakePackageClient({
      contract,
      requests: { "demo.save": () => ({ ok: true }) },
    });

    // The UI sees what the Host sends when a Backend answers outside the contract.
    const failure = await fake.client.request("demo.save", {}).then(() => null, (error: unknown) => error);
    expect(isPackageRequestError(failure)).toBe(true);
    expect((failure as PackageRequestError).code).toBe("ui_contract_violation");

    // The test itself fails even when the UI under test swallows that rejection.
    expect(escalations).toHaveLength(1);
    expect(() => escalations[0]?.()).toThrow(/demo\.save.*response.*ok/s);
  });

  it("checks referenced definitions and nested constraints", async () => {
    const escalations = captureEscalations();
    const fake = createFakePackageClient({
      contract,
      requests: { "demo.read": () => ({ echoed: {}, id: "NOT-HEX" }) },
    });
    await fake.client.request("demo.read", {}).catch(() => undefined);
    expect(escalations).toHaveLength(1);
    expect(() => escalations[0]?.()).toThrow(/demo\.read/);
  });

  it("refuses a scripted operation the contract does not describe", async () => {
    const escalations = captureEscalations();
    const fake = createFakePackageClient({
      contract,
      requests: { "demo.invented": () => ({}) },
    });
    await fake.client.request("demo.invented", {}).catch(() => undefined);
    expect(escalations).toHaveLength(1);
    expect(() => escalations[0]?.()).toThrow(/demo\.invented.*not.*contract/s);
  });

  it("returns valid replies unchanged and without escalation", async () => {
    const escalations = captureEscalations();
    const reply = { echoed: { a: 1 }, id: "00af" };
    const fake = createFakePackageClient({ contract, requests: { "demo.read": () => reply } });
    await expect(fake.client.request("demo.read", {})).resolves.toBe(reply);
    expect(escalations).toEqual([]);
  });

  it("returns a deliberately malformed reply only through the named fault-test opt-out", async () => {
    const escalations = captureEscalations();
    const fake = createFakePackageClient({
      contract,
      requests: { "demo.save": deliberatelyMalformedReply(() => ({ ok: true })) },
    });
    await expect(fake.client.request("demo.save", {})).resolves.toEqual({ ok: true });
    expect(escalations).toEqual([]);
  });

  it("validates emitted subscription events against the contract", async () => {
    const fake = createFakePackageClient({ contract, subscriptions: { "demo.changes": () => undefined } });
    const events: PackageValue[] = [];
    await fake.client.subscribe("demo.changes", {}, (event) => { events.push(event); });

    await expect(fake.emit("demo.changes", { step: 0 })).rejects.toThrow(/demo\.changes.*event/s);
    await expect(fake.emit("demo.changes", { step: 1, extra: true })).rejects.toThrow(/demo\.changes/);
    expect(events).toEqual([]);

    await fake.emit("demo.changes", { step: 1 });
    await fake.emitDeliberatelyMalformed("demo.changes", { step: "not-a-step" });
    expect(events).toEqual([{ step: 1 }, { step: "not-a-step" }]);
  });

  it("requires the Package contract", () => {
    expect(() => createFakePackageClient({} as never)).toThrow(/ui-contract\.json/);
  });
});

describe("withContractValidation", () => {
  /** A hand-built client that answers with whatever the test gives it. */
  function handBuilt(reply: PackageValue, events: PackageValue[] = []): PackageClient {
    return {
      request: async <T extends PackageValue>() => reply as T,
      subscribe: async (_operation, _payload, listener) => {
        for (const event of events) await listener(event as never);
        return { close: async () => undefined };
      },
    };
  }

  it("refuses an invalid reply from a hand-built client and names the operation", async () => {
    const escalations = captureEscalations();
    const client = withContractValidation(handBuilt({ ok: true }), contract);
    const failure = await client.request("demo.save", {}).then(() => null, (error: unknown) => error);
    expect((failure as PackageRequestError).code).toBe("ui_contract_violation");
    expect(escalations).toHaveLength(1);
    expect(() => escalations[0]?.()).toThrow(/demo\.save.*response.*ok/s);
  });

  it("returns valid replies unchanged and passes rejections through", async () => {
    const escalations = captureEscalations();
    expect(await withContractValidation(handBuilt({ echoed: {}, id: "00af" }), contract).request("demo.read", {}))
      .toEqual({ echoed: {}, id: "00af" });
    const rejection = createPackageRequestError({ code: "storage_unavailable", stage: "backend" });
    const rejecting: PackageClient = { ...handBuilt({}), request: async () => { throw rejection; } };
    await expect(withContractValidation(rejecting, contract).request("demo.read", {})).rejects.toBe(rejection);
    expect(escalations).toHaveLength(0);
  });

  it("delivers valid events and withholds invalid ones with an escalation", async () => {
    const escalations = captureEscalations();
    const seen: PackageValue[] = [];
    const client = withContractValidation(handBuilt({}, [{ step: 1 }, { step: 0 }]), contract);
    await client.subscribe("demo.changes", {}, (event) => { seen.push(event); });
    expect(seen).toEqual([{ step: 1 }]);
    expect(escalations).toHaveLength(1);
    expect(() => escalations[0]?.()).toThrow(/demo\.changes.*event/s);
  });

  it("requires the Package contract", () => {
    expect(() => withContractValidation(handBuilt({}), undefined as never)).toThrow(TypeError);
  });
});

describe("createContractValidator", () => {
  it("checks replies and events synchronously and names the operation", () => {
    const validator = createContractValidator(contract);
    expect(() => validator.reply("demo.read", { echoed: {} })).not.toThrow();
    expect(() => validator.reply("demo.read", { echoed: {}, id: "nothex" })).toThrow(/demo\.read.*response/s);
    expect(() => validator.reply("demo.unknown", {})).toThrow(/demo\.unknown/);
    expect(() => validator.event("demo.changes", { step: 2 })).not.toThrow();
    expect(() => validator.event("demo.changes", { step: 0 })).toThrow(/demo\.changes.*event/s);
    expect(() => createContractValidator(undefined as never)).toThrow(TypeError);
  });
});

describe("createTestMountContext", () => {
  it("builds the mount context a Package UI is given", () => {
    const fake = createFakePackageClient({ contract });
    const root = {} as ShadowRoot;
    const context = createTestMountContext({ root, client: fake.client, displayName: "Demo" });
    expect(context.root).toBe(root);
    expect(context.client).toBe(fake.client);
    expect(context.package.displayName).toBe("Demo");
    expect(context.package.processGeneration).toBe("1");
    expect(context.package.tier).toBe("team");
    expect(context.uiHostVersion).toBe(4);
    expect(context.view).toBe("main");
    expect(context.themeTokens).toContain("--teamarness-color-accent");
  });

  it("passes a requested view through", () => {
    const fake = createFakePackageClient({ contract });
    const context = createTestMountContext({ root: {}, client: fake.client, view: "settings" });
    expect(context.view).toBe("settings");
    expect(Object.isFrozen(context)).toBe(true);
  });
});

it("omits unavailable navigation and passes only the optional own-settings callback", () => {
  const client = createFakePackageClient({ contract }).client;
  const unavailable = createTestMountContext({ root: {}, client });
  expect(Object.keys(unavailable).sort()).toEqual(["client", "package", "root", "themeTokens", "uiHostVersion", "view", "workspace"]);
  let opened = 0;
  const available = createTestMountContext({ root: {}, client, navigation: { openSettings: () => { opened += 1; } } });
  expect(Object.keys(available).sort()).toEqual(["client", "navigation", "package", "root", "themeTokens", "uiHostVersion", "view", "workspace"]);
  expect(Object.keys(available.navigation ?? {})).toEqual(["openSettings"]);
  expect(available.navigation?.openSettings()).toBeUndefined();
  expect(opened).toBe(1);
});

it("passes the optional linking author contract and actual tier without inventing runtime support", () => {
  const client = createFakePackageClient({ contract }).client;
  const unavailable = createTestMountContext({ root: {}, client });
  expect(unavailable.links).toBeUndefined();
  const resource = { target: { segments: ["cards", "full-id"] }, label: "Card" };
  const links: NonNullable<import("./index").PackageMountContext["links"]> = {
    initialTarget: resource.target,
    onNavigate: () => () => undefined,
    setCurrentResource: () => undefined,
    follow: () => undefined,
    copyLink: async () => ({ ok: true }),
  };
  const context = createTestMountContext({ root: {}, client, tier: "personal", links });
  expect(context.package.tier).toBe("personal");
  expect(context.links).toBe(links);
  expect(context.links?.initialTarget).toEqual({ segments: ["cards", "full-id"] });
});
