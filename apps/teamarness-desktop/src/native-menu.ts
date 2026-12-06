import { listen } from "@tauri-apps/api/event";

/**
 * The macOS Go menu's Open Location (⌘L) and Go To (⌘K) items, chosen with the mouse from
 * anywhere or by key from inside a Package frame, which an in-document key handler never sees.
 * A key the Shell's own handler takes never reaches the menu, so the event fires once per
 * choice. `src-tauri/src/shell_menu.rs` emits this event.
 */
export function subscribeOpenLocation(listener: () => void): Promise<() => void> {
  return listen("shell-open-location", () => { listener(); });
}
