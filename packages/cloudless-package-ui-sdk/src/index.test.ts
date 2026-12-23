import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PACKAGE_REQUEST_ERROR_KIND,
  CLOUDLESS_THEME_TOKENS,
  adoptPackageStyles,
  describePackageError,
  installPackageUiKit,
  isAbortError,
  isPackageRequestError,
  packageErrorCode,
  typedPackageClient,
  type PackageClient,
  type CloudlessThemeToken,
} from "./index";

const EXPECTED_THEME_TOKENS = [
  "--cloudless-color-background",
  "--cloudless-color-panel",
  "--cloudless-color-text",
  "--cloudless-color-text-muted",
  "--cloudless-color-border",
  "--cloudless-color-accent",
  "--cloudless-color-danger",
  "--cloudless-color-focus",
  "--cloudless-font-body",
  "--cloudless-font-mono",
  "--cloudless-radius-control",
  "--cloudless-radius-panel",
] as const satisfies readonly CloudlessThemeToken[];

class FakeCSSStyleSheet {
  cssText = "";

  replaceSync(css: string): void {
    this.cssText = css;
  }
}

function fakeShadowRoot(initialSheets: CSSStyleSheet[] = []): ShadowRoot {
  return { adoptedStyleSheets: initialSheets } as unknown as ShadowRoot;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Package presentation contract", () => {
  it("publishes the exact frozen theme-token authority", () => {
    expect(CLOUDLESS_THEME_TOKENS).toEqual(EXPECTED_THEME_TOKENS);
    expect(Object.isFrozen(CLOUDLESS_THEME_TOKENS)).toBe(true);
  });

  it("adopts one class-scoped kit sheet and cleans up overlapping installers safely", () => {
    vi.stubGlobal("CSSStyleSheet", FakeCSSStyleSheet);
    const packageSheetBefore = new FakeCSSStyleSheet() as unknown as CSSStyleSheet;
    const packageSheetAfter = new FakeCSSStyleSheet() as unknown as CSSStyleSheet;
    const root = fakeShadowRoot([packageSheetBefore]);
    const cleanupFirst = installPackageUiKit(root);
    const cleanupSecond = installPackageUiKit(root);

    expect(root.adoptedStyleSheets).toHaveLength(2);
    expect(root.adoptedStyleSheets[0]).toBe(packageSheetBefore);
    const kitSheet = root.adoptedStyleSheets[1] as unknown as FakeCSSStyleSheet;
    expect(kitSheet.cssText).toMatch(/\.cloudless-control\s*\{[^}]*font:\s*inherit/);
    // A Package rule such as `.x .cloudless-panel-side__body { display: flex }` must not show a hidden panel part.
    expect(kitSheet.cssText).toMatch(/\.cloudless-panel-side__body\[hidden\],[^{]*\{\s*display:\s*none\s*!important;\s*\}/);
    for (const className of [
      "cloudless-control",
      "cloudless-control--primary",
      "cloudless-control--secondary",
      "cloudless-field",
      "cloudless-input",
      "cloudless-help",
      "cloudless-validation",
      "cloudless-notice",
      "cloudless-notice--danger",
      "cloudless-panel",
      "cloudless-stack",
      "cloudless-inline",
      "cloudless-focus",
    ]) {
      expect(kitSheet.cssText).toContain(`.${className}`);
    }
    for (const className of [
      "cloudless-page",
      "cloudless-page--readable",
      "cloudless-page-header",
      "cloudless-eyebrow",
      "cloudless-page-title",
      "cloudless-page-subtitle",
      "cloudless-section",
      "cloudless-section-title",
    ]) {
      expect(kitSheet.cssText).toMatch(new RegExp(`\\.${className}\\s*\\{`));
    }
    for (const token of CLOUDLESS_THEME_TOKENS) expect(kitSheet.cssText).toContain(`var(${token})`);
    for (const className of [
      "cloudless-panels",
      "cloudless-panels__main",
      "cloudless-panel-side",
      "cloudless-panel-side__header",
      "cloudless-panel-side__title",
      "cloudless-panel-side__actions",
      "cloudless-panel-side__body",
      "cloudless-panel-chevron",
      "cloudless-panel-strip",
      "cloudless-panel-strip__title",
      "cloudless-panel-handle",
      "cloudless-inline-copy-link",
    ]) {
      expect(kitSheet.cssText).toMatch(new RegExp(`\\.${className}\\s*\\{`));
    }
    // The collapsed strip is 2rem wide, and expanded side panels overlay the main view when narrow.
    expect(kitSheet.cssText).toMatch(/\[data-collapsed="true"\] \{ width: 2rem; \}/);
    expect(kitSheet.cssText).toMatch(/\[data-layout="overlay"\] > \.cloudless-panel-side\[data-collapsed="false"\] \{[^}]*position: absolute/);
    // Theme tokens only: no literal colors.
    expect(kitSheet.cssText).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/);
    // An overlay's shadow shows in a light theme only: built from the text colour, it would glow in a dark one.
    const shadows = [...kitSheet.cssText.matchAll(/box-shadow:([^;]*);/g)].map((match) => match[1]!.trim());
    expect(shadows.length).toBeGreaterThan(0);
    for (const shadow of shadows) {
      expect(shadow).toMatch(/^\S+ \S+ \S+ light-dark\(color-mix\(in srgb, var\(--cloudless-color-text\) \d+%, transparent\), transparent\)$/);
    }

    root.adoptedStyleSheets = [...root.adoptedStyleSheets, packageSheetAfter];
    cleanupFirst();
    cleanupFirst();
    expect(root.adoptedStyleSheets).toEqual([packageSheetBefore, kitSheet, packageSheetAfter]);
    cleanupSecond();
    cleanupSecond();
    expect(root.adoptedStyleSheets).toEqual([packageSheetBefore, packageSheetAfter]);
  });

  it("fails rather than adding an inline fallback when constructed sheets are unsupported", () => {
    vi.stubGlobal("CSSStyleSheet", undefined);
    expect(() => installPackageUiKit(fakeShadowRoot())).toThrow(/constructed CSSStyleSheet support/);

    vi.stubGlobal("CSSStyleSheet", class {});
    expect(() => installPackageUiKit(fakeShadowRoot())).toThrow(/replaceSync support/);

    vi.stubGlobal("CSSStyleSheet", FakeCSSStyleSheet);
    expect(() => installPackageUiKit({} as ShadowRoot)).toThrow(/adoptedStyleSheets support/);
    const immutableRoot = Object.defineProperty({}, "adoptedStyleSheets", {
      get: () => [],
      set: () => { throw new Error("read only"); },
    }) as ShadowRoot;
    expect(() => installPackageUiKit(immutableRoot)).toThrow(/mutable ShadowRoot\.adoptedStyleSheets support/);
  });
});

