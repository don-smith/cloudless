use super::*;

#[test]
fn publication_capture_survives_updates_restart_and_blocks_delete_until_cancelled() {
    let dir = tempfile::tempdir().unwrap();
    let store = ExhibitStore::open(dir.path(), system_clock()).unwrap();
    let hash = store.write_whole(b"selected").unwrap();
    let author = Author {
        kind: "person",
        identity: "11".repeat(32),
    };
    let mut update = DraftUpdate {
        author: author.clone(),
        id: "site".into(),
        title: "Selected".into(),
        entry: "index.html".into(),
        files: vec![("index.html".into(), hash.clone())],
        expected_revision: Some(0),
    };
    store.update_draft(&update).unwrap();
    let h = store.history("site", None).unwrap();
    let request = crate::snapshots::PublishRequest {
        exhibit_id: "site".into(),
        incarnation: h.incarnation.clone(),
        revision: 1,
        operation_id: "aa".repeat(16),
    };
    let intent = store.capture_publication(&request, &author, None).unwrap();
    update.title = "Later private".into();
    update.expected_revision = Some(1);
    store.update_draft(&update).unwrap();
    assert_eq!(
        store.delete("site", None),
        Err(ExhibitsError::PublicationPending)
    );
    assert_eq!(
        store.capture_publication(&request, &author, None).unwrap(),
        intent
    );
    let mut different = request.clone();
    different.operation_id = "bb".repeat(16);
    assert_eq!(
        store.capture_publication(&different, &author, None),
        Err(ExhibitsError::PublicationPending)
    );
    different.operation_id = request.operation_id.clone();
    different.revision = 2;
    assert_eq!(
        store.capture_publication(&different, &author, None),
        Err(ExhibitsError::OperationConflict)
    );
    drop(store);
    let store = ExhibitStore::open(dir.path(), system_clock()).unwrap();
    let saved = store
        .command_intent(&request.operation_id)
        .unwrap()
        .unwrap();
    assert_eq!(saved, intent);
    assert_eq!(saved.capture.as_ref().unwrap().title, "Selected");
    store
        .cancel_publication(&request.operation_id, &author)
        .unwrap();
    assert!(store.delete("site", None).unwrap());
    assert_eq!(
        store
            .capture_publication(&request, &author, None)
            .unwrap()
            .state,
        "cancelled"
    );
    assert!(store.list(None, 64).unwrap().drafts.is_empty());
}

#[test]
fn continuation_preserves_history_guards_and_renamed_provenance_without_invalid_ancestry() {
    let dir = tempfile::tempdir().unwrap();
    let store = ExhibitStore::open(dir.path(), system_clock()).unwrap();
    let mut source = crate::snapshots::tests::snapshot();
    let hash = store.write_whole(b"continued").unwrap();
    source.files[0].sha256 = hash;
    source.files[0].size = 9;
    let author = Author {
        kind: "agent",
        identity: "22".repeat(32),
    };
    let mut r = crate::snapshots::ContinueRequest {
        snapshot_id: "33".repeat(32),
        exhibit_id: "renamed".into(),
        incarnation: None,
        expected_revision: 0,
        operation_id: "44".repeat(16),
        title: None,
    };
    assert_eq!(
        store
            .commit_continuation(&r, &source, &r.snapshot_id, &author)
            .unwrap(),
        1
    );
    let first = store.history("renamed", None).unwrap();
    r.expected_revision = 1;
    r.incarnation = Some(first.incarnation.clone());
    r.operation_id = "55".repeat(16);
    assert_eq!(
        store
            .commit_continuation(&r, &source, &r.snapshot_id, &author)
            .unwrap(),
        2
    );
    assert_eq!(
        store
            .commit_continuation(&r, &source, &r.snapshot_id, &author)
            .unwrap(),
        2
    );
    let mut stale = r.clone();
    stale.operation_id = "66".repeat(16);
    assert_eq!(
        store.commit_continuation(&stale, &source, &r.snapshot_id, &author),
        Err(ExhibitsError::RevisionConflict { current: 2 })
    );
    assert_eq!(store.history("renamed", None).unwrap().revisions.len(), 2);
    let publish = crate::snapshots::PublishRequest {
        exhibit_id: "renamed".into(),
        incarnation: first.incarnation.clone(),
        revision: 1,
        operation_id: "77".repeat(16),
    };
    assert_eq!(
        store.publication_lineage(&publish).unwrap(),
        None,
        "a historical renamed continuation is also a first root, not an invalid renamed child"
    );
    store
        .restore(
            "renamed",
            &first.incarnation,
            1,
            2,
            &"88".repeat(16),
            &author,
        )
        .unwrap();
    let mut publish = publish;
    publish.revision = 3;
    assert_eq!(store.publication_lineage(&publish).unwrap(), None);
    store.delete("renamed", None).unwrap();
    assert_eq!(
        store
            .commit_continuation(&r, &source, &r.snapshot_id, &author)
            .unwrap(),
        2
    );
    assert!(store.list(None, 64).unwrap().drafts.is_empty());
}

#[test]
fn continuation_refuses_a_corrupted_existing_plaintext_file_without_committing_a_draft() {
    let dir = tempfile::tempdir().unwrap();
    let store = ExhibitStore::open(dir.path(), system_clock()).unwrap();
    let hash = store.write_whole(b"verified").unwrap();
    let mut source = crate::snapshots::tests::snapshot();
    source.files[0].sha256 = hash.clone();
    source.files[0].size = 8;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            store.complete_path(&hash),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
    }
    fs::write(store.complete_path(&hash), b"tampered").unwrap();
    let r = crate::snapshots::ContinueRequest {
        snapshot_id: "33".repeat(32),
        exhibit_id: "copy".into(),
        incarnation: None,
        expected_revision: 0,
        operation_id: "44".repeat(16),
        title: None,
    };
    assert_eq!(
        store.commit_continuation(
            &r,
            &source,
            &r.snapshot_id,
            &Author {
                kind: "person",
                identity: "11".repeat(32)
            }
        ),
        Err(ExhibitsError::ContentMismatch)
    );
    assert!(store.list(None, 64).unwrap().drafts.is_empty());
}

/// "Continue under a new name" titles the new Exhibit with that name; the title is validated.
#[test]
fn continuation_uses_a_requested_title_within_the_title_limits() {
    let dir = tempfile::tempdir().unwrap();
    let store = ExhibitStore::open(dir.path(), system_clock()).unwrap();
    let mut source = crate::snapshots::tests::snapshot();
    let hash = store.write_whole(b"continued").unwrap();
    source.files[0].sha256 = hash;
    source.files[0].size = 9;
    let author = Author {
        kind: "person",
        identity: "11".repeat(32),
    };
    let mut r = crate::snapshots::ContinueRequest {
        snapshot_id: "33".repeat(32),
        exhibit_id: "q1-plan".into(),
        incarnation: None,
        expected_revision: 0,
        operation_id: "44".repeat(16),
        title: Some(" ".into()),
    };
    assert_eq!(
        store.commit_continuation(&r, &source, &r.snapshot_id, &author),
        Err(ExhibitsError::InvalidTitle)
    );
    assert!(store.list(None, 64).unwrap().drafts.is_empty());
    r.title = Some("Q1 plan".into());
    assert_eq!(
        store
            .commit_continuation(&r, &source, &r.snapshot_id, &author)
            .unwrap(),
        1
    );
    let history = store.history("q1-plan", None).unwrap();
    assert_eq!(history.revisions[0].title, "Q1 plan");
    assert_ne!(source.title, "Q1 plan");
}
