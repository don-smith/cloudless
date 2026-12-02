use super::projection::{Opened, Projection};
use super::tests::snapshot;
use super::*;
use teamarness_package_sdk::capabilities::principals::{AuthorResolution, PrincipalKind};
fn input(n: u8, order: u8, mut domain: DomainRecord) -> Opened {
    if let DomainRecord::Snapshot(snapshot) = &mut domain {
        snapshot.nonce = [n; 16];
    }
    Opened {
        id: format!("{n:064x}"),
        order: format!("{order:082x}"),
        author: domain.author().into(),
        purpose: domain.purpose().into(),
        domain: Ok(domain),
        attribution: AuthorResolution::Resolved {
            principal_id: "aa".repeat(32),
            kind: PrincipalKind::Person,
        },
    }
}
fn child(base: u8) -> DomainRecord {
    let mut s = snapshot();
    s.root = Some(format!("{:064x}", 1));
    s.base = Some(format!("{base:064x}"));
    DomainRecord::Snapshot(s)
}
fn archive(target: u8, op: u8, archived: bool) -> DomainRecord {
    DomainRecord::Archive {
        author: "11".repeat(32),
        target: format!("{target:064x}"),
        operation_id: [op; 16],
        archived,
    }
}

#[test]
fn projection_permutations_keep_siblings_conflicts_archive_and_defaults() {
    let records = vec![
        input(1, 1, DomainRecord::Snapshot(snapshot())),
        input(2, 2, child(1)),
        input(3, 3, child(1)),
        input(4, 4, DomainRecord::Snapshot(snapshot())),
        input(5, 5, archive(3, 5, true)),
        input(6, 6, archive(4, 6, true)),
    ];
    fn permutations(
        prefix: Vec<Opened>,
        rest: Vec<Opened>,
        expected: &mut Option<Projection>,
        count: &mut usize,
    ) {
        if rest.is_empty() {
            let mut p = Projection::default();
            for r in prefix {
                p.inputs.insert(r.id.clone(), r.clone());
                p.rebuild();
                p.inputs.insert(r.id.clone(), r);
                p.rebuild();
            }
            if let Some(expected) = expected {
                assert_eq!(p.snapshots, expected.snapshots);
                assert_eq!(p.dispositions, expected.dispositions);
            } else {
                *expected = Some(p);
            }
            *count += 1;
            return;
        }
        for i in 0..rest.len() {
            let mut next = prefix.clone();
            next.push(rest[i].clone());
            let mut rest = rest.clone();
            rest.remove(i);
            permutations(next, rest, expected, count);
        }
    }
    let mut expected = None;
    let mut count = 0;
    permutations(vec![], records, &mut expected, &mut count);
    assert_eq!(count, 720);
    let p = expected.unwrap();
    assert_eq!(p.snapshots.len(), 4);
    assert!(p.snapshots.values().all(|s| s.conflict));
    assert!(p.snapshots[&format!("{:064x}", 2)].default_visible);
    assert!(p.snapshots[&format!("{:064x}", 3)].historical_newest);
    assert!(!p.snapshots[&format!("{:064x}", 4)].default_visible);
}

