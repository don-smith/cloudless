import {
  adoptPackageStyles,
  createPanelLayout,
  createRememberedState,
  describePackageError,
  installPackageUiKit,
  isAbortError,
  typedPackageClient,
  type PackageMountContext,
  type PackageUnmount,
} from "@teamarness/package-ui-sdk";

import type { PackageContract, UiState } from "./contract.generated";
import { PACKAGE_STYLES } from "./styles";

/** The largest remembered UI state this UI sends, in compact JSON bytes. */
export const UI_STATE_MAX_BYTES = 16_384;

/**
 * Mounts the Package UI: one left panel beside the main view.
 *
 * It returns its unmount synchronously, before the first request answers, so the Shell can take
 * the mount down while a request is still in flight. The panel layout is remembered in the
 * Backend's memory through `__REQUEST_NAMESPACE__.ui_state.*`, so it survives a Package switch.
 */
export function mount(context: PackageMountContext): PackageUnmount {
  const client = typedPackageClient<PackageContract>(context.client);
  const cleanupKit = installPackageUiKit(context.root);
  const cleanupStyles = adoptPackageStyles(context.root, PACKAGE_STYLES);

  const items = document.createElement("div");
  items.className = "items";
  const hint = document.createElement("p");
  hint.className = "teamarness-help";
  hint.textContent = "Your Package's list goes here.";
  items.append(hint);

  const article = document.createElement("article");
  const heading = document.createElement("h1");
  heading.textContent = context.package.displayName;
  const message = document.createElement("p");
  message.textContent = "Loading…";
  const reads = document.createElement("p");
  reads.className = "reads";
  article.append(heading, message, reads);

  const remembered = createRememberedState<UiState>({
    load: async () => (await client.request("__REQUEST_NAMESPACE__.ui_state.get", {})).state,
    save: (state) => client.request("__REQUEST_NAMESPACE__.ui_state.put", { state }),
    maxBytes: UI_STATE_MAX_BYTES,
  });
  // A layout the person changed before the remembered one arrived wins over it.
  let layoutChanged = false;
  const layout = createPanelLayout({
    root: context.root,
    left: [{ id: "items", title: "Items", content: items, defaultWidth: 240, minWidth: 180, maxWidth: 420 }],
    main: article,
    onChange: (state) => {
      layoutChanged = true;
      remembered.update({ layout: state });
    },
  });

  const pending = new AbortController();
  let unmounted = false;

  const fail = (error: unknown): void => {
    if (unmounted || isAbortError(error)) return;
    message.textContent = "";
    const alert = document.createElement("p");
    alert.className = "error";
    alert.setAttribute("role", "alert");
    alert.textContent = describePackageError(error);
    article.append(alert);
  };

  void remembered.load().then((state) => {
    if (!unmounted && !layoutChanged && state?.layout !== undefined) layout.restore(state.layout);
  });

  void client
    .request("__REQUEST_NAMESPACE__.read", {}, { signal: pending.signal })
    .then((response) => {
      if (unmounted) return;
      message.textContent = response.message;
      reads.textContent = `Read ${response.readCount} times`;
    })
    .catch(fail);

  return async () => {
    if (unmounted) return;
    unmounted = true;
    pending.abort();
    // Send a pending layout change before the mount goes away, so a Package switch keeps it.
    const saved = remembered.close();
    layout.dispose();
    cleanupStyles();
    cleanupKit();
    await saved;
  };
}
