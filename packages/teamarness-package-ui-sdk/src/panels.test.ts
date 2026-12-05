// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PANEL_KEY_STEP_PX,
  PANEL_OVERLAY_BELOW_PX,
  createPanelLayout,
  type PanelLayout,
  type PanelLayoutOptions,
  type PanelLayoutState,
  type PanelSpec,
} from "./index";

/** A ResizeObserver stand-in the test drives by hand. */
class StubResizeObserver {
  static instances: StubResizeObserver[] = [];
  readonly observed: Element[] = [];
  disconnected = false;

  constructor(private readonly callback: ResizeObserverCallback) {
    StubResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.observed.push(target);
  }

  unobserve(): void {}

  disconnect(): void {
    this.disconnected = true;
  }

  resize(width: number): void {
    const entry = { contentRect: { width, height: 600 } } as unknown as ResizeObserverEntry;
    this.callback([entry], this as unknown as ResizeObserver);
  }
}

let layout: PanelLayout | null = null;

beforeEach(() => {
  StubResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
});

afterEach(() => {
  layout?.dispose();
  layout = null;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function spec(id: string, overrides: Partial<PanelSpec> = {}): PanelSpec {
  const content = document.createElement("nav");
  content.textContent = `${id} content`;
  return { id, title: id[0]!.toUpperCase() + id.slice(1), content, defaultWidth: 240, minWidth: 160, maxWidth: 400, ...overrides };
}

function build(overrides: Partial<PanelLayoutOptions> = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const main = document.createElement("main");
  main.textContent = "main view";
  const changes: PanelLayoutState[] = [];
  layout = createPanelLayout({
    root,
    left: [spec("items")],
    main,
    right: [spec("details", { defaultCollapsed: true, defaultWidth: 300, maxWidth: 480 })],
    onChange: (state) => changes.push(state),
    ...overrides,
  });
  const panel = (id: string) => layout!.element.querySelector<HTMLElement>(`.teamarness-panel-side[data-panel-id="${id}"]`)!;
  const handle = (id: string) => layout!.element.querySelector<HTMLElement>(`.teamarness-panel-handle[data-panel-id="${id}"]`)!;
  const width = (id: string) => panel(id).style.getPropertyValue("--teamarness-panel-width");
  return { root, main, changes, layout, panel, handle, width };
}

function pointer(target: HTMLElement, type: string, clientX: number, init: PointerEventInit = {}): void {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, button: 0, clientX, ...init }));
}

