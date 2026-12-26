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

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test]
async fn person_scope_catalog_and_history_survive_restart() {
    use super::cluster::DEFAULT_DEADLINE;

    let mut cluster = SyncCluster::start_paused(
        "person-scope-catalog-restart",
        &["creator", "owner", "sibling"],
    )
    .await;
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
    let scopes = (0..17)
        .map(|index| {
            let scope = owner
                .create_person_scope(workspace, PACKAGE, &format!("{index:032x}"))
                .unwrap();
            let record = owner
                .append_person_record(workspace, PACKAGE, scope, "test", b"older")
                .unwrap();
            (scope, record.record_id())
        })
        .collect::<Vec<_>>();
    cluster.restart_paused("sibling").await;
    let sibling = cluster.node("sibling");
    assert!(
        sibling
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0
            .is_empty()
    );
    let sibling_scope = sibling
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let sibling_record = sibling
        .append_person_record(workspace, PACKAGE, sibling_scope, "test", b"independent")
        .unwrap();
    drop(sibling.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    drop(
        cluster
            .node("owner")
            .subscribe_person_scopes(workspace, PACKAGE)
            .unwrap(),
    );
    assert!(
        catalog_page(&cluster, "sibling", "owner", workspace)
            .await
            .unwrap()
    );
    let mut expected = scopes.iter().map(|(scope, _)| *scope).collect::<Vec<_>>();
    expected.sort_unstable();
    let mut first_page = expected[..16].to_vec();
    first_page.push(sibling_scope);
    first_page.sort_unstable();
    assert_eq!(
        sibling
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0,
        first_page
    );
    let key = catalog_key(sibling, workspace);
    let peer = cluster.identity("owner");
    let cursor = |runtime: &crate::CoreRuntime| {
        let state = runtime.state.lock().unwrap();
        crate::synchronization::person_catalog::progress(&state.connection, &key, peer)
            .unwrap()
            .0
    };
    assert_eq!(cursor(sibling), Some(expected[15]));
    cluster.stop("sibling").await;
    cluster.stop("owner").await;
    cluster.restart_paused("sibling").await;
    {
        let sibling = cluster.node("sibling");
        let state = sibling.state.lock().unwrap();
        let (after, _) = crate::synchronization::person_catalog::progress(
            &state.connection,
            &key,
            cluster.identity("owner"),
        )
        .unwrap();
        assert_eq!(
            after,
            Some(expected[15]),
            "restart recovers the first page continuation"
        );
    }
    cluster.resume(&["sibling"]);
    cluster.restart("owner").await;
    cluster
        .observe_until(
            "the durable catalog passes one page and replays exact history",
            DEFAULT_DEADLINE,
            |c| {
                let contains = |node: &str, scope, record| {
                    c.node(node)
                        .subscribe_person_records(workspace, PACKAGE, scope, None)
                        .and_then(|mut replay| replay.next_page(1))
                        .is_ok_and(|page| {
                            page.events
                                .first()
                                .is_some_and(|event| event.record_id() == record)
                        })
                };
                scopes
                    .iter()
                    .all(|&(scope, record)| contains("sibling", scope, record))
                    && contains("owner", sibling_scope, sibling_record.record_id())
            },
        )
        .await;
    let (ids, next) = cluster
        .node("sibling")
        .list_person_scopes(workspace, PACKAGE, None)
        .unwrap();
    assert_eq!(ids.len(), 18);
    assert!(next.is_none());
    cluster.finish().await;
}

fn catalog_key(
    runtime: &crate::CoreRuntime,
    workspace: crate::WorkspaceId,
) -> crate::synchronization::person_catalog::CatalogKey {
    use crate::synchronization::{person_catalog::CatalogKey, person_scope::LocalPersonAuthority};
    let state = runtime.state.lock().unwrap();
    let authority = LocalPersonAuthority::resolve(
        state.memberships.get(&workspace),
        workspace,
        runtime.public_identity(),
    )
    .unwrap();
    CatalogKey::new(workspace, PACKAGE, authority.owner)
}

async fn catalog_page(
    cluster: &SyncCluster,
    from: &str,
    to: &str,
    workspace: crate::WorkspaceId,
) -> Result<bool, crate::synchronization::LogSessionError> {
    use crate::synchronization::{client, person_catalog};
    let runtime = cluster.node(from);
    let peer = cluster.identity(to);
    runtime.assert_explicit_session_allowed_for_test(peer);
    let key = catalog_key(runtime, workspace);
    let (after, generation) = {
        let state = runtime.state.lock().unwrap();
        let (after, consumed) = person_catalog::progress(&state.connection, &key, peer).unwrap();
        (after, consumed + 1)
    };
    client::send_person_catalog(
        &runtime.network,
        &runtime.sync_services,
        cluster.address(to),
        key,
        after,
        generation,
        peer,
    )
    .await
}

async fn replicate_person(
    cluster: &SyncCluster,
    from: &str,
    to: &str,
    workspace: crate::WorkspaceId,
    scope: PersonScopeId,
) -> Result<crate::synchronization::ExchangeReport, crate::synchronization::LogSessionError> {
    let runtime = cluster.node(from);
    let peer = cluster.identity(to);
    runtime.assert_explicit_session_allowed_for_test(peer);
    crate::synchronization::client::send_person_records(
        &runtime.network,
        &runtime.sync_services,
        cluster.address(to),
        workspace,
        PACKAGE.to_owned(),
        scope,
        peer,
    )
    .await
}

async fn link(cluster: &SyncCluster, owner: &str, sibling: &str, workspace: crate::WorkspaceId) {
    let offer = cluster
        .node(owner)
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    cluster
        .node(sibling)
        .link_device(&offer, "Sibling")
        .await
        .unwrap();
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test]
async fn person_scope_owner_can_forward_a_removed_origin() {
    let mut cluster = SyncCluster::start_paused(
        "forward-old-person-origin",
        &["manager", "origin", "holder", "fresh"],
    )
    .await;
    let workspace = cluster
        .node("manager")
        .create_workspace("Scope history")
        .unwrap()
        .id();
    cluster.admit("manager", "origin", workspace).await;
    link(&cluster, "origin", "holder", workspace).await;
    cluster.stop("manager").await;
    let origin = cluster.node("origin");
    let scope = origin
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let old = origin
        .append_person_record(workspace, PACKAGE, scope, "test", b"from the old device")
        .unwrap();
    drop(
        cluster
            .node("holder")
            .subscribe_person_scopes(workspace, PACKAGE)
            .unwrap(),
    );
    assert!(
        !catalog_page(&cluster, "holder", "origin", workspace)
            .await
            .unwrap()
    );
    replicate_person(&cluster, "holder", "origin", workspace, scope)
        .await
        .unwrap();
    cluster
        .node("holder")
        .remove_device(workspace, cluster.identity("origin"))
        .unwrap();
    assert!(
        !cluster
            .members("holder", workspace)
            .contains(&cluster.identity("origin"))
    );
    cluster.stop("origin").await;
    cluster.stop("holder").await;
    cluster.restart_paused("holder").await;
    link(&cluster, "holder", "fresh", workspace).await;
    let fresh = cluster.node("fresh");
    drop(fresh.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "fresh", "holder", workspace)
            .await
            .unwrap()
    );
    assert_eq!(
        fresh
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0,
        [scope]
    );
    assert_eq!(
        fresh
            .subscribe_person_records(workspace, PACKAGE, scope, None)
            .unwrap()
            .availability()
            .unwrap()
            .availability,
        crate::SyncAvailability::WaitingForHistoryAccess
    );
    replicate_person(&cluster, "fresh", "holder", workspace, scope)
        .await
        .unwrap();
    assert_eq!(
        fresh
            .subscribe_person_records(workspace, PACKAGE, scope, None)
            .unwrap()
            .next_page(1)
            .unwrap()
            .events[0]
            .record(),
        &old
    );
    cluster.finish().await;
}

