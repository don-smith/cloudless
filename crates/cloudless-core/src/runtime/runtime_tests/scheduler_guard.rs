//! Explicit sessions refuse to run while either participant's scheduler runs.
//!
//! A background scheduler can take the slot an explicit session needs, or
//! cross it with a session of its own, so a test that drives one by hand
//! would assert an outcome that depends on timing. The guard turns that race
//! into a deterministic failure that names the rule.

use super::cluster::SyncCluster;

const PACKAGE: &str = "cloudless.test";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[should_panic(expected = "explicit sync sessions require both schedulers paused: the local")]
async fn a_record_session_refuses_a_running_local_scheduler() {
    let cluster = SyncCluster::start_paused("guard-local", &["a", "b"]).await;
    let id = cluster.node("a").create_workspace("Guard").unwrap().id();
    cluster.resume(&["a"]);
    let _ = cluster
        .node("a")
        .replicate_records_to_address_for_test(
            id,
            PACKAGE,
            cluster.address("b"),
            cluster.identity("b"),
        )
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[should_panic(expected = "explicit sync sessions require both schedulers paused: the remote")]
async fn a_record_session_refuses_a_running_remote_scheduler() {
    let cluster = SyncCluster::start_paused("guard-remote", &["a", "b"]).await;
    let id = cluster.node("a").create_workspace("Guard").unwrap().id();
    cluster.resume(&["b"]);
    let _ = cluster
        .node("a")
        .replicate_records_to_address_for_test(
            id,
            PACKAGE,
            cluster.address("b"),
            cluster.identity("b"),
        )
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[should_panic(expected = "explicit sync sessions require both schedulers paused: the local")]
async fn a_membership_session_refuses_a_running_local_scheduler() {
    let cluster = SyncCluster::start_paused("guard-membership-local", &["a", "b"]).await;
    let id = cluster.node("a").create_workspace("Guard").unwrap().id();
    cluster.resume(&["a"]);
    let _ = cluster
        .node("a")
        .membership_session_for_test(cluster.address("b"), id, cluster.identity("b"))
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[should_panic(expected = "explicit sync sessions require both schedulers paused: the remote")]
async fn a_membership_session_refuses_a_running_remote_scheduler() {
    let mut cluster = SyncCluster::start_paused("guard-membership-remote", &["a", "b"]).await;
    let id = cluster.node("a").create_workspace("Guard").unwrap().id();
    // A restarted node runs its scheduler unless it is restarted paused.
    cluster.stop("b").await;
    cluster.restart("b").await;
    let _ = cluster
        .node("a")
        .membership_session_for_test(cluster.address("b"), id, cluster.identity("b"))
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_between_paused_schedulers_runs() {
    let mut cluster = SyncCluster::start_paused("guard-paused", &["a", "b"]).await;
    let id = cluster.node("a").create_workspace("Guard").unwrap().id();
    cluster.admit("a", "b", id).await;
    cluster.stop("b").await;
    cluster.restart_paused("b").await;
    cluster
        .node("a")
        .membership_session_for_test(cluster.address("b"), id, cluster.identity("b"))
        .await
        .expect("a membership session between paused members completes");
    cluster
        .node("b")
        .replicate_records_to_address_for_test(
            id,
            PACKAGE,
            cluster.address("a"),
            cluster.identity("a"),
        )
        .await
        .expect("a record session between paused members completes");
    cluster.finish().await;
}
