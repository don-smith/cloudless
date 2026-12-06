//! The macOS application menu: Tauri's default menu plus a Go menu whose items
//! focus the Shell address bar.
//!
//! A menu key equivalent fires even while a sandboxed Package frame has focus,
//! where the Shell document never sees the keystroke. WebKit offers the key to
//! the page first, so the Shell's own handler, which prevents the default
//! action, keeps the item from firing a second time when focus is in the
//! Shell. Windows and Linux keep no menu bar; there the shortcuts work only
//! while focus is in the Shell.

/// Emitted to the main webview when the person chooses a Go menu item.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const OPEN_LOCATION_EVENT: &str = "shell-open-location";

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const OPEN_LOCATION_ID: &str = "shell.open-location";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const GO_TO_ID: &str = "shell.go-to";

/// The Go menu items: id, label and accelerator.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const GO_ITEMS: [(&str, &str, &str); 2] = [
    (OPEN_LOCATION_ID, "Open Location…", "CmdOrCtrl+L"),
    (GO_TO_ID, "Go To…", "CmdOrCtrl+K"),
];

/// Whether a menu item id is one that opens the address bar.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn opens_location(id: &str) -> bool {
    GO_ITEMS.iter().any(|(item, _, _)| *item == id)
}

/// Where the Go menu goes: before Window, as in Safari and Finder, or last.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn go_menu_position<'a>(submenu_ids: impl IntoIterator<Item = &'a str>) -> Option<usize> {
    submenu_ids
        .into_iter()
        .position(|id| id == tauri::menu::WINDOW_SUBMENU_ID)
}

#[cfg(target_os = "macos")]
pub(crate) fn install<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    use tauri::Emitter;
    use tauri::menu::{Menu, MenuItemBuilder, SubmenuBuilder};

    builder
        .menu(|handle| {
            let menu = Menu::default(handle)?;
            let mut go = SubmenuBuilder::new(handle, "Go");
            for (id, label, accelerator) in GO_ITEMS {
                go = go.item(
                    &MenuItemBuilder::with_id(id, label)
                        .accelerator(accelerator)
                        .build(handle)?,
                );
            }
            let go = go.build()?;
            let items = menu.items()?;
            match go_menu_position(items.iter().map(|item| item.id().as_ref())) {
                Some(position) => menu.insert(&go, position)?,
                None => menu.append(&go)?,
            }
            Ok(menu)
        })
        .on_menu_event(|handle, event| {
            if opens_location(event.id().as_ref()) {
                let _ =
                    handle.emit_to(tauri::EventTarget::webview("main"), OPEN_LOCATION_EVENT, ());
            }
        })
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn install<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn go_items_open_the_address_bar_and_nothing_else_does() {
        assert!(opens_location("shell.open-location"));
        assert!(opens_location("shell.go-to"));
        assert!(!opens_location("shell"));
        assert!(!opens_location(tauri::menu::WINDOW_SUBMENU_ID));
    }

    #[test]
    fn go_items_bind_command_l_and_command_k() {
        let accelerators: Vec<&str> = GO_ITEMS.iter().map(|(_, _, key)| *key).collect();
        assert_eq!(accelerators, ["CmdOrCtrl+L", "CmdOrCtrl+K"]);
    }

    #[test]
    fn go_menu_sits_before_window_or_last() {
        let window = tauri::menu::WINDOW_SUBMENU_ID;
        assert_eq!(
            go_menu_position(["app", "file", "edit", "view", window, "help"]),
            Some(4)
        );
        assert_eq!(go_menu_position(["app", "file"]), None);
    }

    #[test]
    fn the_shell_listens_for_the_emitted_event() {
        let shell = include_str!("../../src/native-menu.ts");
        assert!(shell.contains(&format!("\"{OPEN_LOCATION_EVENT}\"")));
    }
}