function key(target: HTMLElement, name: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe("createPanelLayout structure and ARIA", () => {
  it("orders left panels, the main view and right panels, each side panel with its handle", () => {
    const { root, main, layout } = build();
    expect(root.firstElementChild).toBe(layout.element);
    expect(layout.element.className).toBe("teamarness-panels");
    const order = [...layout.element.children].map((child) =>
      child === main ? "main" : `${child.className.split(" ")[0]}:${(child as HTMLElement).dataset.panelId}`);
    expect(order).toEqual([
      "teamarness-panel-side:items",
      "teamarness-panel-handle:items",
      "main",
      "teamarness-panel-handle:details",
      "teamarness-panel-side:details",
    ]);
    expect(main.classList.contains("teamarness-panels__main")).toBe(true);
    expect(layout.element.textContent).toContain("items content");
  });

  it("gives each panel a titled header with a collapse chevron and a separator with value attributes", () => {
    const { panel, handle } = build();
    const items = panel("items");
    const title = items.querySelector("h2")!;
    expect(title.textContent).toBe("Items");
    expect(items.getAttribute("aria-labelledby")).toBe(title.id);
    const chevron = items.querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!;
    expect(chevron.getAttribute("aria-label")).toBe("Collapse Items");
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    expect(chevron.getAttribute("aria-controls")).toBe(items.querySelector(".teamarness-panel-side__body")!.id);

    const separator = handle("items");
    expect(separator.getAttribute("role")).toBe("separator");
    expect(separator.getAttribute("aria-orientation")).toBe("vertical");
    expect(separator.getAttribute("aria-label")).toBe("Resize Items");
    expect(separator.getAttribute("aria-controls")).toBe(items.id);
    expect(separator.getAttribute("aria-valuemin")).toBe("160");
    expect(separator.getAttribute("aria-valuemax")).toBe("400");
    expect(separator.getAttribute("aria-valuenow")).toBe("240");
    expect(separator.tabIndex).toBe(0);
  });

  it("places header actions before the chevron", () => {
    const action = document.createElement("button");
    action.textContent = "New";
    const { panel } = build({ left: [spec("items", { actions: [action] })] });
    const header = panel("items").querySelector("header")!;
    expect([...header.querySelectorAll("button")].map((button) => button.className || button.textContent))
      .toEqual(["New", "teamarness-panel-chevron"]);
  });

  it("starts from defaults, including a panel collapsed by default", () => {
    const { layout, panel, width, handle } = build();
    expect(layout.state()).toEqual({ items: { width: 240, collapsed: false }, details: { width: 300, collapsed: true } });
    expect(width("items")).toBe("240px");
    expect(panel("details").dataset.collapsed).toBe("true");
    expect(handle("details").hidden).toBe(true);
    expect(Object.isFrozen(layout.state())).toBe(true);
  });

  it("rejects invalid and duplicate panel ids and inconsistent widths", () => {
    const main = document.createElement("main");
    const root = document.createElement("div");
    expect(() => createPanelLayout({ root, main, left: [spec("Bad")] })).toThrow(/Invalid panel id/);
    expect(() => createPanelLayout({ root, main, left: [spec("a1")], right: [spec("a1")] })).toThrow(/Duplicate panel id/);
    expect(() => createPanelLayout({ root, main, left: [spec("a", { minWidth: 300 })] })).toThrow(/minWidth <= defaultWidth/);
    expect(() => createPanelLayout({ root, main, left: [spec("a", { maxWidth: Number.NaN })] })).toThrow(/minWidth/);
    expect(root.childElementCount).toBe(0);
  });
});

describe("createPanelLayout remembered state", () => {
  it("applies initial state, clamping widths and ignoring unknown or malformed entries", () => {
    const { layout, width } = build({
      state: {
        items: { width: 9999, collapsed: true },
        details: { width: Number.NaN, collapsed: "no" as unknown as boolean },
        other: { width: 10, collapsed: true },
      },
    });
    expect(layout.state()).toEqual({ items: { width: 400, collapsed: true }, details: { width: 300, collapsed: true } });
    expect(width("items")).toBe("400px");
  });

  it("restores late state without calling onChange", () => {
    const { layout, changes, panel, width } = build();
    layout.restore({ items: { width: 100, collapsed: false }, details: { width: 333.4, collapsed: false } });
    expect(layout.state()).toEqual({ items: { width: 160, collapsed: false }, details: { width: 333, collapsed: false } });
    expect(width("details")).toBe("333px");
    expect(panel("details").dataset.collapsed).toBe("false");
    layout.restore(null);
    expect(layout.state()).toEqual({ items: { width: 240, collapsed: false }, details: { width: 300, collapsed: true } });
    expect(changes).toEqual([]);
  });
});

describe("createPanelLayout collapse and expand", () => {
  it("collapses to a strip with a vertical title and expands on a strip click", () => {
    const { panel, handle, changes } = build();
    const items = panel("items");
    const chevron = items.querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!;
    const strip = items.querySelector<HTMLButtonElement>(".teamarness-panel-strip")!;
    expect(strip.hidden).toBe(true);

    chevron.click();
    expect(items.dataset.collapsed).toBe("true");
    expect(items.querySelector("header")!.hidden).toBe(true);
    expect(items.querySelector<HTMLElement>(".teamarness-panel-side__body")!.hidden).toBe(true);
    expect(strip.hidden).toBe(false);
    expect(strip.getAttribute("aria-label")).toBe("Expand Items");
    expect(strip.getAttribute("aria-expanded")).toBe("false");
    expect(strip.querySelector(".teamarness-panel-strip__title")!.textContent).toBe("Items");
    expect(handle("items").hidden).toBe(true);
    expect(document.activeElement).toBe(strip);
    expect(changes.at(-1)).toEqual({ items: { width: 240, collapsed: true }, details: { width: 300, collapsed: true } });

    // Anywhere on the strip: a click on its title text still expands.
    strip.querySelector<HTMLElement>(".teamarness-panel-strip__title")!.click();
    expect(items.dataset.collapsed).toBe("false");
    expect(strip.hidden).toBe(true);
    expect(handle("items").hidden).toBe(false);
    expect(document.activeElement).toBe(chevron);
    expect(changes.at(-1)).toEqual({ items: { width: 240, collapsed: false }, details: { width: 300, collapsed: true } });
    expect(changes).toHaveLength(2);
  });

  it("setCollapsed changes state and reports only real changes", () => {
    const { layout, changes } = build();
    layout.setCollapsed("details", true);
    expect(changes).toEqual([]);
    layout.setCollapsed("details", false);
    expect(changes).toEqual([{ items: { width: 240, collapsed: false }, details: { width: 300, collapsed: false } }]);
    expect(() => layout.setCollapsed("missing", true)).toThrow(/Unknown panel id/);
  });
});

describe("createPanelLayout resizing", () => {
  it("resizes a left panel by pointer with capture and reports once at the end", () => {
    const { handle, width, changes } = build();
    const separator = handle("items");
    const capture = vi.spyOn(separator, "setPointerCapture");
    pointer(separator, "pointerdown", 100);
    expect(capture).toHaveBeenCalledWith(7);
    expect(separator.dataset.dragging).toBe("true");
    pointer(separator, "pointermove", 150);
    expect(width("items")).toBe("290px");
    expect(separator.getAttribute("aria-valuenow")).toBe("290");
    pointer(separator, "pointermove", 130, { pointerId: 8 });
    expect(width("items")).toBe("290px");
    expect(changes).toEqual([]);
    pointer(separator, "pointerup", 150);
    expect(separator.dataset.dragging).toBeUndefined();
    expect(changes).toEqual([{ items: { width: 290, collapsed: false }, details: { width: 300, collapsed: true } }]);
    pointer(separator, "pointermove", 400);
    expect(width("items")).toBe("290px");
  });

  it("mirrors the pointer for a right panel and clamps to its bounds", () => {
    const { layout, handle, width, changes } = build();
    layout.setCollapsed("details", false);
    changes.length = 0;
    const separator = handle("details");
    pointer(separator, "pointerdown", 500);
    pointer(separator, "pointermove", 400);
    expect(width("details")).toBe("400px");
    pointer(separator, "pointermove", -500);
    expect(width("details")).toBe("480px");
    pointer(separator, "pointermove", 1500);
    expect(width("details")).toBe("160px");
    pointer(separator, "pointercancel", 1500);
    expect(changes).toEqual([{ items: { width: 240, collapsed: false }, details: { width: 160, collapsed: false } }]);
  });

  it("ignores secondary buttons and a drag that returns to its start", () => {
    const { handle, width, changes } = build();
    const separator = handle("items");
    pointer(separator, "pointerdown", 100, { button: 2 });
    pointer(separator, "pointermove", 200);
    expect(width("items")).toBe("240px");
    pointer(separator, "pointerdown", 100);
    pointer(separator, "pointermove", 160);
    pointer(separator, "pointermove", 100);
    pointer(separator, "pointerup", 100);
    expect(changes).toEqual([]);
  });

  it("steps by arrow keys, resets on Home and double-click, and clamps", () => {
    const { layout, handle, width, changes } = build();
    const separator = handle("items");
    expect(key(separator, "ArrowRight").defaultPrevented).toBe(true);
    expect(width("items")).toBe(`${240 + PANEL_KEY_STEP_PX}px`);
    key(separator, "ArrowLeft");
    key(separator, "ArrowLeft");
    expect(width("items")).toBe(`${240 - PANEL_KEY_STEP_PX}px`);
    for (let index = 0; index < 20; index += 1) key(separator, "ArrowLeft");
    expect(width("items")).toBe("160px");
    key(separator, "Home");
    expect(width("items")).toBe("240px");
    expect(key(separator, "Enter").defaultPrevented).toBe(false);

    layout.setCollapsed("details", false);
    const right = handle("details");
    key(right, "ArrowLeft");
    expect(layout.state().details!.width).toBe(300 + PANEL_KEY_STEP_PX);
    right.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(layout.state().details!.width).toBe(300);

    expect(changes.map((state) => state.items!.width)).toEqual([256, 240, 224, 208, 192, 176, 160, 240, 240, 240, 240]);
    // Clamped key presses at the minimum report nothing.
    expect(changes).toHaveLength(11);
  });
});

describe("createPanelLayout narrow frames", () => {
  it(`overlays expanded side panels below ${PANEL_OVERLAY_BELOW_PX}px and lets Escape collapse one`, () => {
    const { layout, panel, handle, changes } = build();
    const observer = StubResizeObserver.instances[0]!;
    expect(observer.observed).toEqual([layout.element]);
    expect(layout.element.dataset.layout).toBe("inline");
    expect(layout.isOverlay()).toBe(false);

    observer.resize(PANEL_OVERLAY_BELOW_PX - 1);
    expect(layout.isOverlay()).toBe(true);
    expect(layout.element.dataset.layout).toBe("overlay");
    expect(handle("items").hidden).toBe(true);
    expect(changes).toEqual([]);

    const items = panel("items");
    const body = items.querySelector<HTMLElement>(".teamarness-panel-side__body")!;
    expect(key(body, "Escape").defaultPrevented).toBe(true);
    expect(items.dataset.collapsed).toBe("true");
    expect(document.activeElement).toBe(items.querySelector(".teamarness-panel-strip"));
    expect(changes).toHaveLength(1);

    observer.resize(PANEL_OVERLAY_BELOW_PX);
    expect(layout.isOverlay()).toBe(false);
    expect(layout.element.dataset.layout).toBe("inline");
    layout.setCollapsed("items", false);
    expect(handle("items").hidden).toBe(false);
    expect(key(items, "Escape").defaultPrevented).toBe(false);
    expect(items.dataset.collapsed).toBe("false");
  });

  it("stays inline without ResizeObserver", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const { layout } = build();
    expect(layout.isOverlay()).toBe(false);
  });
});

describe("createPanelLayout cleanup", () => {
  it("removes the layout, disconnects the observer and stops listening, idempotently", () => {
    const { root, layout, handle, changes } = build();
    const separator = handle("items");
    const chevron = layout.element.querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!;
    layout.dispose();
    layout.dispose();
    expect(root.childElementCount).toBe(0);
    expect(StubResizeObserver.instances[0]!.disconnected).toBe(true);
    key(separator, "ArrowRight");
    chevron.click();
    layout.restore({ items: { width: 300, collapsed: true } });
    layout.setCollapsed("items", true);
    expect(changes).toEqual([]);
    expect(layout.state().items).toEqual({ width: 240, collapsed: false });
  });
});