async fn raw_opening(
    cluster: &SyncCluster,
    from: &str,
    to: &str,
    opening: crate::synchronization::frames::LogSyncWire,
) -> (
    iroh::endpoint::Connection,
    crate::synchronization::frames::FrameReader,
    iroh::endpoint::SendStream,
) {
    use crate::synchronization::{
        frames::{self, FramePhase},
        limits::SessionLimits,
        network_handler::PERSON_RECORDS_ALPN,
    };
    let runtime = cluster.node(from);
    runtime.assert_explicit_session_allowed_for_test(cluster.identity(to));
    let connection = runtime
        .transport
        .endpoint()
        .connect(cluster.address(to), PERSON_RECORDS_ALPN)
        .await
        .unwrap();
    let (mut send, receive) = connection.open_bi().await.unwrap();
    let reader = frames::FrameReader::spawn(receive, SessionLimits::CURRENT);
    reader.set_phase(FramePhase::Handshake);
    send.write_all(&frames::encode_frame(&opening, SessionLimits::CURRENT).unwrap())
        .await
        .unwrap();
    (connection, reader, send)
}

fn person_hello(
    workspace: crate::WorkspaceId,
    scope: PersonScopeId,
) -> crate::synchronization::frames::LogSyncWire {
    crate::synchronization::frames::LogSyncWire::PersonHello {
        workspace: *workspace.as_bytes(),
        package: PACKAGE.to_owned(),
        scope,
        membership_version: [0; 32],
        content_key_id: None,
    }
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.PKG-R10 (ADR 0063).
#[tokio::test]
async fn person_scope_refuses_non_owner_without_disclosing_metadata() {
    use crate::synchronization::frames::LogSyncWire;
    let cluster = SyncCluster::start_paused(
        "person-scope-private-wire",
        &["manager", "owner", "sibling", "member", "outsider"],
    )
    .await;
    let workspace = cluster
        .node("manager")
        .create_workspace("Private")
        .unwrap()
        .id();
    cluster.admit("manager", "owner", workspace).await;
    cluster.admit("manager", "member", workspace).await;
    cluster
        .replicate_membership("manager", "owner", workspace)
        .await;
    link(&cluster, "owner", "sibling", workspace).await;
    let owner = cluster.node("owner");
    let scope = owner
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    owner
        .append_person_record(workspace, PACKAGE, scope, "test", b"Person only")
        .unwrap();
    let unknown: PersonScopeId = "ff".repeat(32).parse().unwrap();
    for peer in ["manager", "member", "outsider"] {
        for opening in [
            person_hello(workspace, scope),
            person_hello(workspace, unknown),
            LogSyncWire::CatalogHello {
                workspace: *workspace.as_bytes(),
                package: PACKAGE.to_owned(),
                after: None,
            },
            LogSyncWire::CatalogHello {
                workspace: *workspace.as_bytes(),
                package: "missing.package".to_owned(),
                after: None,
            },
        ] {
            let (connection, mut reader, _send) =
                raw_opening(&cluster, peer, "owner", opening).await;
            if let Ok(frame) = tokio::time::timeout(Duration::from_secs(5), reader.next_wire())
                .await
                .unwrap()
            {
                assert!(matches!(frame, LogSyncWire::Refused { reason: 1 }));
                assert!(
                    reader.next_wire().await.is_err(),
                    "refusal carries no private frames"
                );
            }
            let close = tokio::time::timeout(Duration::from_secs(5), connection.closed())
                .await
                .unwrap();
            assert!(
                matches!(close, iroh::endpoint::ConnectionError::ApplicationClosed(close) if close.error_code.into_inner() == 5 && close.reason.as_ref() == b"not authorized")
            );
        }
    }
    // The same ALPN, same opening, and real peer authentication deliver a grant
    // to the sibling, not simply a refusal to every client.
    let (connection, mut reader, _send) =
        raw_opening(&cluster, "sibling", "owner", person_hello(workspace, scope)).await;
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(5), reader.next_wire())
            .await
            .unwrap()
            .unwrap(),
        LogSyncWire::Welcome {
            protection: Some(_),
            content_key_id: Some(_),
            ..
        }
    ));
    connection.close(0_u32.into(), b"done");
    cluster.pause(&["owner", "sibling"]).await;
    let sibling = cluster.node("sibling");
    drop(sibling.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "sibling", "owner", workspace)
            .await
            .unwrap()
    );
    replicate_person(&cluster, "sibling", "owner", workspace, scope)
        .await
        .unwrap();
    let record = cluster
        .node("manager")
        .append_record(workspace, PACKAGE, "test", b"Workspace only")
        .unwrap();
    cluster
        .node("manager")
        .replicate_records_to_address_for_test(
            workspace,
            PACKAGE,
            cluster.address("owner"),
            cluster.identity("owner"),
        )
        .await
        .unwrap();
    owner
        .replicate_records_to_address_for_test(
            workspace,
            PACKAGE,
            cluster.address("sibling"),
            cluster.identity("sibling"),
        )
        .await
        .unwrap();
    assert_eq!(
        cluster.record_ids("sibling", workspace, PACKAGE),
        [record.record_id()].into()
    );
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R07 (ADR 0063).
#[tokio::test]
async fn person_scope_revocation_fences_prepared_record_disclosures() {
    use crate::synchronization::peer_sessions::person_fence_for_test::Boundary;
    for boundary in [
        Boundary::Catalog,
        Boundary::ApplyCatalog,
        Boundary::Grant,
        Boundary::ApplyGrant,
        Boundary::KeyId,
        Boundary::Heights,
        Boundary::Record,
        Boundary::ApplyRecord,
    ] {
        let cluster =
            SyncCluster::start_paused("person-scope-fence", &["survivor", "removed"]).await;
        let survivor = cluster.node("survivor");
        let removed = cluster.node("removed");
        let workspace = survivor.create_workspace("Fence").unwrap().id();
        link(&cluster, "survivor", "removed", workspace).await;
        let importing = matches!(boundary, Boundary::ApplyGrant | Boundary::ApplyCatalog);
        let (dialler, acceptor) =
            if importing || matches!(boundary, Boundary::KeyId | Boundary::Grant) {
                ("survivor", "removed")
            } else {
                ("removed", "survivor")
            };
        let origin = if importing { removed } else { survivor };
        let recipient = if importing { survivor } else { removed };
        let scope = origin
            .create_person_scope(workspace, PACKAGE, TOKEN)
            .unwrap();
        drop(
            recipient
                .subscribe_person_scopes(workspace, PACKAGE)
                .unwrap(),
        );
        let catalog_session = matches!(boundary, Boundary::Catalog | Boundary::ApplyCatalog);
        if !catalog_session {
            let (reader, writer) = if importing {
                ("survivor", "removed")
            } else {
                ("removed", "survivor")
            };
            assert!(
                !catalog_page(&cluster, reader, writer, workspace)
                    .await
                    .unwrap()
            );
        }
        if matches!(
            boundary,
            Boundary::Heights | Boundary::Record | Boundary::ApplyRecord
        ) {
            replicate_person(&cluster, "removed", "survivor", workspace, scope)
                .await
                .unwrap();
        }
        let author = if importing || boundary == Boundary::ApplyRecord {
            removed
        } else {
            survivor
        };
        let pending = author
            .append_person_record(workspace, PACKAGE, scope, "test", b"in flight")
            .unwrap();
        let gate = survivor
            .sync_services
            .sessions
            .hold_person_boundary_for_test(boundary);
        let session = async {
            if catalog_session {
                catalog_page(&cluster, dialler, acceptor, workspace)
                    .await
                    .map(|_| ())
            } else {
                replicate_person(&cluster, dialler, acceptor, workspace, scope)
                    .await
                    .map(|_| ())
            }
        };
        let revoke = async {
            let held = gate.entered().await;
            survivor
                .remove_device(workspace, removed.public_identity())
                .unwrap();
            assert!(
                !cluster
                    .members("survivor", workspace)
                    .contains(&removed.public_identity())
            );
            assert!(
                held.release().await.is_none(),
                "no staged bytes or record commit were admitted"
            );
        };
        let (outcome, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(session, revoke)
        })
        .await
        .unwrap_or_else(|_| panic!("timed out at Person boundary {boundary:?}"));
        assert!(
            outcome.is_err(),
            "the accepted removal ends the live session"
        );
        if catalog_session {
            assert!(
                recipient
                    .list_person_scopes(workspace, PACKAGE, None)
                    .unwrap()
                    .0
                    .is_empty()
            );
        } else {
            let recipient = if boundary == Boundary::ApplyRecord {
                survivor
            } else {
                recipient
            };
            let mut replay = recipient
                .subscribe_person_records(workspace, PACKAGE, scope, None)
                .unwrap();
            assert!(
                !replay
                    .next_page(32)
                    .unwrap()
                    .events
                    .iter()
                    .any(|event| event.record_id() == pending.record_id())
            );
            if matches!(
                boundary,
                Boundary::Grant | Boundary::ApplyGrant | Boundary::KeyId
            ) {
                assert_eq!(
                    replay.availability().unwrap().availability,
                    crate::SyncAvailability::WaitingForHistoryAccess
                );
            }
        }
        cluster.finish().await;
    }
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test]
async fn person_scope_late_admission_unblocks_catalog_and_parked_history() {
    let cluster =
        SyncCluster::start_paused("person-late-admission", &["holder", "reader", "late"]).await;
    let holder = cluster.node("holder");
    let reader = cluster.node("reader");
    let late = cluster.node("late");
    let workspace = holder.create_workspace("Late").unwrap().id();
    link(&cluster, "holder", "reader", workspace).await;
    let scope = holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "reader", "holder", workspace)
            .await
            .unwrap()
    );
    replicate_person(&cluster, "reader", "holder", workspace, scope)
        .await
        .unwrap();

    link(&cluster, "holder", "late", workspace).await;
    drop(late.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "late", "holder", workspace)
            .await
            .unwrap()
    );
    replicate_person(&cluster, "late", "holder", workspace, scope)
        .await
        .unwrap();
    let delayed = late
        .append_person_record(workspace, PACKAGE, scope, "test", b"late author")
        .unwrap();
    let other = late.create_person_scope(workspace, PACKAGE, TOKEN).unwrap();
    drop(holder.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "holder", "late", workspace)
            .await
            .unwrap()
    );
    replicate_person(&cluster, "late", "holder", workspace, scope)
        .await
        .unwrap();

    assert!(
        !cluster
            .members("reader", workspace)
            .contains(&late.public_identity())
    );
    assert!(
        catalog_page(&cluster, "reader", "holder", workspace)
            .await
            .is_err()
    );
    assert_eq!(
        reader
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0,
        [scope]
    );
    assert_eq!(
        replicate_person(&cluster, "reader", "holder", workspace, scope)
            .await
            .unwrap()
            .outcomes
            .parked,
        1
    );
    let mut replay = reader
        .subscribe_person_records(workspace, PACKAGE, scope, None)
        .unwrap();
    assert!(replay.next_page(1).unwrap().events.is_empty());
    cluster
        .replicate_membership("holder", "reader", workspace)
        .await;
    assert!(
        cluster
            .members("reader", workspace)
            .contains(&late.public_identity())
    );
    assert_eq!(replay.next_page(1).unwrap().events[0].record(), &delayed);
    assert!(
        !catalog_page(&cluster, "reader", "holder", workspace)
            .await
            .unwrap()
    );
    assert_eq!(
        reader
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0
            .len(),
        2
    );
    assert!(
        reader
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0
            .contains(&other)
    );
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R07 (ADR 0063).
#[tokio::test]
async fn person_scope_revocation_fences_the_remainder_of_a_partially_written_frame() {
    use crate::synchronization::{
        frames::{LogSyncWire, encode_frame},
        limits::SessionLimits,
        network_handler::PERSON_RECORDS_ALPN,
        peer_sessions::person_fence_for_test::Boundary,
    };
    let cluster = SyncCluster::start_paused("person-partial-write", &["holder", "removed"]).await;
    let holder = cluster.node("holder");
    let removed = cluster.node("removed");
    let workspace = holder.create_workspace("Partial").unwrap().id();
    link(&cluster, "holder", "removed", workspace).await;
    holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let gate = holder
        .sync_services
        .sessions
        .hold_person_boundary_after_prefix_for_test(Boundary::Catalog, 5);
    removed.assert_explicit_session_allowed_for_test(holder.public_identity());
    tokio::time::timeout(Duration::from_secs(10), async {
        let connection = removed
            .transport
            .endpoint()
            .connect(cluster.address("holder"), PERSON_RECORDS_ALPN)
            .await
            .unwrap();
        let (mut send, mut receive) = connection.open_bi().await.unwrap();
        send.write_all(
            &encode_frame(
                &LogSyncWire::CatalogHello {
                    workspace: *workspace.as_bytes(),
                    package: PACKAGE.to_owned(),
                    after: None,
                },
                SessionLimits::CURRENT,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        // Observe exactly the admitted prefix on the actual QUIC byte stream.
        let mut prefix = [0; 5];
        receive.read_exact(&mut prefix).await.unwrap();
        assert!(u32::from_be_bytes(prefix[..4].try_into().unwrap()) > 1);
        let held = gate.entered().await;
        holder
            .remove_device(workspace, removed.public_identity())
            .unwrap();
        assert!(
            !cluster
                .members("holder", workspace)
                .contains(&removed.public_identity())
        );
        assert!(
            held.release().await.is_none(),
            "a new transport poll did not admit the suffix"
        );
        assert!(
            !matches!(receive.read(&mut [0; 1]).await, Ok(Some(1))),
            "the withdrawn peer receives no byte of the staged suffix"
        );
    })
    .await
    .unwrap();
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R07 (ADR 0063).
#[tokio::test]
async fn person_scope_catalog_later_pass_revisits_ids_before_its_continuation() {
    let cluster = SyncCluster::start_paused(
        "person-catalog-insert-before-cursor",
        &["left", "right", "reader"],
    )
    .await;
    let workspace = cluster
        .node("left")
        .create_workspace("Paging")
        .unwrap()
        .id();
    link(&cluster, "left", "right", workspace).await;
    link(&cluster, "left", "reader", workspace).await;
    cluster
        .replicate_membership("left", "right", workspace)
        .await;
    for name in ["left", "right"] {
        let runtime = cluster.node(name);
        drop(runtime.subscribe_person_scopes(workspace, PACKAGE).unwrap());
        for index in 0..17 {
            runtime
                .create_person_scope(workspace, PACKAGE, &format!("{index:032x}"))
                .unwrap();
        }
    }
    let list = |name: &str| {
        cluster
            .node(name)
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0
    };
    let (source, holder, lowest) = if list("left")[0] < list("right")[0] {
        ("left", "right", list("left")[0])
    } else {
        ("right", "left", list("right")[0])
    };
    let reader = cluster.node("reader");
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        catalog_page(&cluster, "reader", holder, workspace)
            .await
            .unwrap()
    );
    assert_eq!(list("reader").len(), 16);
    assert!(
        catalog_page(&cluster, holder, source, workspace)
            .await
            .unwrap()
    );
    assert!(list(holder).contains(&lowest));
    // The old continuation cannot legitimately see the newly inserted lower ID.
    let mut completed = false;
    for _ in 0..2 {
        if !catalog_page(&cluster, "reader", holder, workspace)
            .await
            .unwrap()
        {
            completed = true;
            break;
        }
    }
    assert!(completed, "the pass ends after the remaining two pages");
    assert!(!list("reader").contains(&lowest));
    assert!(
        catalog_page(&cluster, "reader", holder, workspace)
            .await
            .unwrap()
    );
    assert!(
        list("reader").contains(&lowest),
        "the next pass starts at the beginning"
    );
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test]
async fn person_scope_missing_private_alpn_does_not_fall_back_or_consume_demand() {
    use crate::synchronization::{LogSessionError, client};
    let cluster = SyncCluster::start_paused("optional-person-route", &["holder", "reader"]).await;
    let holder = cluster.node("holder");
    let reader = cluster.node("reader");
    let workspace = holder.create_workspace("Mixed routes").unwrap().id();
    link(&cluster, "holder", "reader", workspace).await;
    let scope = holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "reader", "holder", workspace)
            .await
            .unwrap()
    );
    cluster.pause(&["reader", "holder"]).await;
    let record = holder
        .append_record(workspace, PACKAGE, "test", b"legacy route control")
        .unwrap();
    let secret = holder.state.lock().unwrap().secret_key.clone();
    holder.network.shutdown().await.unwrap();
    let ([workspace_records, _unused_person_records], observed) =
        client::package_sync_registration(holder.sync_services.clone());
    let old = crate::network::Network::bind(
        secret,
        iroh::RelayMode::Disabled,
        true,
        vec![workspace_records],
    )
    .await
    .unwrap();
    reader.assert_explicit_session_allowed_for_test(holder.public_identity());
    let result = client::send_person_records(
        &reader.network,
        &reader.sync_services,
        old.endpoint().addr(),
        workspace,
        PACKAGE.to_owned(),
        scope,
        holder.public_identity(),
    )
    .await;
    assert!(
        matches!(result, Err(LogSessionError::Transport(reason)) if reason == "peer does not support Person records")
    );
    assert_eq!(observed.accepted_from_for_test(reader.public_identity()), 0);
    let availability = reader
        .subscribe_person_records(workspace, PACKAGE, scope, None)
        .unwrap()
        .availability()
        .unwrap();
    assert_eq!(
        availability.availability,
        crate::SyncAvailability::WaitingForHistoryAccess
    );
    {
        let state = reader.state.lock().unwrap();
        let demanded: i64 = state
            .connection
            .query_row(
                "SELECT COUNT(*) FROM sync_scope_key_demands WHERE person_scope_id=?1",
                [scope.0.as_slice()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            demanded, 1,
            "unsupported private route leaves exact-scope demand durable"
        );
    }
    reader
        .replicate_records_to_address_for_test(
            workspace,
            PACKAGE,
            old.endpoint().addr(),
            holder.public_identity(),
        )
        .await
        .unwrap();
    assert_eq!(observed.accepted_from_for_test(reader.public_identity()), 1);
    assert_eq!(
        cluster.record_ids("reader", workspace, PACKAGE),
        [record.record_id()].into()
    );
    old.shutdown().await.unwrap();
    cluster.finish().await;
}