/**
 * The input suppressor's MutationObserver holds the mount's shadow root, so a cleanup that does
 * not disconnect it leaks for as long as the Shell lives. The default `node` environment has no
 * `MutationObserver`, so these tests install a counting stub: without it the suppressor bails out
 * and every assertion below is vacuous.
 */
describe("Package UI kit input suppressor", () => {
  function stubObservers(): { constructed: number; live: number; disconnected: number } {
    const tally = { constructed: 0, live: 0, disconnected: 0 };
    class CountingMutationObserver {
      private connected = false;
      constructor() {
        tally.constructed += 1;
      }
      observe(): void {
        if (this.connected) return;
        this.connected = true;
        tally.live += 1;
      }
      disconnect(): void {
        tally.disconnected += 1;
        if (!this.connected) return;
        this.connected = false;
        tally.live -= 1;
      }
      takeRecords(): readonly never[] {
        return [];
      }
    }
    vi.stubGlobal("CSSStyleSheet", FakeCSSStyleSheet);
    vi.stubGlobal("MutationObserver", CountingMutationObserver);
    return tally;
  }

  it("leaves no live observer once the single installer cleans up", () => {
    const tally = stubObservers();
    const root = fakeShadowRoot();

    const cleanup = installPackageUiKit(root);
    expect(tally.live).toBe(1);

    cleanup();
    cleanup();
    expect(tally.live).toBe(0);
    expect(tally.disconnected).toBe(1);
  });

  it("leaves no live observer when overlapping mounts clean up in either order", () => {
    for (const order of ["first-then-second", "second-then-first"] as const) {
      const tally = stubObservers();
      const root = fakeShadowRoot();

      const cleanupFirst = installPackageUiKit(root);
      const cleanupSecond = installPackageUiKit(root);
      expect(tally.constructed, `${order}: one root needs one observer`).toBe(1);
      expect(tally.live).toBe(1);

      const [earlier, later] =
        order === "first-then-second" ? [cleanupFirst, cleanupSecond] : [cleanupSecond, cleanupFirst];
      earlier();
      expect(tally.live, `${order}: the surviving mount still needs the suppressor`).toBe(1);
      later();
      later();
      expect(tally.live, `${order}: the last cleanup must disconnect the observer`).toBe(0);

      // A leaked observer also poisons the root: the record that stops it is never removed, so a
      // later mount silently gets no suppressor at all.
      const cleanupThird = installPackageUiKit(root);
      expect(tally.constructed, `${order}: a fresh mount gets a fresh observer`).toBe(2);
      expect(tally.live).toBe(1);
      cleanupThird();
      expect(tally.live).toBe(0);
    }
  });

  it("leaves no live observer when the last cleanup cannot restore the stylesheets", () => {
    const tally = stubObservers();
    let sheets: readonly CSSStyleSheet[] = [];
    let sealed = false;
    const root = Object.defineProperty({}, "adoptedStyleSheets", {
      get: () => sheets,
      set: (next: readonly CSSStyleSheet[]) => {
        if (sealed) throw new Error("read only");
        sheets = next;
      },
    }) as ShadowRoot;

    const cleanup = installPackageUiKit(root);
    expect(tally.live).toBe(1);

    sealed = true;
    expect(cleanup).toThrow(/mutable ShadowRoot\.adoptedStyleSheets support/);
    expect(tally.live, "a failed sheet removal must not strand the observer").toBe(0);

    // And the root is still installable, rather than stuck on a spent installation record.
    sealed = false;
    const reinstalled = installPackageUiKit(root);
    expect(tally.constructed).toBe(2);
    reinstalled();
    expect(tally.live).toBe(0);
  });
});

