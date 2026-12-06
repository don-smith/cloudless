//! The Backend through the SDK harness: no frames, a real directory, real persistence.

use std::path::Path;

use teamarness_generated_package_backend::{
    MAX_LAYOUT_PANELS, READ, UI_STATE_GET, UI_STATE_PUT, UI_STATE_TOO_LARGE, router,
};
use teamarness_package_sdk::testing::{Harness, HarnessBuilder, assert_router_matches_contract};

// Token substitution changes the literal width, so rustfmt must leave this declaration stable.
#[rustfmt::skip]
const EXPECTED_DISPLAY_NAME: &str = __PACKAGE_DISPLAY_NAME_RUST__;

const UNKNOWN: &str = "__REQUEST_NAMESPACE__.unknown";
const GREETING: &str = "Hello from __REQUEST_NAMESPACE__";

fn empty() -> serde_json::Value {
    serde_json::json!({})
}

async fn start(directory: &Path) -> Harness {
    HarnessBuilder::new(router().into_backend())
        .package_identity("__PACKAGE_IDENTITY__")
        .data_directory(directory)
        .start()
        .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn read_greets_and_counts_reads_in_the_data_directory() {
    let directory = tempfile::tempdir().unwrap();
    let mut harness = start(directory.path()).await;

    let inactive = harness.request(READ, empty()).await.unwrap_err();
    assert_eq!(inactive.code(), "package.not_active");

    harness.activate().await.unwrap();

    let first = harness.request(READ, empty()).await.unwrap();
    assert_eq!(first["message"], GREETING);
    assert_eq!(first["displayName"], EXPECTED_DISPLAY_NAME);
    assert_eq!(first["readCount"], 1);

    let second = harness.request(READ, empty()).await.unwrap();
    assert_eq!(second["readCount"], 2);

    let unknown = harness.request(UNKNOWN, empty()).await.unwrap_err();
    assert_eq!(unknown.code(), "package.unknown_operation");
    assert!(!unknown.retryable());

    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn read_count_survives_a_new_process_generation() {
    let directory = tempfile::tempdir().unwrap();
    let mut first = start(directory.path()).await;
    first.activate().await.unwrap();
    first.request(READ, empty()).await.unwrap();
    first.request(READ, empty()).await.unwrap();
    first.shutdown().await.unwrap();

    // A new process generation on the same Package Data Directory continues where it left off.
    let mut second = start(directory.path()).await;
    second.recover().await.unwrap();
    let third = second.request(READ, empty()).await.unwrap();
    assert_eq!(third["readCount"], 3);

    second.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ui_state_is_remembered_in_memory_and_never_persisted() {
    let directory = tempfile::tempdir().unwrap();
    let mut first = start(directory.path()).await;
    first.activate().await.unwrap();

    let empty_state = first.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(empty_state, serde_json::json!({ "state": null }));

    let state = serde_json::json!({
        "layout": { "items": { "width": 300, "collapsed": true } }
    });
    let stored = first
        .request(UI_STATE_PUT, serde_json::json!({ "state": state }))
        .await
        .unwrap();
    assert_eq!(stored, empty());
    let remembered = first.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(remembered["state"], state);

    let unknown_field = first
        .request(
            UI_STATE_PUT,
            serde_json::json!({ "state": { "layout": {}, "other": 1 } }),
        )
        .await
        .unwrap_err();
    assert_eq!(unknown_field.code(), "package.invalid_payload");

    let too_many: serde_json::Map<String, serde_json::Value> = (0..=MAX_LAYOUT_PANELS)
        .map(|index| {
            (
                format!("panel-{index}"),
                serde_json::json!({ "width": 200, "collapsed": false }),
            )
        })
        .collect();
    let refused = first
        .request(
            UI_STATE_PUT,
            serde_json::json!({ "state": { "layout": too_many } }),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.code(), UI_STATE_TOO_LARGE);
    assert!(!refused.retryable());
    let unchanged = first.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(unchanged["state"], state);
    first.shutdown().await.unwrap();

    // A new process generation starts from the UI's defaults: nothing was written to disk.
    let mut second = start(directory.path()).await;
    second.recover().await.unwrap();
    let fresh = second.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(fresh, serde_json::json!({ "state": null }));
    second.shutdown().await.unwrap();
}

#[test]
fn router_matches_the_ui_contract() {
    assert_router_matches_contract(
        &router().operations(),
        include_str!("../../ui-contract.json"),
    );
}
