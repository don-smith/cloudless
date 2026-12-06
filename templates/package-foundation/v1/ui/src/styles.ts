/** This Package's own CSS, adopted into the mount's shadow root and removed on unmount. */
export const PACKAGE_STYLES = `
  /* The Frame host has min-height, not a definite height; size this Package to its viewport. */
  :host {
    display: block;
    height: 100vh;
    height: 100dvh;
    color: var(--teamarness-color-text);
    background: var(--teamarness-color-background);
    font-family: var(--teamarness-font-body);
  }
  .items { padding: .75rem; }
  .items p { margin: 0; }
  article { display: grid; align-content: start; gap: .7rem; padding: 1rem; }
  h1, p { margin: 0; }
  .reads { color: var(--teamarness-color-text-muted); }
  .error { color: var(--teamarness-color-danger); font-family: var(--teamarness-font-mono); }
`;