describe("Package styles", () => {
  it("adopts one Package stylesheet and removes only it on idempotent cleanup", () => {
    vi.stubGlobal("CSSStyleSheet", FakeCSSStyleSheet);
    const unrelated = new FakeCSSStyleSheet() as unknown as CSSStyleSheet;
    const root = fakeShadowRoot([unrelated]);

    const cleanup = adoptPackageStyles(root, ".package { color: red; }");
    expect(root.adoptedStyleSheets).toHaveLength(2);
    const adopted = root.adoptedStyleSheets[1] as unknown as FakeCSSStyleSheet;
    expect(adopted.cssText).toBe(".package { color: red; }");

    cleanup();
    cleanup();
    expect(root.adoptedStyleSheets).toEqual([unrelated]);
  });

  it("fails with a Package-neutral message when constructed stylesheets are unavailable", () => {
    vi.stubGlobal("CSSStyleSheet", undefined);
    expect(() => adoptPackageStyles(fakeShadowRoot(), "")).toThrow(
      "Package styles require constructed CSSStyleSheet support",
    );

    vi.stubGlobal("CSSStyleSheet", FakeCSSStyleSheet);
    expect(() => adoptPackageStyles({} as ShadowRoot, "")).toThrow(
      "Package styles require ShadowRoot.adoptedStyleSheets support",
    );
  });
});

describe("typed client", () => {
  it("typed client is the same object as the untyped client", () => {
    const client = { request: async () => ({}), subscribe: async () => ({ close: async () => {} }) } as unknown as PackageClient;
    expect(typedPackageClient(client)).toBe(client);
  });
});

