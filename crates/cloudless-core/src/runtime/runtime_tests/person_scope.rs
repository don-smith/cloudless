//! ADR 0063: local Person scopes through the real Core Runtime and SQLite.

use std::time::Duration;

use super::cluster::SyncCluster;
use crate::{PersonScopeId, SynchronizationError as Error};

const PACKAGE: &str = "team.cloudless.scope-fixture";
const TOKEN: &str = "abababababababababababababababab";
const OTHER_TOKEN: &str = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test]
async fn person_scope_offline_creation_is_idempotent_after_reopen() {
    let mut cluster =
        SyncCluster::start_paused("offline-person-scope", &["creator", "owner", "sibling"]).await;
    let workspace = cluster
        .node("creator")
        .create_workspace("Scopes")
        .unwrap()
        .id();
    cluster.admit("creator", "owner", workspace).await;
    let offer = cluster
        .node("owner")
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    cluster
        .node("sibling")
        .link_device(&offer, "Sibling")
        .await
        .unwrap();
    cluster.stop("creator").await;
    cluster.stop("sibling").await;

    let owner = cluster.node("owner");
    let scope = owner
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let rendered = scope.to_string();
    assert_eq!(rendered.len(), 64);
    assert_eq!(rendered.parse::<PersonScopeId>().unwrap(), scope);
    assert!("A0".repeat(32).parse::<PersonScopeId>().is_err());
    assert_eq!(
        owner.create_person_scope(workspace, PACKAGE, &TOKEN.to_uppercase()),
        Err(Error::InvalidInput)
    );
    let record = owner
        .append_person_record(workspace, PACKAGE, scope, "test", b"offline")
        .unwrap();
    let mut replay = owner
        .subscribe_person_records(workspace, PACKAGE, scope, None)
        .unwrap();
    let page = replay.next_page(1).unwrap();
    assert_eq!(page.events[0].record().record_id(), record.record_id());
    let cursor = replay.cursor().unwrap();
    cluster.stop("owner").await;
    cluster.restart_paused("owner").await;
    let owner = cluster.node("owner");
    assert_eq!(
        owner
            .create_person_scope(workspace, PACKAGE, TOKEN)
            .unwrap(),
        scope
    );
    assert_eq!(
        owner
            .append_person_record(workspace, PACKAGE, scope, "test", b"offline")
            .unwrap(),
        record
    );
    assert!(
        owner
            .subscribe_person_records(workspace, PACKAGE, scope, Some(cursor))
            .unwrap()
            .next_page(1)
            .unwrap()
            .events
            .is_empty()
    );
    assert_eq!(
        owner
            .open_person_records(
                workspace,
                PACKAGE,
                scope,
                &[record.sealed_record().to_vec()]
            )
            .unwrap()[0]
            .canonical(),
        b"offline"
    );
    assert_eq!(
        owner
            .append_record(workspace, PACKAGE, "test", b"offline")
            .unwrap_err(),
        Error::ContentKeyUnavailable
    );
    cluster.stop("owner").await;
    cluster.restart_paused("sibling").await;
    assert_ne!(
        cluster
            .node("sibling")
            .create_person_scope(workspace, PACKAGE, TOKEN)
            .unwrap(),
        scope
    );
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.PKG-R10, TEAM.SYS.TRANS-R07 (ADR 0063).
#[tokio::test]
async fn person_scope_replay_and_open_are_scope_bound() {
    let cluster =
        SyncCluster::start_paused("person-record-scope-binding", &["owner", "peer"]).await;
    let owner = cluster.node("owner");
    let workspace = owner.create_workspace("Scopes").unwrap().id();
    cluster.admit("owner", "peer", workspace).await;
    let a = owner
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let b = owner
        .create_person_scope(workspace, PACKAGE, OTHER_TOKEN)
        .unwrap();
    let mut a_replay = owner
        .subscribe_person_records(workspace, PACKAGE, a, None)
        .unwrap();
    let empty = a_replay.next_page(1).unwrap();
    assert!(empty.events.is_empty());
    assert!(empty.initial_replay.unwrap().gap_free);
    let a_record = owner
        .append_person_record(workspace, PACKAGE, a, "test", b"identical")
        .unwrap();
    let b_record = owner
        .append_person_record(workspace, PACKAGE, b, "test", b"identical")
        .unwrap();
    let legacy = owner
        .append_record(workspace, PACKAGE, "test", b"identical")
        .unwrap();
    assert_ne!(a_record.record_id(), b_record.record_id());
    assert_ne!(a_record.record_id(), legacy.record_id());
    assert_ne!(a_record.signature(), b_record.signature());
    assert_eq!(a_replay.next_page(2).unwrap().events[0].record(), &a_record);
    assert_eq!(
        owner
            .subscribe_person_records(workspace, PACKAGE, b, None)
            .unwrap()
            .next_page(2)
            .unwrap()
            .events[0]
            .record(),
        &b_record
    );
    assert_eq!(
        owner
            .subscribe_person_records(workspace, PACKAGE, b, a_replay.cursor())
            .unwrap_err(),
        Error::CursorScopeMismatch
    );
    assert_eq!(
        owner.open_person_records(workspace, PACKAGE, b, &[a_record.sealed_record().to_vec()]),
        Err(Error::WrongScope)
    );
    assert_eq!(
        owner.open_records(workspace, PACKAGE, &[a_record.sealed_record().to_vec()]),
        Err(Error::WrongScope)
    );
    assert_eq!(
        owner.open_person_records(workspace, PACKAGE, a, &[legacy.sealed_record().to_vec()]),
        Err(Error::WrongScope)
    );
    owner
        .replicate_records_to_address_for_test(
            workspace,
            PACKAGE,
            cluster.address("peer"),
            cluster.identity("peer"),
        )
        .await
        .unwrap();
    assert_eq!(
        cluster.record_ids("peer", workspace, PACKAGE),
        [legacy.record_id()].into()
    );
    owner
        .revoke_member(workspace, cluster.identity("peer"))
        .unwrap();
    owner.delete_workspace(workspace).unwrap();
    assert_eq!(
        a_replay.next_page(1).unwrap_err(),
        Error::PersonScopeUnavailable
    );
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.PKG-R10, TEAM.SYS.TRANS-R06 (ADR 0063).
#[tokio::test]
async fn person_scope_local_authority_rejects_other_principals() {
    let cluster = SyncCluster::start_paused(
        "person-scope-authority",
        &["creator", "owner", "sibling", "outsider"],
    )
    .await;
    let creator = cluster.node("creator");
    let owner = cluster.node("owner");
    let workspace = creator.create_workspace("Scopes").unwrap().id();
    cluster.admit("creator", "owner", workspace).await;
    let offer = owner
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    let sibling = cluster.node("sibling");
    sibling.link_device(&offer, "Sibling").await.unwrap();
    let scope = sibling
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let unknown: PersonScopeId = "ab".repeat(32).parse().unwrap();
    let assert_unavailable = |runtime: &crate::CoreRuntime, workspace, package, scope| {
        assert_eq!(
            runtime
                .subscribe_person_records(workspace, package, scope, None)
                .unwrap_err(),
            Error::PersonScopeUnavailable
        );
        assert_eq!(
            runtime
                .append_person_record(workspace, package, scope, "test", b"refused")
                .unwrap_err(),
            Error::PersonScopeUnavailable
        );
        assert_eq!(
            runtime
                .open_person_records(workspace, package, scope, &[vec![1]])
                .unwrap_err(),
            Error::PersonScopeUnavailable
        );
    };
    assert_unavailable(creator, workspace, PACKAGE, scope);
    assert_unavailable(creator, workspace, PACKAGE, unknown);
    assert_unavailable(sibling, workspace, PACKAGE, unknown);
    assert_unavailable(sibling, workspace, "team.cloudless.other-package", scope);
    let other_workspace = sibling.create_workspace("Other Workspace").unwrap().id();
    assert_unavailable(sibling, other_workspace, PACKAGE, scope);
    assert_eq!(
        cluster
            .node("outsider")
            .create_person_scope(workspace, PACKAGE, TOKEN),
        Err(Error::PersonScopeUnavailable)
    );

    for bytes in [b"one", b"two"] {
        sibling
            .append_person_record(workspace, PACKAGE, scope, "test", bytes)
            .unwrap();
    }
    let mut replay = sibling
        .subscribe_person_records(workspace, PACKAGE, scope, None)
        .unwrap();
    assert!(replay.next_event_timeout(Duration::ZERO).unwrap().is_some());
    owner
        .remove_device(workspace, sibling.public_identity())
        .unwrap();
    cluster
        .replicate_membership("owner", "sibling", workspace)
        .await;
    assert_unavailable(sibling, workspace, PACKAGE, scope);
    assert_eq!(
        replay.next_event_timeout(Duration::ZERO).unwrap_err(),
        Error::PersonScopeUnavailable
    );
    assert_eq!(
        replay.next_page(1).unwrap_err(),
        Error::PersonScopeUnavailable
    );
    assert_eq!(
        replay.availability().unwrap_err(),
        Error::PersonScopeUnavailable
    );
    assert_eq!(
        sibling.create_person_scope(workspace, PACKAGE, TOKEN),
        Err(Error::PersonScopeUnavailable)
    );
    assert_eq!(
        sibling.create_person_scope(workspace, PACKAGE, OTHER_TOKEN),
        Err(Error::PersonScopeUnavailable)
    );
    cluster.finish().await;
}
