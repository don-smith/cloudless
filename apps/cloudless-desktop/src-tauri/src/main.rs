// A release build on Windows is a window application, not a console one.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

fn main() {
    cloudless_desktop::run();
}