describe("author surface", () => {
  it("exports only the author contract and no transport or Tauri host pieces", async () => {
    const surface = await import("./index");
    expect(Object.keys(surface).sort()).toEqual([
      "CLOUDLESS_THEME_TOKENS",
      "COPIED_ICON_SVG",
      "COPY_ICON_SVG",
      "COPY_SUCCESS_DURATION_MS",
      "INLINE_COPY_HOST_CLASS",
      "INLINE_COPY_LINK_CLASS",
      "MAX_INTERNAL_LINK_BYTES",
      "MAX_LINK_LABEL_BYTES",
      "PACKAGE_REQUEST_ERROR_KIND",
      "PACKAGE_UI_HOST_VERSION",
      "PACKAGE_UI_VIEWS",
      "PANEL_ID_PATTERN",
      "PANEL_KEY_STEP_PX",
      "PANEL_OVERLAY_BELOW_PX",
      "REMEMBERED_STATE_DEBOUNCE_MS",
      "activateInternalLinkAnchors",
      "adoptPackageStyles",
      "boundedLinkLabel",
      "copyButtonMarkup",
      "createCopySuccessIndicator",
      "createInlineCopyLink",
      "createPanelLayout",
      "createRememberedState",
      "describePackageError",
      "formatInternalLink",
      "formatInternalLinkMarkdown",
      "installPackageUiKit",
      "isAbortError",
      "isInternalLinkHref",
      "isPackageRequestError",
      "packageErrorCode",
      "parseInternalLink",
      "rememberedStateBytes",
      "setCopyButtonContent",
      "typedPackageClient",
    ]);
  });
});

describe("mount contract version and views", () => {
  it("is mount contract version 4 with a main and a settings view", async () => {
    const surface = await import("./index");
    expect(surface.PACKAGE_UI_HOST_VERSION).toBe(4);
    expect(surface.PACKAGE_UI_VIEWS).toEqual(["main", "settings"]);
    expect(Object.isFrozen(surface.PACKAGE_UI_VIEWS)).toBe(true);
  });
});

describe("Package request errors", () => {
  const hostError = {
    kind: PACKAGE_REQUEST_ERROR_KIND,
    version: 2,
    namespace: "cloudless.package-host",
    code: "backend_error",
    stage: "ui",
    retryable: false,
    recovery: "none",
    diagnosticId: "diag-1",
    packageError: null,
  };
  const packageError = {
    ...hostError,
    packageError: { code: "reference.requested_failure", retryable: false, details: { reason: "a private detail" } },
  };

  it("recognises only complete branded Package request errors", () => {
    expect(isPackageRequestError(hostError)).toBe(true);
    expect(isPackageRequestError(packageError)).toBe(true);
    for (const invalid of [
      { ...hostError, kind: "other" },
      { ...hostError, retryable: "no" },
      { ...hostError, version: "2" },
      { ...hostError, packageError: { code: "a", retryable: false, details: [] } },
      { ...hostError, packageError: { code: 1, retryable: false, details: {} } },
      new Error("boom"),
      null,
      "backend_error",
    ]) {
      expect(isPackageRequestError(invalid)).toBe(false);
    }
  });

  it("describes Package codes before host codes and never includes details", () => {
    expect(describePackageError(packageError)).toBe("reference.requested_failure");
    expect(describePackageError(hostError)).toBe("backend_error (ui)");
    expect(describePackageError(new Error("the mount closed"))).toBe("the mount closed");
    expect(describePackageError(undefined)).toBe("Request failed");
    expect(describePackageError(packageError)).not.toContain("a private detail");
    expect(packageErrorCode(packageError)).toBe("reference.requested_failure");
    expect(packageErrorCode(hostError)).toBeNull();
    expect(packageErrorCode(new Error("boom"))).toBeNull();
  });

  it("recognises abort errors by name", () => {
    expect(isAbortError(new DOMException("cancelled", "AbortError"))).toBe(true);
    expect(isAbortError({ name: "AbortError" })).toBe(true);
    expect(isAbortError(new Error("boom"))).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });
});
