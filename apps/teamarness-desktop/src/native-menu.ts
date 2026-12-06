import { listen } from "@tauri-apps/api/event";

/**
 * The macOS Go menu's Open Location (⌘L) and Go To (⌘K) items. A menu key equivalent reaches the
 * Shell even while a Package frame has focus, which an in-document key handler never sees.
 * `src-tauri/src/shell_menu.rs` emits this event.
 */
export function subscribeOpenLocation(listener: () => void): Promise<() => void> {
  return listen("shell-open-location", () => { listener(); });
}
