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

/// Verifies: TEAM.SYS.PKG-R10, TEAM.SYS.TRANS-R07 (ADR 0063).
#[tokio::test]
async fn person_scope_keyless_record_changes_end_on_local_removal() {
    let cluster = SyncCluster::start_paused("keyless-record-removal", &["owner", "sibling"]).await;
    let owner = cluster.node("owner");
    let workspace = owner.create_workspace("Scopes").unwrap().id();
    link(&cluster, "owner", "sibling", workspace).await;
    let scope = owner
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let sibling = cluster.node("sibling");
    drop(sibling.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "sibling", "owner", workspace)
            .await
            .unwrap()
    );
    let mut subscription = sibling
        .subscribe_person_records(workspace, PACKAGE, scope, None)
        .unwrap();
    let mut changes = subscription.changes();
    assert_eq!(subscription.journal, None);
    assert_eq!(
        subscription.availability().unwrap().availability,
        crate::SyncAvailability::WaitingForHistoryAccess
    );
    assert!(subscription.next_page(1).unwrap().events.is_empty());

    owner
        .remove_device(workspace, sibling.public_identity())
        .unwrap();
    cluster
        .replicate_membership("owner", "sibling", workspace)
        .await;
    assert!(
        !cluster
            .members("sibling", workspace)
            .contains(&sibling.public_identity())
    );

    let (direct, independent) = tokio::join!(
        tokio::time::timeout(Duration::from_secs(2), subscription.changed()),
        tokio::time::timeout(Duration::from_secs(2), changes.changed()),
    );
    assert_eq!(
        (direct.ok(), independent.ok()),
        (
            Some(Err(Error::RevokedMember)),
            Some(Err(Error::RevokedMember))
        )
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), subscription.changes().changed())
            .await
            .unwrap(),
        Err(Error::RevokedMember)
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

/// Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test]
async fn person_scope_catalog_isolates_corrupt_keyed_and_genesis_only_rows() {
    let mut cluster =
        SyncCluster::start_paused("catalog-corrupt-genesis", &["holder", "origin", "reader"]).await;
    let holder = cluster.node("holder");
    let workspace = holder.create_workspace("Scopes").unwrap().id();
    link(&cluster, "holder", "origin", workspace).await;
    link(&cluster, "holder", "reader", workspace).await;
    let workspace_record = holder
        .append_record(workspace, PACKAGE, "test", b"ordinary Workspace data")
        .unwrap();
    let mut healthy: Vec<_> = (0..19)
        .map(|n| {
            holder
                .create_person_scope(workspace, PACKAGE, &format!("{n:032x}"))
                .unwrap()
        })
        .collect();
    healthy.sort_unstable();
    let keyed_id = healthy.remove(0);
    let origin = cluster.node("origin");
    let keyless_id = origin
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    healthy.push(
        origin
            .create_person_scope(workspace, PACKAGE, OTHER_TOKEN)
            .unwrap(),
    );
    healthy.sort_unstable();
    drop(holder.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "holder", "origin", workspace)
            .await
            .unwrap()
    );
    let keyless = holder
        .subscribe_person_records(workspace, PACKAGE, keyless_id, None)
        .unwrap();
    assert_eq!(keyless.journal, None);
    drop(keyless);

    // Model damaged local storage without changing production constraints or dependent rows.
    {
        let state = holder.state.lock().unwrap();
        let connection = &state.connection;
        let replace = |id: PersonScopeId, genesis: Vec<u8>| {
            assert_eq!(
                connection
                    .execute(
                        "UPDATE person_scope_geneses SET genesis=?1 WHERE person_scope_id=?2",
                        rusqlite::params![genesis, id.0.as_slice()],
                    )
                    .unwrap(),
                1
            );
        };
        let sibling_genesis = connection
            .query_row(
                "SELECT genesis FROM person_scope_geneses WHERE person_scope_id=?1",
                [healthy.last().unwrap().0.as_slice()],
                |row| row.get(0),
            )
            .unwrap();
        connection
            .execute_batch("SAVEPOINT fixture; DROP TRIGGER person_scope_geneses_no_update")
            .unwrap();
        // A real same-context genesis, but it belongs to another row. Its ID is
        // ordered after every healthy scope, so sending it first breaks import.
        replace(keyed_id, sibling_genesis);
        replace(keyless_id, vec![0; 65]);
        connection.execute_batch(
            "CREATE TRIGGER person_scope_geneses_no_update BEFORE UPDATE ON person_scope_geneses BEGIN
                SELECT RAISE(ABORT, 'Person scope genesis is immutable');
             END;
             RELEASE fixture;",
        ).unwrap();
    }
    cluster.stop("origin").await;
    cluster.stop("holder").await;
    cluster.restart_paused("holder").await;
    let reader = cluster.node("reader");
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    let key = catalog_key(reader, workspace);
    let peer = cluster.identity("holder");
    let cursor = |runtime: &crate::CoreRuntime| {
        let state = runtime.state.lock().unwrap();
        crate::synchronization::person_catalog::progress(&state.connection, &key, peer)
            .unwrap()
            .0
    };
    let limit = crate::synchronization::limits::PERSON_CATALOG_PAGE_ENTRIES;
    assert_eq!(
        catalog_page(&cluster, "reader", "holder", workspace)
            .await
            .ok(),
        Some(true),
        "a damaged local row must not stall the first page"
    );
    assert_eq!(
        reader
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0,
        healthy[..limit]
    );
    assert_eq!(cursor(reader), Some(healthy[limit - 1]));
    cluster.stop("reader").await;
    cluster.restart_paused("reader").await;
    let reader = cluster.node("reader");
    assert_eq!(cursor(reader), Some(healthy[limit - 1]));
    assert!(
        !catalog_page(&cluster, "reader", "holder", workspace)
            .await
            .unwrap()
    );
    assert_eq!(cursor(reader), None);
    assert_eq!(
        reader
            .list_person_scopes(workspace, PACKAGE, None)
            .unwrap()
            .0,
        healthy
    );

    let holder = cluster.node("holder");
    // Import also validates entries. Check the sender pages themselves so that
    // receiver-side filtering cannot stand in for pre-pagination isolation.
    {
        let state = holder.state.lock().unwrap();
        let page = |after| {
            let mut scan = crate::synchronization::person_catalog::CatalogScan::new(after, limit);
            while !scan
                .scan_batch(&state.connection, &key, |_, genesis| genesis.to_vec())
                .unwrap()
                .complete
            {}
            scan.finish()
        };
        let (first, next) = page(None);
        assert_eq!((first.len(), next), (limit, Some(healthy[limit - 1])));
        let (last, next) = page(next);
        assert_eq!((last.len(), next), (healthy.len() - limit, None));
    }
    assert_eq!(
        holder
            .subscribe_records(workspace, PACKAGE, None)
            .unwrap()
            .next_page(1)
            .unwrap()
            .events[0]
            .record(),
        &workspace_record
    );
    let foreign_key_violations = || {
        holder
            .state
            .lock()
            .unwrap()
            .connection
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
    };
    assert_eq!(foreign_key_violations(), 0);
    for peer in ["origin", "reader"] {
        holder
            .remove_device(workspace, cluster.identity(peer))
            .unwrap();
    }
    holder.delete_workspace(workspace).unwrap();
    assert_eq!(foreign_key_violations(), 0);
    assert_eq!(
        holder
            .state
            .lock()
            .unwrap()
            .connection
            .query_row(
                "SELECT COUNT(*) FROM person_scope_geneses WHERE workspace_id=?1",
                [workspace.as_bytes().as_slice()],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        0
    );
    cluster.finish().await;
}