#[test]
fn late_authors_invalid_ancestry_agents_and_operation_conflicts_are_local() {
    let mut p = Projection::default();
    let mut root = input(1, 1, DomainRecord::Snapshot(snapshot()));
    root.attribution = AuthorResolution::Unknown;
    p.inputs.insert(root.id.clone(), root.clone());
    p.inputs
        .insert(format!("{:064x}", 2), input(2, 2, child(1)));
    p.rebuild();
    assert!(p.snapshots.is_empty());
    root.attribution = AuthorResolution::Resolved {
        principal_id: "aa".repeat(32),
        kind: PrincipalKind::Person,
    };
    p.inputs.insert(root.id.clone(), root.clone());
    p.rebuild();
    assert_eq!(p.snapshots.len(), 2);
    let mut a = input(3, 3, archive(2, 3, true));
    a.attribution = AuthorResolution::Resolved {
        principal_id: "bb".repeat(32),
        kind: PrincipalKind::Agent,
    };
    p.inputs.insert(a.id.clone(), a);
    p.rebuild();
    assert!(p.snapshots[&format!("{:064x}", 2)].archived);
    let mut agent = input(4, 4, DomainRecord::Snapshot(snapshot()));
    agent.attribution = AuthorResolution::Resolved {
        principal_id: "bb".repeat(32),
        kind: PrincipalKind::Agent,
    };
    p.inputs.insert(agent.id.clone(), agent);
    let bad = input(5, 5, child(6));
    p.inputs.insert(bad.id.clone(), bad);
    p.inputs
        .insert(format!("{:064x}", 6), input(6, 6, child(5)));
    p.inputs
        .insert(format!("{:064x}", 7), input(7, 7, archive(2, 3, false)));
    p.rebuild();
    assert_eq!(
        p.dispositions[&format!("{:064x}", 4)],
        "snapshot_requires_person"
    );
    assert_eq!(p.dispositions[&format!("{:064x}", 5)], "invalid_ancestry");
    assert_eq!(p.dispositions[&format!("{:064x}", 3)], "operation_conflict");
    assert!(!p.snapshots[&format!("{:064x}", 2)].archived);
    root.attribution = AuthorResolution::Ambiguous;
    p.inputs.insert(root.id.clone(), root);
    p.rebuild();
    assert!(p.snapshots.is_empty());
}

#[test]
fn forged_or_unattributed_operation_claim_cannot_quarantine_another_authors_archive() {
    let mut p = Projection::default();
    for r in [
        input(1, 1, DomainRecord::Snapshot(snapshot())),
        input(2, 2, archive(1, 7, true)),
    ] {
        p.inputs.insert(r.id.clone(), r);
    }
    let mut forged = input(3, 3, archive(1, 7, false));
    forged.author = "99".repeat(32);
    p.inputs.insert(forged.id.clone(), forged);
    p.rebuild();
    assert!(p.snapshots[&format!("{:064x}", 1)].archived);
    assert_eq!(p.dispositions[&format!("{:064x}", 2)], "ready");
    assert_eq!(
        p.dispositions[&format!("{:064x}", 3)],
        "signer_or_purpose_mismatch"
    );
}

#[test]
fn known_non_snapshot_targets_are_quarantined_while_missing_targets_wait() {
    let mut p = Projection::default();
    for r in [
        input(1, 1, DomainRecord::Snapshot(snapshot())),
        input(2, 2, archive(1, 2, true)),
        input(3, 3, archive(2, 3, true)),
        input(4, 4, archive(9, 4, true)),
    ] {
        p.inputs.insert(r.id.clone(), r);
    }
    p.inputs
        .insert(format!("{:064x}", 5), input(5, 5, child(2)));
    p.rebuild();
    assert_eq!(p.dispositions[&format!("{:064x}", 3)], "invalid_target");
    assert_eq!(p.dispositions[&format!("{:064x}", 4)], "waiting_for_target");
    assert_eq!(p.dispositions[&format!("{:064x}", 5)], "invalid_ancestry");
    assert_eq!(p.snapshots.len(), 1);
}

#[test]
fn deliberate_archive_unarchive_archive_is_not_duplicate_delivery() {
    let mut p = Projection::default();
    let root = input(1, 1, DomainRecord::Snapshot(snapshot()));
    p.inputs.insert(root.id.clone(), root);
    for (id, archived) in [(2, true), (3, false), (4, true)] {
        let action = input(id, id, archive(1, id, archived));
        p.inputs.insert(action.id.clone(), action.clone());
        p.rebuild();
        assert_eq!(p.snapshots[&format!("{:064x}", 1)].archived, archived);
        p.inputs.insert(action.id.clone(), action);
        p.rebuild();
        assert_eq!(p.snapshots[&format!("{:064x}", 1)].archived, archived);
    }
    assert!(!p.snapshots[&format!("{:064x}", 1)].default_visible);
    let mut restarted = Projection {
        inputs: p.inputs.clone(),
        ..Projection::default()
    };
    restarted.rebuild();
    assert_eq!(restarted.snapshots, p.snapshots);
}
