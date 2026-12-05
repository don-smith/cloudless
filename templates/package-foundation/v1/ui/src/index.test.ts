// @vitest-environment happy-dom
import {
  createFakePackageClient,
  createPackageRequestError,
  createTestMountContext,
} from "@teamarness/package-ui-sdk/testing";
import uiContract from "../../ui-contract.json";
import type { PackageValue } from "@teamarness/package-ui-sdk";
import { describe, expect, it } from "vitest";

import type { PackageContract, UiState } from "./contract.generated";
import { mount } from "./index";

const READ = "__REQUEST_NAMESPACE__.read";
const UI_STATE_GET = "__REQUEST_NAMESPACE__.ui_state.get";
const UI_STATE_PUT = "__REQUEST_NAMESPACE__.ui_state.put";

type Requests = PackageContract["requests"];
type ReadHandler = (payload: PackageValue, signal?: AbortSignal) =>
  Requests[typeof READ]["response"] | Promise<Requests[typeof READ]["response"]>;

function fakeClient(overrides: {
  read?: ReadHandler;
  remembered?: UiState | null;
  saved?: UiState[];
} = {}) {
  return createFakePackageClient({
    contract: uiContract,
    requests: {
      [READ]: overrides.read ?? (() => ({
        message: "Hello from __REQUEST_NAMESPACE__",
        displayName: __PACKAGE_DISPLAY_NAME_JSON__,
        readCount: 4,
      })),
      [UI_STATE_GET]: () => ({ state: overrides.remembered ?? null }),
      [UI_STATE_PUT]: (payload: PackageValue) => {
        overrides.saved?.push((payload as Requests[typeof UI_STATE_PUT]["request"]).state);
        return {};
      },
    },
  });
}

function setup(client: ReturnType<typeof fakeClient>) {
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const sheetsBefore = root.adoptedStyleSheets.length;
  const unmount = mount(createTestMountContext({ root, client: client.client, displayName: __PACKAGE_DISPLAY_NAME_JSON__ }));
  const panel = () => root.querySelector<HTMLElement>('.teamarness-panel-side[data-panel-id="items"]')!;
  return { root, unmount, panel, sheetsBefore };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("generated Package UI", () => {
  it("mounts synchronously with an Items panel beside the main view and shows the read count", async () => {
    const client = fakeClient();
    const { root, unmount, panel, sheetsBefore } = setup(client);

    const article = root.querySelector("article")!;
    expect(article.querySelector("h1")?.textContent).toBe(__PACKAGE_DISPLAY_NAME_JSON__);
    expect(article.textContent).toContain("Loading…");
    expect(article.classList.contains("teamarness-panels__main")).toBe(true);
    expect(panel().querySelector("h2")?.textContent).toBe("Items");
    expect(root.querySelector('[role="separator"]')?.getAttribute("aria-label")).toBe("Resize Items");
    // The SDK kit and this Package's own sheet.
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore + 2);
    await settle();

    expect(client.calls.map(({ operation }) => operation).sort()).toEqual([READ, UI_STATE_GET].sort());
    expect(article.textContent).toContain("Hello from __REQUEST_NAMESPACE__");
    expect(article.querySelector(".reads")?.textContent).toBe("Read 4 times");

    await unmount();
  });

  it("restores the remembered panel layout", async () => {
    const client = fakeClient({ remembered: { layout: { items: { width: 300, collapsed: true } } } });
    const { unmount, panel } = setup(client);
    expect(panel().dataset.collapsed).toBe("false");
    await settle();

    expect(panel().dataset.collapsed).toBe("true");
    expect(panel().style.getPropertyValue("--teamarness-panel-width")).toBe("300px");

    await unmount();
  });

  it("remembers a changed layout through the Backend before the mount goes away", async () => {
    const saved: UiState[] = [];
    const client = fakeClient({ saved });
    const { unmount, panel } = setup(client);
    await settle();

    panel().querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!.click();
    await unmount();

    expect(saved).toEqual([{ layout: { items: { width: 240, collapsed: true } } }]);
  });

  it("shows the Package error code when read fails", async () => {
    const client = fakeClient({
      read: () => {
        throw createPackageRequestError({
          packageError: { code: "__REQUEST_NAMESPACE__.storage_failed", retryable: true },
        });
      },
    });
    const { root, unmount } = setup(client);
    await settle();

    const alert = root.querySelector('article [role="alert"]');
    expect(alert?.textContent).toBe("__REQUEST_NAMESPACE__.storage_failed");

    await unmount();
  });

  it("aborts the pending read and removes content and styles on unmount, idempotently", async () => {
    let observed: AbortSignal | undefined;
    const client = fakeClient({
      read: (_payload, signal) => {
        observed = signal;
        return new Promise<never>(() => undefined);
      },
    });
    const { root, unmount, sheetsBefore } = setup(client);
    await settle();
    await unmount();
    await unmount();

    expect(observed?.aborted).toBe(true);
    expect(root.childElementCount).toBe(0);
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore);
  });
});