fn damage_catalog_rows(runtime: &crate::CoreRuntime, ids: &[PersonScopeId]) {
    let state = runtime.state.lock().unwrap();
    let connection = &state.connection;
    connection
        .execute_batch("SAVEPOINT fixture; DROP TRIGGER person_scope_geneses_no_update")
        .unwrap();
    for id in ids {
        assert_eq!(
            connection
                .execute(
                    "UPDATE person_scope_geneses SET genesis=zeroblob(65) WHERE person_scope_id=?1",
                    [id.0.as_slice()],
                )
                .unwrap(),
            1,
        );
    }
    connection.execute_batch(
        "CREATE TRIGGER person_scope_geneses_no_update BEFORE UPDATE ON person_scope_geneses BEGIN
            SELECT RAISE(ABORT, 'Person scope genesis is immutable');
         END;
         RELEASE fixture;",
    ).unwrap();
}

/// Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn person_scope_catalog_bounds_each_wire_scan_and_reaches_healthy_rows() {
    use crate::synchronization::limits::{
        PERSON_CATALOG_PAGE_ENTRIES, PERSON_CATALOG_SCAN_ROWS as SCAN_ROWS,
    };
    use crate::synchronization::peer_sessions::person_fence_for_test::Boundary;
    let cluster = SyncCluster::start_paused("bounded-catalog", &["holder", "reader"]).await;
    let holder = cluster.node("holder");
    let reader = cluster.node("reader");
    let workspace = holder.create_workspace("Bounded catalog").unwrap().id();
    link(&cluster, "holder", "reader", workspace).await;
    let lookahead = PERSON_CATALOG_PAGE_ENTRIES + SCAN_ROWS * 3;
    let mut ids: Vec<_> = (0..lookahead + 1 + SCAN_ROWS * 2)
        .map(|n| {
            holder
                .create_person_scope(workspace, PACKAGE, &format!("{n:032x}"))
                .unwrap()
        })
        .collect();
    ids.sort_unstable();
    damage_catalog_rows(holder, &ids[PERSON_CATALOG_PAGE_ENTRIES..lookahead]);
    damage_catalog_rows(holder, &ids[lookahead + 1..]);
    let mut healthy = ids[..PERSON_CATALOG_PAGE_ENTRIES].to_vec();
    healthy.push(ids[lookahead]);
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    let gate = holder
        .sync_services
        .sessions
        .hold_person_boundary_for_test(Boundary::CatalogScan);
    let observe = async {
        let held = gate.entered().await;
        // This catalog request cannot resume until the gate is released. A normal
        // application mutation can acquire the same lock before that happens.
        holder
            .append_record(workspace, PACKAGE, "test", b"between scan batches")
            .unwrap();
        held.release().await
    };
    let (reply, first_examined) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(
            catalog_page(&cluster, "reader", "holder", workspace),
            observe
        )
    })
    .await
    .expect("catalog scan and interleaving complete");
    assert_eq!(
        first_examined,
        Some(SCAN_ROWS),
        "first Runtime lock hold must stop at the scan cap"
    );
    assert!(reply.unwrap(), "lookahead must pass the corrupt run");
    assert_eq!(
        reader.list_person_scopes(workspace, PACKAGE, None).unwrap(),
        (ids[..PERSON_CATALOG_PAGE_ENTRIES].to_vec(), None)
    );
    assert!(
        !catalog_page(&cluster, "reader", "holder", workspace)
            .await
            .unwrap(),
        "only a fully scanned corrupt tail ends the pass"
    );
    assert_eq!(
        reader.list_person_scopes(workspace, PACKAGE, None).unwrap(),
        (healthy.clone(), None)
    );
    assert_eq!(
        holder.list_person_scopes(workspace, PACKAGE, None).unwrap(),
        (healthy, None)
    );

    let gate = holder
        .sync_services
        .sessions
        .hold_person_boundary_for_test(Boundary::CatalogScan);
    let revoke = async {
        let held = gate.entered().await;
        holder
            .remove_device(workspace, reader.public_identity())
            .unwrap();
        assert!(
            !cluster
                .members("holder", workspace)
                .contains(&reader.public_identity())
        );
        held.release().await
    };
    let (reply, examined) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(
            catalog_page(&cluster, "reader", "holder", workspace),
            revoke
        )
    })
    .await
    .expect("accepted removal interrupts the scan");
    assert_eq!(examined, Some(SCAN_ROWS));
    assert!(
        reply.is_err(),
        "a cancelled scan must not report end of catalog"
    );
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.PKG-R10, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test]
async fn person_scope_local_catalog_resumes_after_corruption_at_the_page_edge() {
    let cluster = SyncCluster::start_paused("local-catalog-edge", &["holder"]).await;
    let holder = cluster.node("holder");
    let workspace = holder.create_workspace("Catalog edge").unwrap().id();
    let limit = crate::synchronization::record_subscription::MAX_PAGE;
    let mut ids: Vec<_> = (0..limit + 3)
        .map(|n| {
            holder
                .create_person_scope(workspace, PACKAGE, &format!("{n:032x}"))
                .unwrap()
        })
        .collect();
    ids.sort_unstable();
    let damaged = ids.remove(limit - 1);
    damage_catalog_rows(holder, &[damaged]);
    let (first, next) = holder.list_person_scopes(workspace, PACKAGE, None).unwrap();
    let (last, end) = holder
        .list_person_scopes(workspace, PACKAGE, next)
        .expect("every issued continuation must be accepted on the next page");
    assert_eq!(first, ids[..limit]);
    assert_eq!(next, Some(ids[limit - 1]));
    assert_eq!(last, ids[limit..]);
    assert_eq!(end, None);
    assert_eq!(
        holder.list_person_scopes(workspace, PACKAGE, Some(damaged)),
        Err(Error::CorruptRecord)
    );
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
    cluster.restart_paused("origin").await;
    assert!(
        !cluster
            .members("holder", workspace)
            .contains(&cluster.identity("origin")),
        "the serving Runtime reopened with the removal already accepted"
    );
    // The old profile has not received that transition. Its ordinary client
    // reaches the reopened holder; a local refusal would not qualify the holder.
    assert!(matches!(
        replicate_person(&cluster, "origin", "holder", workspace, scope).await,
        Err(crate::synchronization::LogSessionError::Refused(
            crate::synchronization::Refusal::NotAuthorized
        ))
    ));
    cluster.stop("origin").await;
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

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R09 (ADR 0063).
#[tokio::test]
async fn person_scope_is_absent_from_ordinary_workspace_replies() {
    use crate::synchronization::blobs::{BlobScope, protocol};
    use sha2::{Digest, Sha256};
    use std::io::{Read, Seek, Write};

    let cluster = SyncCluster::start_paused("workspace-reply-scope", &["holder", "sibling"]).await;
    let holder = cluster.node("holder");
    let sibling = cluster.node("sibling");
    let workspace = holder.create_workspace("Two scope kinds").unwrap().id();
    link(&cluster, "holder", "sibling", workspace).await;
    let scope = holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    drop(sibling.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "sibling", "holder", workspace)
            .await
            .unwrap()
    );
    replicate_person(&cluster, "sibling", "holder", workspace, scope)
        .await
        .unwrap();
    let private_record = sibling
        .append_person_record(workspace, PACKAGE, scope, "test", b"Person only")
        .unwrap();
    replicate_person(&cluster, "holder", "sibling", workspace, scope)
        .await
        .unwrap();
    assert_eq!(
        holder
            .subscribe_person_records(workspace, PACKAGE, scope, None)
            .unwrap()
            .next_page(1)
            .unwrap()
            .events[0]
            .record(),
        &private_record
    );
    let private_blob = put_person_fixture(holder, workspace, scope, b"private bytes").await;
    assert_eq!(
        holder
            .read_person_blob(workspace, PACKAGE, scope, private_blob, 0, 64)
            .await
            .unwrap(),
        b"private bytes"
    );

    let record = holder
        .append_record(workspace, PACKAGE, "test", b"Workspace only")
        .unwrap();
    tokio::time::timeout(
        Duration::from_secs(5),
        assert_workspace_record_reply(&cluster, workspace, &record),
    )
    .await
    .expect("ordinary Workspace replies arrive on the wire");
    sibling
        .replicate_records_to_address_for_test(
            workspace,
            PACKAGE,
            cluster.address("holder"),
            holder.public_identity(),
        )
        .await
        .unwrap();
    assert_eq!(
        cluster.record_ids("sibling", workspace, PACKAGE),
        [record.record_id()].into()
    );

    let bytes = b"workspace bytes";
    let mut input = tempfile::tempfile().unwrap();
    input.write_all(bytes).unwrap();
    input.rewind().unwrap();
    let workspace_blob = holder
        .put_blob(
            workspace,
            PACKAGE,
            "fixture",
            input,
            Sha256::digest(bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    let selection = BlobScope::new(workspace, PACKAGE, None);
    let authority = holder
        .blob_services
        .receiver
        .authority(sibling.public_identity(), &selection)
        .unwrap();
    let reply = async |blob| {
        protocol::workspace_reply_for_test(
            sibling.network.endpoint(),
            cluster.address("holder"),
            selection.clone(),
            blob,
            authority.grant,
        )
        .await
        .unwrap()
    };
    let (missing, frames) = reply(private_blob).await;
    assert_eq!(
        missing,
        [1],
        "a Person descriptor is missing in the Workspace namespace"
    );
    assert!(
        frames.is_empty(),
        "no data frames follow the ordinary missing reply"
    );
    let (have, frames) = reply(workspace_blob).await;
    let mut encoded = Vec::new();
    holder
        .blob_services
        .store
        .open_encoded(&authority.key, authority.scope, workspace_blob, 0)
        .unwrap()
        .read_to_end(&mut encoded)
        .unwrap();
    let size = (encoded.len() as u64).to_be_bytes();
    assert_eq!(have, [&[2][..], &size, &[0; 8], &size].concat());
    assert_eq!(
        frames,
        [
            &(8 + encoded.len() as u32).to_be_bytes()[..],
            &[0; 8],
            &encoded
        ]
        .concat()
    );
    sibling
        .retain_blobs(workspace, PACKAGE, "fixture", vec![workspace_blob], true)
        .await
        .unwrap();
    sibling
        .fetch_blob_session_for_tests(workspace, PACKAGE, holder.public_identity())
        .await
        .unwrap();
    assert_eq!(
        sibling
            .read_blob(workspace, PACKAGE, workspace_blob, 0, 64)
            .await
            .unwrap(),
        bytes
    );
    cluster.finish().await;
}

async fn assert_workspace_record_reply(
    cluster: &SyncCluster,
    workspace: crate::WorkspaceId,
    record: &crate::ImmutableRecord,
) {
    use crate::synchronization::{
        frames::{self, FramePhase, FrameReader, LogSyncWire},
        limits::SessionLimits,
        network_handler::{LOG_SYNC_ALPN, complete_workspace_exchange_for_test},
        operation_log_id, protection_control, scope_digest,
    };
    use p2panda_sync::protocols::LogSyncMessage;
    use std::collections::BTreeMap;

    let holder = cluster.node("holder");
    let sibling = cluster.node("sibling");
    sibling.assert_explicit_session_allowed_for_test(holder.public_identity());
    let connection = sibling
        .network
        .endpoint()
        .connect(cluster.address("holder"), LOG_SYNC_ALPN)
        .await
        .unwrap();
    let (mut send, recv) = connection.open_bi().await.unwrap();
    let limits = SessionLimits::CURRENT;
    let mut reader = FrameReader::spawn(recv, limits);
    reader.set_phase(FramePhase::Handshake);
    let membership_version = *sibling.membership_version(workspace).unwrap().as_bytes();
    let hello = LogSyncWire::Hello {
        workspace: *workspace.as_bytes(),
        package: PACKAGE.into(),
        membership_version,
        content_key_id: None,
    };
    send.write_all(&frames::encode_frame(&hello, limits).unwrap())
        .await
        .unwrap();
    let LogSyncWire::Welcome {
        membership_version: observed_version,
        content_key_id: Some(key_id),
        protection: Some(bundle),
    } = reader.next_wire().await.unwrap()
    else {
        panic!("expected an ordinary Workspace welcome with its key ID and grant");
    };
    assert_eq!(observed_version, membership_version);
    let digest = scope_digest(PACKAGE, workspace);
    for bytes in [&bundle.origin, &bundle.grant] {
        let control = protection_control::decode(bytes).unwrap();
        assert_eq!(control.workspace, workspace);
        assert_eq!(control.scope, digest);
        assert_eq!(control.content_key_id, key_id);
    }
    assert_eq!(
        protection_control::decode(&bundle.grant).unwrap().recipient,
        sibling.public_identity()
    );

    reader.set_phase(FramePhase::Session);
    for frame in [
        LogSyncWire::Ready { protection: None },
        LogSyncWire::Message(LogSyncMessage::Have(BTreeMap::new())),
        LogSyncWire::Message(LogSyncMessage::PreSync {
            total_operations: 0,
            total_bytes: 0,
        }),
        LogSyncWire::Message(LogSyncMessage::Done),
    ] {
        send.write_all(&frames::encode_frame(&frame, limits).unwrap())
            .await
            .unwrap();
    }
    let LogSyncWire::Message(LogSyncMessage::Have(heights)) = reader.next_wire().await.unwrap()
    else {
        panic!("expected ordinary author heights, not a catalog reply");
    };
    let author =
        crate::synchronization::key_bridge::p2panda_verifying_key(holder.public_identity())
            .unwrap();
    assert_eq!(
        heights,
        BTreeMap::from([(author, BTreeMap::from([(operation_log_id(digest), 0)]))])
    );
    let LogSyncWire::Message(LogSyncMessage::PreSync {
        total_operations: 1,
        total_bytes,
    }) = reader.next_wire().await.unwrap()
    else {
        panic!("expected one operation in the Workspace reply");
    };
    let LogSyncWire::Message(LogSyncMessage::Operation((header, Some(body)))) =
        reader.next_wire().await.unwrap()
    else {
        panic!("expected exactly the Workspace operation body");
    };
    assert_eq!(total_bytes as usize, header.len() + body.len());
    assert!(
        body == record.sealed_record(),
        "reply contains the Workspace envelope only"
    );
    assert!(matches!(
        reader.next_wire().await.unwrap(),
        LogSyncWire::Message(LogSyncMessage::Done)
    ));
    assert!(
        !complete_workspace_exchange_for_test(&connection)
            .await
            .unwrap()
    );
    assert!(matches!(
        reader.next_wire().await,
        Err(frames::FrameError::Closed)
    ));
    connection.close(0_u32.into(), b"observed reply");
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

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R08 (ADR 0063).
#[tokio::test]
async fn person_scope_parked_promotion_continues_past_a_damaged_scope() {
    use crate::synchronization::{parking, record_scope::RecordScope};
    let cluster =
        SyncCluster::start_paused("mixed-parked-scopes", &["holder", "reader", "late"]).await;
    let holder = cluster.node("holder");
    let reader = cluster.node("reader");
    let late = cluster.node("late");
    let workspace = holder.create_workspace("Mixed parked scopes").unwrap().id();
    link(&cluster, "holder", "reader", workspace).await;
    let mut scopes: Vec<_> = (0..4)
        .map(|n| {
            holder
                .create_person_scope(workspace, PACKAGE, &format!("{n:032x}"))
                .unwrap()
        })
        .collect();
    let forwarder_digest = {
        let state = holder.state.lock().unwrap();
        let session = crate::synchronization::person_scope::PersonSession::authorize(
            state.memberships.get(&workspace),
            workspace,
            holder.public_identity(),
            reader.public_identity(),
        )
        .unwrap();
        let digest = |id| {
            crate::synchronization::person_scope::resolve_peer_scope(
                &state.connection,
                session,
                PACKAGE,
                id,
            )
            .unwrap()
            .digest()
        };
        scopes.sort_by_cached_key(|&id| digest(id));
        digest(scopes[1])
    };
    let damaged_genesis = scopes[0];
    let damaged_forwarder = scopes[1];
    let independent = scopes[2];
    let person_scopes = [damaged_genesis, damaged_forwarder, independent];
    let ordinary = (0..4096)
        .map(|n| format!("{PACKAGE}.ordinary-{n}"))
        .find(|package| RecordScope::workspace(package, workspace).digest() > forwarder_digest)
        .expect("choose a Workspace scope that sorts after the damaged Person rows");
    drop(
        holder
            .subscribe_records(workspace, &ordinary, None)
            .unwrap(),
    );
    let replicate_workspace = async |from: &str, to: &str| {
        cluster
            .node(from)
            .replicate_records_to_address_for_test(
                workspace,
                &ordinary,
                cluster.address(to),
                cluster.identity(to),
            )
            .await
            .unwrap()
    };
    let fetch_private = async |node: &str| {
        drop(
            cluster
                .node(node)
                .subscribe_person_scopes(workspace, PACKAGE)
                .unwrap(),
        );
        assert!(
            !catalog_page(&cluster, node, "holder", workspace)
                .await
                .unwrap()
        );
        for id in person_scopes {
            replicate_person(&cluster, node, "holder", workspace, id)
                .await
                .unwrap();
        }
    };
    fetch_private("reader").await;
    replicate_workspace("reader", "holder").await;
    link(&cluster, "holder", "late", workspace).await;
    fetch_private("late").await;
    replicate_workspace("late", "holder").await;
    for id in [damaged_genesis, damaged_forwarder] {
        late.append_person_record(workspace, PACKAGE, id, "test", b"private parked")
            .unwrap();
    }
    let healthy_person = late
        .append_person_record(
            workspace,
            PACKAGE,
            independent,
            "test",
            b"independent Person history",
        )
        .unwrap();
    let healthy = late
        .append_record(workspace, &ordinary, "test", b"Workspace parked")
        .unwrap();
    for id in person_scopes {
        replicate_person(&cluster, "holder", "late", workspace, id)
            .await
            .unwrap();
    }
    replicate_workspace("holder", "late").await;
    assert!(
        !cluster
            .members("reader", workspace)
            .contains(&late.public_identity())
    );
    for id in person_scopes {
        assert_eq!(
            replicate_person(&cluster, "reader", "holder", workspace, id)
                .await
                .unwrap()
                .outcomes
                .parked,
            1
        );
    }
    assert_eq!(
        replicate_workspace("reader", "holder")
            .await
            .outcomes
            .parked,
        1
    );
    {
        let state = reader.state.lock().unwrap();
        let parked =
            parking::parked_for_author(&state.connection, workspace, late.public_identity())
                .unwrap();
        let scopes: Vec<_> = parked.iter().map(|item| item.person_scope_id).collect();
        assert_eq!(scopes.len(), 4);
        assert_eq!(
            &scopes[..2],
            &[Some(damaged_genesis), Some(damaged_forwarder)]
        );
        assert!(scopes[2..].contains(&None));
        assert!(scopes[2..].contains(&Some(independent)));

        let malformed_identity = (0..=u8::MAX)
            .map(|byte| [byte; 32])
            .find(|bytes| crate::PublicIdentity::from_bytes(*bytes).is_err())
            .expect("a malformed encoding of the stored identity length");
        let workspace_digest = RecordScope::workspace(&ordinary, workspace).digest();
        for digest in [forwarder_digest, workspace_digest] {
            assert_eq!(
                state
                    .connection
                    .execute(
                        "UPDATE parked_operations SET received_from=?1 WHERE scope_id=?2",
                        rusqlite::params![malformed_identity.as_slice(), digest.as_slice()],
                    )
                    .unwrap(),
                1,
            );
        }
    }
    damage_catalog_rows(reader, &[damaged_genesis]);
    let mut replay = reader
        .subscribe_records(workspace, &ordinary, None)
        .unwrap();
    let mut person_replay = reader
        .subscribe_person_records(workspace, PACKAGE, independent, None)
        .unwrap();
    let mut damaged_replay = reader
        .subscribe_person_records(workspace, PACKAGE, damaged_forwarder, None)
        .unwrap();
    assert!(person_replay.next_page(1).unwrap().events.is_empty());
    assert!(replay.next_page(1).unwrap().events.is_empty());
    cluster
        .replicate_membership("holder", "reader", workspace)
        .await;
    assert!(
        cluster
            .members("reader", workspace)
            .contains(&late.public_identity())
    );
    assert_eq!(
        replay
            .next_page(1)
            .unwrap()
            .events
            .first()
            .map(|event| event.record_id()),
        Some(healthy.record_id()),
        "admitting the author must promote the healthy Workspace record without redelivery"
    );
    assert_eq!(
        person_replay
            .next_page(1)
            .unwrap()
            .events
            .first()
            .map(|event| event.record_id()),
        Some(healthy_person.record_id()),
        "independent Person history must also promote without redelivery"
    );
    assert!(
        damaged_replay.next_page(1).unwrap().events.is_empty(),
        "a Person record with a malformed stored forwarder must not publish"
    );
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R07 (ADR 0063).
#[tokio::test]
async fn person_scope_parked_history_does_not_promote_from_a_removed_forwarder() {
    let cluster = SyncCluster::start_paused(
        "person-parked-forwarder-removal",
        &["holder", "forwarder", "reader", "late"],
    )
    .await;
    let holder = cluster.node("holder");
    let reader = cluster.node("reader");
    let late = cluster.node("late");
    let workspace = holder.create_workspace("Parked history").unwrap().id();
    link(&cluster, "holder", "forwarder", workspace).await;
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
    cluster
        .replicate_membership("holder", "forwarder", workspace)
        .await;
    for node in ["late", "forwarder"] {
        drop(
            cluster
                .node(node)
                .subscribe_person_scopes(workspace, PACKAGE)
                .unwrap(),
        );
        assert!(
            !catalog_page(&cluster, node, "holder", workspace)
                .await
                .unwrap()
        );
        replicate_person(&cluster, node, "holder", workspace, scope)
            .await
            .unwrap();
    }
    let delayed = late
        .append_person_record(workspace, PACKAGE, scope, "test", b"forwarded history")
        .unwrap();
    replicate_person(&cluster, "forwarder", "late", workspace, scope)
        .await
        .unwrap();
    assert!(
        !cluster
            .members("reader", workspace)
            .contains(&late.public_identity())
    );
    assert_eq!(
        replicate_person(&cluster, "reader", "forwarder", workspace, scope)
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

    let forwarder = cluster.identity("forwarder");
    reader.remove_device(workspace, forwarder).unwrap();
    assert!(!cluster.members("reader", workspace).contains(&forwarder));
    // The real membership exchange now admits the author and runs promotion.
    // The removal of the forwarding peer was already accepted on the reader.
    cluster
        .replicate_membership("holder", "reader", workspace)
        .await;
    let members = cluster.members("reader", workspace);
    assert!(members.contains(&late.public_identity()));
    assert!(!members.contains(&forwarder));
    assert!(replay.next_page(1).unwrap().events.is_empty());

    // A current holder can still deliver the very same record through the normal path.
    assert_eq!(
        replicate_person(&cluster, "reader", "late", workspace, scope)
            .await
            .unwrap()
            .outcomes
            .applied,
        1
    );
    assert_eq!(replay.next_page(1).unwrap().events[0].record(), &delayed);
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

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R08, TEAM.SYS.TRANS-R09 (ADR 0063).
#[tokio::test]
async fn person_scope_missing_private_alpn_does_not_fall_back_or_consume_demand() {
    use crate::synchronization::{
        LogSessionError,
        blobs::{BlobScope, protocol},
        client,
    };
    use iroh::{
        endpoint::Connection,
        protocol::{AcceptError, DynProtocolHandler, ProtocolHandler},
    };
    use sha2::{Digest, Sha256};
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    #[derive(Debug)]
    struct ObservedBlobs(Box<dyn DynProtocolHandler>, Arc<AtomicUsize>);
    impl ProtocolHandler for ObservedBlobs {
        async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
            self.1.fetch_add(1, Ordering::Relaxed);
            self.0.accept(connection).await
        }
    }

    let cluster = SyncCluster::start_paused("optional-person-route", &["holder", "reader"]).await;
    let holder = cluster.node("holder");
    let reader = cluster.node("reader");
    let workspace = holder.create_workspace("Mixed routes").unwrap().id();
    link(&cluster, "holder", "reader", workspace).await;
    let scope = holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let private_scope = holder
        .create_person_scope(workspace, PACKAGE, OTHER_TOKEN)
        .unwrap();
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    assert!(
        !catalog_page(&cluster, "reader", "holder", workspace)
            .await
            .unwrap()
    );
    cluster.pause(&["reader", "holder"]).await;
    replicate_person(&cluster, "reader", "holder", workspace, private_scope)
        .await
        .unwrap();
    let record = holder
        .append_record(workspace, PACKAGE, "test", b"legacy route control")
        .unwrap();
    let private = put_person_fixture(holder, workspace, private_scope, b"private blob").await;
    let bytes = b"legacy blob";
    let mut input = tempfile::tempfile().unwrap();
    std::io::Write::write_all(&mut input, bytes).unwrap();
    std::io::Seek::rewind(&mut input).unwrap();
    let legacy = holder
        .put_blob(
            workspace,
            PACKAGE,
            "fixture",
            input,
            Sha256::digest(bytes).into(),
            bytes.len() as u64,
        )
        .await
        .unwrap();
    let secret = holder.state.lock().unwrap().secret_key.clone();
    holder.network.shutdown().await.unwrap();
    let ([workspace_records, _unused_person_records], observed) =
        client::package_sync_registration(holder.sync_services.clone());
    let [(blob_alpn, workspace_blobs), _unused_person_blobs] =
        protocol::registrations(holder.blob_services.clone());
    let blob_sessions = Arc::new(AtomicUsize::new(0));
    let (membership, _) = crate::membership_sync::membership_sync_registration_observed(
        holder.membership_replica.clone(),
    );
    let old = crate::network::Network::bind(
        secret,
        iroh::RelayMode::Disabled,
        true,
        vec![
            membership,
            workspace_records,
            (
                blob_alpn,
                Box::new(ObservedBlobs(workspace_blobs, blob_sessions.clone())),
            ),
        ],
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
    reader
        .retain_person_blobs(
            workspace,
            PACKAGE,
            private_scope,
            "fixture",
            vec![private],
            true,
        )
        .await
        .unwrap();
    reader
        .retain_blobs(workspace, PACKAGE, "fixture", vec![legacy], true)
        .await
        .unwrap();
    for (person, blob) in [(Some(private_scope), private), (None, legacy)] {
        let generation = {
            let state = reader.state.lock().unwrap();
            match person {
                Some(id) => state.connection.query_row("SELECT generation FROM blob_wakes JOIN blob_scopes USING(scope) WHERE person_scope_id=?1", [id.0], |row| row.get(0)),
                None => state.connection.query_row("SELECT generation FROM blob_wakes WHERE scope=?1", [crate::synchronization::scope_digest(PACKAGE, workspace)], |row| row.get(0)),
            }.unwrap()
        };
        let result = protocol::fetch(
            &reader.network,
            &reader.blob_services,
            BlobScope::new(workspace, PACKAGE, person),
            old.endpoint().addr(),
            generation,
            vec![holder.public_identity()],
        )
        .await;
        if person.is_some() {
            assert_eq!(result, Err(crate::BlobError::Closed));
            assert_eq!(blob_sessions.load(Ordering::Relaxed), 0);
            assert!(
                reader
                    .person_blob_status(workspace, PACKAGE, private_scope, vec![blob])
                    .await
                    .unwrap()
                    .iter()
                    .all(|status| status.state != crate::BlobState::Present)
            );
        } else {
            result.unwrap();
            assert_eq!(blob_sessions.load(Ordering::Relaxed), 1);
            assert_eq!(
                reader
                    .read_blob(workspace, PACKAGE, blob, 0, 64)
                    .await
                    .unwrap(),
                bytes
            );
        }
    }
    old.shutdown().await.unwrap();
    cluster.finish().await;
}

async fn put_person_fixture(
    core: &crate::CoreRuntime,
    workspace: crate::WorkspaceId,
    scope: PersonScopeId,
    bytes: &[u8],
) -> crate::BlobDescriptor {
    use sha2::{Digest, Sha256};
    let dir = super::cluster::cluster_root("person-blob-input");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("input");
    std::fs::write(&path, bytes).unwrap();
    core.put_person_blob(
        workspace,
        PACKAGE,
        scope,
        "shared owner name",
        std::fs::File::open(path).unwrap(),
        Sha256::digest(bytes).into(),
        bytes.len() as u64,
    )
    .await
    .unwrap()
}

async fn probe_person_blob(
    dialler: &crate::CoreRuntime,
    holder: &crate::CoreRuntime,
    workspace: crate::WorkspaceId,
    scope: PersonScopeId,
    blob: crate::BlobDescriptor,
    grant: crate::synchronization::SessionGrant,
    alpn: &[u8],
) -> Result<Vec<u8>, crate::BlobError> {
    // Drive the wire directly with the actual authenticated peer Endpoint:
    // a local dial gate must not hide a responder-side disclosure.
    let mut hello = vec![2];
    hello.extend_from_slice(workspace.as_bytes());
    hello.extend_from_slice(&scope.0);
    hello.extend_from_slice(&(PACKAGE.len() as u16).to_be_bytes());
    hello.extend_from_slice(PACKAGE.as_bytes());
    hello.extend_from_slice(&blob.id.0);
    hello.extend_from_slice(&blob.sha256);
    hello.extend_from_slice(&blob.size.to_be_bytes());
    hello.extend_from_slice(&0u64.to_be_bytes());
    hello.extend_from_slice(&grant.membership_version);
    hello.extend_from_slice(&grant.content_key_id.unwrap());
    crate::synchronization::blobs::protocol::probe(
        dialler.network.endpoint(),
        holder.endpoint_address_for_test(),
        hello,
        alpn,
    )
    .await
}

/// Verifies: TEAM.SYS.PKG-R25, TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R09 (ADR 0063).
#[tokio::test]
async fn person_scope_blobs_fetch_and_resume_only_from_the_owner() {
    let mut cluster = SyncCluster::start_paused(
        "person-blob-resume",
        &["holder", "reader", "manager", "other", "stranger"],
    )
    .await;
    let workspace = cluster
        .node("manager")
        .create_workspace("Blob Scope")
        .unwrap()
        .id();
    cluster.admit("manager", "holder", workspace).await;
    cluster.admit("manager", "other", workspace).await;
    link(&cluster, "holder", "reader", workspace).await;
    let holder = cluster.node("holder");
    let scope = holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let bytes = vec![37; 9 * 1024 * 1024];
    let blob = put_person_fixture(holder, workspace, scope, &bytes).await;
    use crate::synchronization::blobs::{
        BlobScope,
        protocol::{ALPN, PERSON_BLOBS_ALPN},
    };
    let grant = holder
        .blob_services
        .receiver
        .authority(
            cluster.identity("reader"),
            &BlobScope::new(workspace, PACKAGE, Some(scope)),
        )
        .unwrap()
        .grant;
    let unknown = PersonScopeId([11; 32]);
    for name in ["manager", "other", "stranger"] {
        let peer = cluster.node(name);
        assert_eq!(
            probe_person_blob(
                peer,
                holder,
                workspace,
                scope,
                blob,
                grant,
                PERSON_BLOBS_ALPN
            )
            .await,
            Ok(vec![0])
        );
        assert_eq!(
            probe_person_blob(
                peer,
                holder,
                workspace,
                unknown,
                blob,
                grant,
                PERSON_BLOBS_ALPN
            )
            .await,
            Ok(vec![0])
        );
        assert!(
            probe_person_blob(peer, holder, workspace, scope, blob, grant, ALPN)
                .await
                .is_err()
        );
    }
    let reader = cluster.node("reader");
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    catalog_page(&cluster, "reader", "holder", workspace)
        .await
        .unwrap();
    reader
        .retain_person_blobs(workspace, PACKAGE, scope, "fetch", vec![blob], true)
        .await
        .unwrap();
    assert_eq!(
        reader
            .person_blob_status(workspace, PACKAGE, scope, vec![blob])
            .await
            .unwrap()[0]
            .state,
        crate::BlobState::WaitingForKey
    );
    replicate_person(&cluster, "reader", "holder", workspace, scope)
        .await
        .unwrap();
    assert!(
        fetch_person_fixture(&cluster, "reader", "holder", workspace, scope)
            .await
            .unwrap()
    );
    assert_eq!(
        person_download_offset(cluster.node("reader")),
        8 * 1024 * 1024
    );
    assert_eq!(
        reader
            .read_person_blob(workspace, PACKAGE, scope, blob, 0, 1)
            .await,
        Err(crate::BlobError::NotPresent)
    );
    cluster.stop("reader").await;
    cluster.restart_paused("reader").await;
    let reader = cluster.node("reader");
    assert_eq!(person_download_offset(reader), 8 * 1024 * 1024);
    assert!(
        fetch_person_fixture(&cluster, "reader", "holder", workspace, scope)
            .await
            .unwrap()
    );
    assert!(
        !fetch_person_fixture(&cluster, "reader", "holder", workspace, scope)
            .await
            .unwrap()
    );
    let resumed = 8 * 1024 * 1024 - 128;
    // read_person_blob authenticates the complete envelope before returning
    // even one byte; sample both sides of the prior session boundary.
    assert_eq!(
        reader
            .read_person_blob(workspace, PACKAGE, scope, blob, resumed, 512)
            .await
            .unwrap(),
        bytes[resumed as usize..resumed as usize + 512]
    );
    cluster.finish().await;
}

fn person_download_offset(runtime: &crate::CoreRuntime) -> u64 {
    runtime
        .state
        .lock()
        .unwrap()
        .connection
        .query_row("SELECT offset FROM blob_downloads", [], |row| row.get(0))
        .unwrap()
}

/// Verifies: TEAM.SYS.PKG-R25, TEAM.SYS.TRANS-R09 (ADR 0063).
#[tokio::test]
async fn person_scope_blob_scope_mismatch_cannot_publish() {
    let cluster =
        SyncCluster::start_paused("person-blob-scope-binding", &["holder", "reader"]).await;
    let holder = cluster.node("holder");
    let workspace = holder.create_workspace("Blob Scopes").unwrap().id();
    link(&cluster, "holder", "reader", workspace).await;
    let a = holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let b = holder
        .create_person_scope(workspace, PACKAGE, OTHER_TOKEN)
        .unwrap();
    let first = put_person_fixture(holder, workspace, a, b"identical bytes").await;
    let second = put_person_fixture(holder, workspace, b, b"identical bytes").await;
    assert_ne!(first.id, second.id);
    assert_eq!(
        holder.read_blob(workspace, PACKAGE, first, 0, 1).await,
        Err(crate::BlobError::WaitingForKey)
    );
    assert_eq!(
        holder
            .read_person_blob(workspace, PACKAGE, b, first, 0, 1)
            .await,
        Err(crate::BlobError::NotPresent)
    );
    let reader = cluster.node("reader");
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    catalog_page(&cluster, "reader", "holder", workspace)
        .await
        .unwrap();
    replicate_person(&cluster, "reader", "holder", workspace, b)
        .await
        .unwrap();
    reader
        .retain_person_blobs(workspace, PACKAGE, b, "fetch", vec![first], true)
        .await
        .unwrap();
    assert!(
        fetch_person_fixture(&cluster, "reader", "holder", workspace, b)
            .await
            .unwrap()
    );
    assert_eq!(
        reader
            .read_person_blob(workspace, PACKAGE, b, first, 0, 1)
            .await,
        Err(crate::BlobError::NotPresent)
    );
    holder
        .release_person_blobs(workspace, PACKAGE, a, "shared owner name")
        .await
        .unwrap();
    assert_eq!(
        holder
            .read_person_blob(workspace, PACKAGE, b, second, 0, 1)
            .await
            .unwrap(),
        b"i"
    );
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R09 (ADR 0063).
#[tokio::test]
async fn person_scope_revocation_fences_blob_disclosure_and_promotion() {
    use crate::synchronization::peer_sessions::person_fence_for_test::Boundary;
    for (boundary, missing) in [
        (Boundary::BlobPossession, false),
        (Boundary::BlobPossession, true),
        (Boundary::BlobContinuation, false),
        (Boundary::PublishBlob, false),
    ] {
        let cluster =
            SyncCluster::start_paused("person-blob-fence", &["survivor", "removed"]).await;
        let survivor = cluster.node("survivor");
        let workspace = survivor.create_workspace("Blob Fence").unwrap().id();
        link(&cluster, "survivor", "removed", workspace).await;
        let (holder, reader) = if boundary == Boundary::PublishBlob {
            ("removed", "survivor")
        } else {
            ("survivor", "removed")
        };
        let scope = cluster
            .node(holder)
            .create_person_scope(workspace, PACKAGE, TOKEN)
            .unwrap();
        let mut blob = put_person_fixture(
            cluster.node(holder),
            workspace,
            scope,
            &vec![9; 1536 * 1024],
        )
        .await;
        if missing {
            blob.id = crate::BlobId([7; 32]);
        }
        let recipient = cluster.node(reader);
        drop(
            recipient
                .subscribe_person_scopes(workspace, PACKAGE)
                .unwrap(),
        );
        catalog_page(&cluster, reader, holder, workspace)
            .await
            .unwrap();
        replicate_person(&cluster, reader, holder, workspace, scope)
            .await
            .unwrap();
        recipient
            .retain_person_blobs(workspace, PACKAGE, scope, "fetch", vec![blob], true)
            .await
            .unwrap();
        let gate = survivor
            .sync_services
            .sessions
            .hold_person_boundary_for_test(boundary);
        let (outcome, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(
                fetch_person_fixture(&cluster, reader, holder, workspace, scope),
                async {
                    let held = gate.entered().await;
                    survivor
                        .remove_device(workspace, cluster.identity("removed"))
                        .unwrap();
                    assert!(
                        !cluster
                            .members("survivor", workspace)
                            .contains(&cluster.identity("removed"))
                    );
                    assert!(
                        held.release().await.is_none(),
                        "no prepared blob bytes or metadata admitted"
                    );
                }
            )
        })
        .await
        .unwrap_or_else(|_| panic!("timed out at {boundary:?}"));
        assert!(outcome.is_err());
        assert_eq!(
            recipient
                .read_person_blob(workspace, PACKAGE, scope, blob, 0, 1)
                .await,
            Err(crate::BlobError::NotPresent)
        );
        cluster.finish().await;
    }
}

async fn fetch_person_fixture(
    cluster: &SyncCluster,
    reader: &str,
    holder: &str,
    workspace: crate::WorkspaceId,
    scope: PersonScopeId,
) -> Result<bool, crate::BlobError> {
    let runtime = cluster.node(reader);
    runtime.assert_explicit_session_allowed_for_test(cluster.identity(holder));
    runtime
        .fetch_person_blob_session_for_test(workspace, PACKAGE, scope, cluster.identity(holder))
        .await
}

/// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R09 (ADR 0063).
#[tokio::test]
async fn person_scope_blob_route_never_falls_back_to_workspace_blobs() {
    use crate::synchronization::blobs::{BlobScope, protocol};
    let cluster =
        SyncCluster::start_paused("optional-person-blob-route", &["holder", "reader"]).await;
    let holder = cluster.node("holder");
    let reader = cluster.node("reader");
    let workspace = holder.create_workspace("Old Blob Route").unwrap().id();
    link(&cluster, "holder", "reader", workspace).await;
    let scope = holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    let blob = put_person_fixture(holder, workspace, scope, b"private").await;
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    catalog_page(&cluster, "reader", "holder", workspace)
        .await
        .unwrap();
    replicate_person(&cluster, "reader", "holder", workspace, scope)
        .await
        .unwrap();
    reader
        .retain_person_blobs(workspace, PACKAGE, scope, "fetch", vec![blob], true)
        .await
        .unwrap();
    cluster.pause(&["reader", "holder"]).await;
    let before = holder
        .blob_services
        .admission
        .accepted_from_for_test(reader.public_identity());
    let secret = holder.state.lock().unwrap().secret_key.clone();
    holder.network.shutdown().await.unwrap();
    let [workspace_blobs, _] = protocol::registrations(holder.blob_services.clone());
    let old = crate::network::Network::bind(
        secret,
        iroh::RelayMode::Disabled,
        true,
        vec![workspace_blobs],
    )
    .await
    .unwrap();
    let generation = reader
        .state
        .lock()
        .unwrap()
        .connection
        .query_row("SELECT generation FROM blob_wakes", [], |row| row.get(0))
        .unwrap();
    reader.assert_explicit_session_allowed_for_test(holder.public_identity());
    assert_eq!(
        protocol::fetch(
            &reader.network,
            &reader.blob_services,
            BlobScope::new(workspace, PACKAGE, Some(scope)),
            old.endpoint().addr(),
            generation,
            vec![holder.public_identity()]
        )
        .await,
        Err(crate::BlobError::Closed)
    );
    assert_eq!(
        holder
            .blob_services
            .admission
            .accepted_from_for_test(reader.public_identity()),
        before
    );
    assert_eq!(person_download_offset(reader), 0);
    old.shutdown().await.unwrap();
    cluster.finish().await;
}

/// Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R08, TEAM.SYS.TRANS-R09 (ADR 0063).
#[tokio::test]
async fn person_scope_scheduled_foreground_and_background_blobs_share_catalog_records_and_keys() {
    use crate::BlobState;
    let cluster =
        SyncCluster::start_paused("person-blob-schedule", &["holder", "reader", "member"]).await;
    let holder = cluster.node("holder");
    let reader = cluster.node("reader");
    let workspace = holder.create_workspace("Shared Schedule").unwrap().id();
    cluster.admit("holder", "member", workspace).await;
    link(&cluster, "holder", "reader", workspace).await;
    let scope = holder
        .create_person_scope(workspace, PACKAGE, TOKEN)
        .unwrap();
    drop(reader.subscribe_person_scopes(workspace, PACKAGE).unwrap());
    catalog_page(&cluster, "reader", "holder", workspace)
        .await
        .unwrap();
    replicate_person(&cluster, "reader", "holder", workspace, scope)
        .await
        .unwrap();
    let foreground = put_person_fixture(holder, workspace, scope, b"preferred").await;
    let background = put_person_fixture(holder, workspace, scope, b"ordinary").await;
    reader
        .retain_person_blobs(
            workspace,
            PACKAGE,
            scope,
            "background",
            vec![background],
            true,
        )
        .await
        .unwrap();
    reader
        .retain_person_blobs(
            workspace,
            PACKAGE,
            scope,
            "foreground",
            vec![foreground],
            false,
        )
        .await
        .unwrap();
    reader
        .prefer_person_blob_fetch(workspace, PACKAGE, scope, "foreground")
        .await
        .unwrap();
    let other_scope = holder
        .create_person_scope(workspace, PACKAGE, OTHER_TOKEN)
        .unwrap();
    let private_record = holder
        .append_person_record(workspace, PACKAGE, other_scope, "test", b"catalog work")
        .unwrap();
    let workspace_record = holder
        .append_record(workspace, PACKAGE, "test", b"workspace work")
        .unwrap();
    let _record_demand = reader.subscribe_records(workspace, PACKAGE, None).unwrap();

    let mut changes = reader
        .subscribe_person_blob_status(workspace, PACKAGE, scope)
        .unwrap();
    let gate = holder.sync_services.sessions.hold_person_boundary_for_test(
        crate::synchronization::peer_sessions::person_fence_for_test::Boundary::BlobPossession,
    );
    // Only one dialler; the holder still responds without a running scheduler.
    cluster.resume(&["reader"]);
    reader.sync_now_for_test();
    tokio::time::timeout(Duration::from_secs(20), async {
        let held = gate.entered().await;
        let status = reader
            .person_blob_status(workspace, PACKAGE, scope, vec![foreground, background])
            .await
            .unwrap();
        assert_eq!(
            [status[0].state, status[1].state],
            [BlobState::Fetching, BlobState::Queued]
        );
        assert!(held.release().await.is_some());
        loop {
            let status = reader
                .person_blob_status(workspace, PACKAGE, scope, vec![foreground, background])
                .await
                .unwrap();
            if status
                .iter()
                .all(|status| status.state == BlobState::Present)
            {
                break;
            }
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("both blob classes finish in the shared schedule");
    cluster
        .wait_until(
            "the next catalog pass discovers the second scope",
            Duration::from_secs(15),
            |_| {
                reader
                    .list_person_scopes(workspace, PACKAGE, None)
                    .unwrap()
                    .0
                    .contains(&other_scope)
            },
        )
        .await;
    cluster
        .observe_until(
            "Workspace demand delivers the record",
            Duration::from_secs(15),
            |_| cluster.record_count("reader", workspace, PACKAGE) == 1,
        )
        .await;
    let workspace_page = reader
        .subscribe_records(workspace, PACKAGE, None)
        .unwrap()
        .next_page(8)
        .unwrap();
    assert_eq!(
        workspace_page.events[0].record().record_id(),
        workspace_record.record_id()
    );
    let mut private = reader
        .subscribe_person_records(workspace, PACKAGE, other_scope, None)
        .unwrap();
    cluster
        .observe_until(
            "the new exact scope gets its key and record",
            Duration::from_secs(15),
            |_| {
                private
                    .next_page(8)
                    .unwrap()
                    .events
                    .iter()
                    .any(|entry| entry.record().record_id() == private_record.record_id())
            },
        )
        .await;
    let peers: i64 = reader
        .state
        .lock()
        .unwrap()
        .connection
        .query_row(
            "SELECT COUNT(*) FROM blob_peer_progress WHERE peer_public_identity != ?1",
            [holder.public_identity().as_bytes()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        peers, 0,
        "the unrelated Workspace Member was never selected for private blob work"
    );
    cluster.finish().await;
}
