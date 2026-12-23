// The frame-scenarios stand-in for the Shell's frame runtime. It runs inside the Shell's own
// frame document under the frame policy, mounts the built Documents UI (`index.js`) into an open
// shadow root, and carries its Package client over postMessage to the parent page, which relays
// to the harness Backends. It holds no editor logic of its own.
const view = new URLSearchParams(location.search).get("view");
const toParent = (message) => parent.postMessage({ view, ...message }, "*");

document.addEventListener("securitypolicyviolation", (event) => {
  toParent({ kind: "csp", violation: { directive: event.effectiveDirective, blocked: event.blockedURI, sample: event.sample, source: event.sourceFile, line: event.lineNumber, column: event.columnNumber } });
}, true);
window.addEventListener("error", (event) => toParent({ kind: "error", error: String(event.message) }));
window.addEventListener("unhandledrejection", (event) => toParent({ kind: "error", error: String(event.reason?.stack ?? event.reason) }));
// The copy command's text, as the copy event carries it once every other listener has run.
window.addEventListener("copy", (event) => {
  toParent({ kind: "copied", text: event.clipboardData?.getData("text/plain") ?? null });
});

const THEME = `:root {
  --cloudless-color-background: #ffffff; --cloudless-color-panel: #f6f6f4; --cloudless-color-text: #1d1d1b;
  --cloudless-color-text-muted: #66665f; --cloudless-color-border: #d9d9d3; --cloudless-color-accent: #2f6fde;
  --cloudless-color-danger: #b42318; --cloudless-color-focus: #2f6fde; --cloudless-font-body: system-ui, sans-serif;
  --cloudless-font-mono: ui-monospace, monospace; --cloudless-radius-control: 6px; --cloudless-radius-panel: 8px;
}`;
// The desktop app's light and dark theme values, for scenarios that look at the rendering.
const APP_THEMES = {
  light: `:root {
  --cloudless-color-background: #f4f7f6; --cloudless-color-panel: #ffffff; --cloudless-color-text: #17211f;
  --cloudless-color-text-muted: #596864; --cloudless-color-border: #c5d0cd; --cloudless-color-accent: #0b725d;
  --cloudless-color-danger: #b42318; --cloudless-color-focus: #075db7; --cloudless-font-body: system-ui, sans-serif;
  --cloudless-font-mono: ui-monospace, monospace; --cloudless-radius-control: 0; --cloudless-radius-panel: 0;
  color-scheme: light; background: var(--cloudless-color-panel); color: var(--cloudless-color-text);
}`,
  dark: `:root {
  --cloudless-color-background: #101817; --cloudless-color-panel: #182321; --cloudless-color-text: #e9f0ee;
  --cloudless-color-text-muted: #a8b8b4; --cloudless-color-border: #40534f; --cloudless-color-accent: #7de2c4;
  --cloudless-color-danger: #ffb6ad; --cloudless-color-focus: #8fc7ff; --cloudless-font-body: system-ui, sans-serif;
  --cloudless-font-mono: ui-monospace, monospace; --cloudless-radius-control: 0; --cloudless-radius-panel: 0;
  color-scheme: dark; background: var(--cloudless-color-panel); color: var(--cloudless-color-text);
}`,
};
const theme = APP_THEMES[new URLSearchParams(location.search).get("theme")] ?? THEME;

let navigate = null;
let navigationAbort = null;
let nextId = 0;
const pending = new Map();
const listeners = new Map();

function request(operation, payload) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    toParent({ kind: "request", id, operation, payload });
  });
}

const client = {
  request: (operation, payload) => request(operation, payload),
  async subscribe(operation, payload, listener, options) {
    const id = ++nextId;
    listeners.set(id, { listener, options });
    try {
      await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        toParent({ kind: "subscribe", id, operation, payload });
      });
    } catch (error) {
      listeners.delete(id);
      throw error;
    }
    return {
      close: async () => {
        if (!listeners.delete(id)) return;
        toParent({ kind: "close", id });
      },
    };
  },
};

window.addEventListener("message", (event) => {
  if (event.source !== parent) return;
  const message = event.data;
  if (message.kind === "response") {
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.ok) waiter?.resolve(message.value);
    else waiter?.reject(message.error);
  } else if (message.kind === "event") {
    void listeners.get(message.id)?.listener(message.event);
  } else if (message.kind === "terminated") {
    const entry = listeners.get(message.id);
    listeners.delete(message.id);
    entry?.options?.onTerminated?.(message.error ?? null);
  } else if (message.kind === "navigate") {
    navigationAbort?.abort();
    navigationAbort = new AbortController();
    void navigate?.(message.target, navigationAbort.signal);
  } else if (message.kind === "copyLink") {
    void links.copyLink(message.resource).then((result) => toParent({ kind: "copyResult", result }));
  } else if (message.kind === "mount") {
    void mount(message);
  }
});

const links = {
  initialTarget: null,
  onNavigate: (handler) => { navigate = handler; return () => { navigate = null; }; },
  setCurrentResource: (resource) => toParent({ kind: "currentResource", resource }),
  follow: (href) => toParent({ kind: "follow", href }),
  copyLink: async (resource) => {
    toParent({ kind: "copyRequest", resource });
    return { ok: false, error: "Not a clipboard qualification harness" };
  },
};

async function mount(message) {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(theme);
    document.adoptedStyleSheets = [sheet];
    const host = document.getElementById("cloudless-package-host");
    const root = host.attachShadow({ mode: "open" });
    const module = await import("./index.js");
    await module.mount(Object.freeze({
      root,
      package: Object.freeze({
        identity: "team.cloudless.documents", version: "1.0.0", displayName: message.displayName,
        source: "bundled", tier: "team", trust: "application_bundled", lifecycle: "active", processGeneration: "1",
      }),
      workspace: Object.freeze({ id: "frame-scenarios", name: "Frame scenarios" }),
      uiHostVersion: 4,
      view: "main",
      links,
      themeTokens: [],
      client,
    }));
    toParent({ kind: "mounted" });
  } catch (error) {
    toParent({ kind: "fault", error: `${error?.name}: ${error?.message}` });
  }
}

toParent({ kind: "hello" });
