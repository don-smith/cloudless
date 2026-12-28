//! The neutral Personal Package crosses the real Host, SDK, Runtime, and Iroh routes.
#[path = "support/headless.rs"]
mod headless;

use cloudless_core::{CoreRuntime, WorkspaceId};
use cloudless_package_host::{InstallPersonal, PackageHostCommand, ReconcileWorkspaces};
use headless::*;
use serde_json::{Value, json};
use std::path::Path;

const FIXTURE: &str = "org.independent.person-scope-proof";
const UNAVAILABLE: &str = "capability_unavailable";

async fn install(node: &Desktop, fixture: &Path) {
    node.host
        .execute(PackageHostCommand::ReconcileWorkspaces(
            ReconcileWorkspaces {},
        ))
        .await
        .unwrap();
    node.host
        .execute(PackageHostCommand::InstallPersonal(InstallPersonal {
            directory: fixture.to_owned(),
            expected_identity: FIXTURE.parse().unwrap(),
            accepted_risks: vec!["filesystem".into(), "network".into(), "process".into()],
        }))
        .await
        .unwrap();
}

fn connect(a: &CoreRuntime, b: &CoreRuntime) {
    a.remember_loopback_peer_for_tests(b);
    b.remember_loopback_peer_for_tests(a);
}

async fn link(issuer: &Desktop, fresh: &Desktop, workspace: WorkspaceId) {
    connect(&issuer.core, &fresh.core);
    let invitation = issuer
        .core
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    assert_eq!(
        fresh
            .core
            .link_device(&invitation, "Sibling")
            .await
            .unwrap()
            .workspace
            .id(),
        workspace
    );
}

async fn request(node: &Desktop, workspace: &str, operation: &str, payload: Value) -> Value {
    node.request(workspace, FIXTURE, operation, payload).await
}

async fn wait(node: &Desktop, workspace: &str, operation: &str, payload: Value, expected: Value) {
    wait_desktop(node, workspace, FIXTURE, operation, payload, |actual| {
        *actual == expected
    })
    .await;
}

async fn create(node: &Desktop, ws: &str, token: &str) -> Value {
    let result = request(node, ws, "proof.create", json!({"creationToken":token})).await;
    assert!(result["scopeId"].is_string(), "fixture must commit a scope");
    result["scopeId"].clone()
}

async fn append(node: &Desktop, ws: &str, scope: &Value, text: &str) -> Value {
    let input = if scope.is_null() {
        json!({"text":text})
    } else {
        json!({"scopeId":scope,"text":text})
    };
    let result = request(node, ws, "proof.append", input).await;
    assert!(
        result["recordId"].is_string(),
        "fixture must commit a record"
    );
    result["recordId"].clone()
}

