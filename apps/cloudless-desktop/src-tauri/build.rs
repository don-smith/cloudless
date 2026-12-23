mod build_profile;

const COMMANDS: &[&str] = &[
    "installation_details",
    "list_workspaces",
    "create_workspace",
    "create_workspace_invitation",
    "join_workspace",
    "create_device_pairing_invitation",
    "claim_device_pairing",
    "pending_device_pairings",
    "approve_device_pairing",
    "decline_device_pairing",
    "complete_device_pairing",
    "current_membership",
    "principals_snapshot",
    "subscribe_principals",
    "rename_workspace_principal",
    "add_workspace_agent",
    "remove_workspace_agent",
    "remove_workspace_person",
    "remove_workspace_device",
    "rename_workspace",
    "delete_workspace",
    "package_catalog_snapshot",
    "package_subscribe_host_state",
    "package_open_mount",
    "package_close_mount",
    "package_request",
    "package_cancel_request",
    "package_open_stream",
    "package_acknowledge_events",
    "package_close_stream",
    "package_suspend",
    "package_recover",
    "package_dispose",
    "package_report_ui_fault",
    "application_update_status",
    "application_update_check",
    "application_update_restart",
    "application_update_quit",
    "package_choose_directory",
    "package_inspect_directory",
    "package_install",
    "package_reload",
    "package_remove",
    "package_write_override",
    "package_authoring_catalog",
    "package_restart",
    "app_restart",
];

fn production_release_inputs() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    const ENDPOINT: &str =
        "https://github.com/don-smith/cloudless/releases/latest/download/latest.json";
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    let production = build_profile::production_release(
        std::env::var_os("CARGO_FEATURE_PRODUCTION_RELEASE").is_some(),
        std::env::var("PROFILE").ok().as_deref(),
    );
    println!("cargo:rustc-env=CLOUDLESS_PRODUCTION_RELEASE={production}");
    if !production {
        return;
    }
    if std::env::var_os("CARGO_FEATURE_UI_ISOLATION_PROBE").is_some() {
        panic!("UI isolation probe instrumentation cannot be selected in a production release");
    }
    // Only reviewed build inputs compile into the client. Never include key/config values in errors.
    fn invalid() -> ! {
        panic!(
            "production release requires reviewed release configuration and a valid public updater key (values redacted)"
        );
    }
    let configuration: serde_json::Value = std::env::var("TAURI_CONFIG")
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_else(|| invalid());
    let updater = &configuration["plugins"]["updater"];
    let key = updater["pubkey"].as_str().unwrap_or_else(|| invalid());
    let decoded = STANDARD.decode(key.trim()).unwrap_or_else(|_| invalid());
    let decoded = std::str::from_utf8(&decoded).unwrap_or_else(|_| invalid());
    let lines: Vec<_> = decoded.lines().collect();
    if lines.len() != 2 || !lines[0].starts_with("untrusted comment: ") {
        invalid();
    }
    let packet = STANDARD.decode(lines[1]).unwrap_or_else(|_| invalid());
    if packet.len() != 42 || &packet[..2] != b"Ed" {
        invalid();
    }
    if updater["requireSignedVersion"] != true
        || updater["endpoints"] != serde_json::json!([ENDPOINT])
        || configuration["bundle"]["createUpdaterArtifacts"] != true
        || !match std::env::var("TARGET").as_deref() {
            Ok("aarch64-apple-darwin") => {
                configuration["bundle"]["macOS"]["signingIdentity"] == "-"
            }
            Ok("x86_64-unknown-linux-gnu") => {
                configuration["bundle"]["targets"] == serde_json::json!(["appimage"])
            }
            _ => false,
        }
    {
        invalid();
    }
    println!("cargo:rustc-env=CLOUDLESS_UPDATE_PUBLIC_KEY={}", key.trim());
    println!("cargo:rustc-env=CLOUDLESS_UPDATE_ENDPOINT={ENDPOINT}");
}

fn main() {
    production_release_inputs();
    let frame_runtime = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../frame-dist/package-frame-runtime.js");
    println!("cargo:rerun-if-changed={}", frame_runtime.display());
    if !frame_runtime.is_file() {
        panic!(
            "the Package UI frame runtime is missing at {}\n\
             hint: the Package UI frame runtime is built by npm. \
             Run `npm ci && npm run build` from the repository root \
             (or `npm --workspace cloudless-desktop run build:frame-runtime`) \
             before cargo builds of cloudless-desktop, or use `--exclude cloudless-desktop`.",
            frame_runtime.display()
        );
    }
    println!("cargo:rerun-if-changed=capabilities/default.json");
    let main: serde_json::Value = serde_json::from_str(include_str!("capabilities/default.json"))
        .expect("main Shell capability is JSON");
    let permissions = main["permissions"]
        .as_array()
        .expect("main Shell permissions");
    let expected = COMMANDS
        .iter()
        .map(|name| format!("allow-{}", name.replace('_', "-")))
        .collect::<std::collections::BTreeSet<_>>();
    let actual = permissions
        .iter()
        .filter_map(serde_json::Value::as_str)
        .filter(|name| name.starts_with("allow-"))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    assert_eq!(actual.len(), COMMANDS.len(), "main Shell permission count");
    assert_eq!(
        actual
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>(),
        expected,
        "main Shell permissions differ from the build registry"
    );
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo OUT_DIR"));
    std::fs::write(
        out.join("shell_command_count.rs"),
        format!(
            "const REVIEWED_SHELL_COMMAND_COUNT: usize = {};",
            COMMANDS.len()
        ),
    )
    .expect("generate reviewed Shell command count");
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS));
    if let Err(error) = tauri_build::try_build(attributes) {
        panic!(
            "failed to build Tauri application metadata: {error:#}\n\
             hint: the bundled Application Packages under target/cloudless-packages are staged by npm. \
             Run `npm ci && npm run build` from the repository root before cargo builds of cloudless-desktop, \
             or use `--exclude cloudless-desktop` for Rust-only workspace checks."
        );
    }
}