// Verifies: TEAM.SYS.PKG-R10, TEAM.SYS.PKG-R25, TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R08, TEAM.SYS.TRANS-R09
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn person_scope_flow_through_personal_package_and_real_host() {
    no_external_configuration();
    let root = fixture_root();
    let app = stage(root.path());
    let fixture = root.path().join("fixture");
    let output = tokio::process::Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .arg("scripts/prepare-person-scope-fixture.mjs")
        .arg(&fixture)
        .arg(env!("CARGO_BIN_EXE_person-scope-fixture"))
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "fixture preparation: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let manager_path = root.path().join("manager");
    let a_path = root.path().join("a");
    let manager = Desktop::open(&app, &manager_path).await;
    let a = Desktop::open(&app, &a_path).await;
    let b = Desktop::open(&app, &root.path().join("b")).await;
    let workspace = manager
        .core
        .create_workspace("Personal proof")
        .unwrap()
        .id();
    let ws = &workspace.to_string();
    connect(&manager.core, &a.core);
    let offer = manager
        .core
        .create_workspace_invitation(workspace)
        .await
        .unwrap();
    a.core
        .join_workspace_with_person_name(&offer, "Different Person")
        .await
        .unwrap();
    link(&a, &b, workspace).await;
    for node in [&manager, &a, &b] {
        install(node, &fixture).await;
    }
    let workspace_row = append(&manager, ws, &Value::Null, "legacy before").await;
    wait(
        &a,
        ws,
        "proof.replay",
        json!({}),
        json!({"records":[{"recordId":workspace_row,"text":"legacy before"}]}),
    )
    .await;
    manager.stop().await;
    a.core.pause_sync_scheduler_for_tests(true);
    b.core.pause_sync_scheduler_for_tests(true);
    let token = "42".repeat(16);
    let first = create(&a, ws, &token).await;
    let second = create(&b, ws, &token).await;
    assert_ne!(first, second);
    let first_row = append(&a, ws, &first, "identical payload").await;
    let second_row = append(&b, ws, &second, "identical payload").await;
    assert_ne!(first_row, second_row);
    assert_eq!(
        request(&a, ws, "proof.list", json!({})).await,
        json!({"scopes":[{"scopeId":first}]})
    );
    assert_eq!(
        request(&b, ws, "proof.list", json!({})).await,
        json!({"scopes":[{"scopeId":second}]})
    );
    let blob = request(
        &a,
        ws,
        "proof.put",
        json!({"scopeId":first,"text":"retained sample"}),
    )
    .await["blob"]
        .clone();
    assert!(blob["blobId"].is_string());
    let reference = request(
        &a,
        ws,
        "proof.append",
        json!({"scopeId":first,"text":"blob reference","blob":blob}),
    )
    .await;
    let first_history = json!({"records":[{"recordId":first_row,"text":"identical payload"},{"recordId":reference["recordId"],"text":"blob reference","blob":blob}]});
    let cross = request(&a, ws, "proof.read", json!({"blob":blob})).await;
    assert_eq!(cross, json!({"error":UNAVAILABLE}));
    assert_eq!(
        request(&a, ws, "proof.view", json!({"blob":blob})).await,
        json!({"error":UNAVAILABLE})
    );
    a.stop().await;

    let a = Desktop::open(&app, &a_path).await;
    connect(&a.core, &b.core);
    b.core.pause_sync_scheduler_for_tests(false);
    assert_eq!(create(&a, ws, &token).await, first);
    let fresh = Desktop::open(&app, &root.path().join("fresh")).await;
    link(&a, &fresh, workspace).await;
    connect(&b.core, &fresh.core);
    install(&fresh, &fixture).await;
    assert_eq!(
        request(&fresh, ws, "proof.list", json!({})).await,
        json!({"scopes":[]})
    );
    assert_eq!(
        request(&fresh, ws, "proof.discover", json!({})).await,
        json!({"changed":true})
    );
    let mut known = [first.clone(), second.clone()];
    known.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
    wait(
        &fresh,
        ws,
        "proof.list",
        json!({}),
        json!({"scopes":known.map(|id|json!({"scopeId":id}))}),
    )
    .await;
    let replayed = wait_desktop(
        &fresh,
        ws,
        FIXTURE,
        "proof.replay",
        json!({"scopeId":first}),
        |actual| *actual == first_history,
    )
    .await;
    let blob = replayed["records"][1]["blob"].clone();
    wait(
        &fresh,
        ws,
        "proof.replay",
        json!({"scopeId":second}),
        json!({"records":[{"recordId":second_row,"text":"identical payload"}]}),
    )
    .await;
    assert_eq!(
        request(
            &fresh,
            ws,
            "proof.retain",
            json!({"scopeId":first,"blob":blob})
        )
        .await,
        json!({})
    );
    wait(
        &fresh,
        ws,
        "proof.read",
        json!({"scopeId":first,"blob":blob,"offset":9,"maxBytes":6}),
        json!({"text":"sample"}),
    )
    .await;
    assert_eq!(
        request(
            &fresh,
            ws,
            "proof.read",
            json!({"scopeId":second,"blob":blob})
        )
        .await,
        json!({"error":UNAVAILABLE})
    );

    let manager = Desktop::open(&app, &manager_path).await;
    connect(&manager.core, &a.core);
    connect(&manager.core, &fresh.core);
    connect(&manager.core, &b.core);
    let manager_scope = create(&manager, ws, &token).await;
    assert_eq!(
        request(&manager, ws, "proof.discover", json!({})).await,
        json!({"changed":true})
    );
    assert_eq!(
        request(&manager, ws, "proof.list", json!({})).await,
        json!({"scopes":[{"scopeId":manager_scope}]})
    );
    for scope in [first.clone(), json!("00".repeat(32))] {
        assert_eq!(
            request(&manager, ws, "proof.replay", json!({"scopeId":scope})).await,
            json!({"error":UNAVAILABLE})
        );
        assert_eq!(
            request(
                &manager,
                ws,
                "proof.read",
                json!({"scopeId":scope,"blob":blob})
            )
            .await,
            json!({"error":UNAVAILABLE})
        );
    }
    let legacy_row = append(&fresh, ws, &Value::Null, "legacy after").await;
    wait_desktop(&manager, ws, FIXTURE, "proof.replay", json!({}), |result| {
        result["records"].as_array().is_some_and(|rows| {
            rows.len() == 2 && rows.iter().any(|row| row["recordId"] == legacy_row)
        })
    })
    .await;

    assert_eq!(
        request(&b, ws, "proof.discover", json!({})).await,
        json!({"changed":true})
    );
    wait(
        &b,
        ws,
        "proof.replay",
        json!({"scopeId":first}),
        first_history.clone(),
    )
    .await;
    let removed = b.core.public_identity();
    let applied = a.core.remove_device(workspace, removed).unwrap();
    assert_eq!(
        a.core.membership_snapshot(workspace).unwrap().version(),
        applied.version()
    );
    assert!(
        !a.core
            .membership_snapshot(workspace)
            .unwrap()
            .members()
            .iter()
            .any(|member| member.identity() == removed)
    );
    // Write new data into the scope B already knew while a current sibling can still catch up.
    let later_scope = create(&a, ws, &"43".repeat(16)).await;
    let later_blob = request(
        &a,
        ws,
        "proof.put",
        json!({"scopeId":first,"text":"later blob"}),
    )
    .await["blob"]
        .clone();
    let later = request(
        &a,
        ws,
        "proof.append",
        json!({"scopeId":first,"text":"after removal","blob":later_blob}),
    )
    .await;
    assert!(later["recordId"].is_string());
    let replayed = wait_desktop(
        &fresh,
        ws,
        FIXTURE,
        "proof.replay",
        json!({"scopeId":first}),
        |value| {
            value["records"]
                .as_array()
                .is_some_and(|rows| rows.len() == 3 && rows[2]["recordId"] == later["recordId"])
        },
    )
    .await;
    let later_blob = &replayed["records"][2]["blob"];
    assert_eq!(
        request(
            &fresh,
            ws,
            "proof.retain",
            json!({"scopeId":first,"blob":later_blob})
        )
        .await,
        json!({})
    );
    wait(
        &fresh,
        ws,
        "proof.read",
        json!({"scopeId":first,"blob":later_blob}),
        json!({"text":"later blob"}),
    )
    .await;
    for (operation, input, permitted_stale) in [
        (
            "proof.replay",
            json!({"scopeId":first}),
            Some(first_history),
        ),
        (
            "proof.read",
            json!({"scopeId":first,"blob":later_blob}),
            None,
        ),
        ("proof.replay", json!({"scopeId":later_scope}), None),
    ] {
        match b.try_request(ws, FIXTURE, operation, input).await {
            Ok(observed) => assert!(
                observed == json!({"error":UNAVAILABLE}) || Some(observed) == permitted_stale
            ),
            Err(error) => {
                assert!(
                    !b.core
                        .membership_snapshot(workspace)
                        .unwrap()
                        .members()
                        .iter()
                        .any(|member| member.identity() == removed)
                );
                assert!(
                    matches!(
                        error.as_str(),
                        "Disposed" | "NotRegistered" | "InvalidLifecycleState"
                    ),
                    "unexpected Host refusal: {error}"
                );
            }
        }
    }
    for node in [fresh, b, a, manager] {
        node.stop().await;
    }
}
