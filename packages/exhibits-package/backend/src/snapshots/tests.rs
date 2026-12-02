use super::*;
use crate::domain::{MAX_FILE_BYTES, MAX_FILES};

pub(crate) fn snapshot() -> Snapshot {
    Snapshot {
        author: "11".repeat(32),
        nonce: [0x22; 16],
        edited_at: None,
        root: None,
        base: None,
        exhibit_id: "demo".into(),
        title: "Demo".into(),
        entry: "index.html".into(),
        files: vec![SnapshotFile {
            path: "index.html".into(),
            blob_id: "33".repeat(32),
            sha256: "44".repeat(32),
            size: 7,
        }],
    }
}

#[test]
fn canonical_snapshot_and_archive_match_independent_vectors() {
    // Independently assembled wire fields, not the production encoder.
    let expected = concat!(
        "54455848420101",
        "1111111111111111111111111111111111111111111111111111111111111111",
        "22222222222222222222222222222222",
        "00",
        "000464656d6f",
        "000444656d6f",
        "000a696e6465782e68746d6c",
        "0001",
        "000a696e6465782e68746d6c",
        "3333333333333333333333333333333333333333333333333333333333333333",
        "4444444444444444444444444444444444444444444444444444444444444444",
        "0000000000000007"
    );
    let record = DomainRecord::Snapshot(snapshot());
    assert_eq!(crate::store::hex(&record.encode().unwrap()), expected);
    assert_eq!(
        DomainRecord::decode(&record.encode().unwrap()).unwrap(),
        record
    );
    for (offset, value) in [(0, 0), (5, 2), (6, 4), (55, 2), (56, 255), (57, 255)] {
        let mut invalid = record.encode().unwrap();
        invalid[offset] = value;
        assert!(DomainRecord::decode(&invalid).is_err(), "offset {offset}");
    }
    let archive = DomainRecord::Archive {
        author: "11".repeat(32),
        target: "33".repeat(32),
        archived: true,
        operation_id: [0x55; 16],
    };
    let expected = format!(
        "54455848420102{}{}01{}",
        "11".repeat(32),
        "33".repeat(32),
        "55".repeat(16)
    );
    assert_eq!(crate::store::hex(&archive.encode().unwrap()), expected);
    assert_eq!(
        DomainRecord::decode(&archive.encode().unwrap()).unwrap(),
        archive
    );
}

#[test]
fn maximum_snapshot_and_strict_decoder_obey_bounds() {
    let mut s = snapshot();
    s.exhibit_id = "a".repeat(48);
    s.title = "🦀".repeat(120);
    s.root = Some("aa".repeat(32));
    s.base = Some("bb".repeat(32));
    s.files = (0..MAX_FILES)
        .map(|i| SnapshotFile {
            path: format!("{i:04}{}.html", "x".repeat(119)),
            blob_id: format!("{i:064x}"),
            sha256: "44".repeat(32),
            size: if i < 4 { MAX_FILE_BYTES } else { 0 },
        })
        .collect();
    s.entry = s.files[0].path.clone();
    let bytes = DomainRecord::Snapshot(s.clone()).encode().unwrap();
    assert!(bytes.len() <= 203_024);
    assert_eq!(bytes.len(), 202_784);
    let mut timed = s.clone();
    timed.edited_at = Some(i64::MAX as u64);
    assert_eq!(
        DomainRecord::Snapshot(timed).encode().unwrap().len(),
        202_792
    );
    assert_eq!(
        DomainRecord::decode(&bytes).unwrap(),
        DomainRecord::Snapshot(s.clone())
    );
    for end in (0..200)
        .chain((200..bytes.len()).step_by(202))
        .chain([bytes.len() - 1])
    {
        assert!(
            DomainRecord::decode(&bytes[..end]).is_err(),
            "truncated {end}"
        );
    }
    let mut trailing = bytes.clone();
    trailing.push(0);
    assert!(DomainRecord::decode(&trailing).is_err());
    for invalid in 0..8 {
        let mut s = s.clone();
        match invalid {
            0 => s.files.swap(0, 1),
            1 => s.files[1] = s.files[0].clone(),
            2 => s.entry = "absent.html".into(),
            3 => s.root = None,
            4 => s.files[0].size += 1,
            5 => s.files[4].size = 1,
            6 => s.files[0].path = "../escape.html".into(),
            _ => s.author = "bad".into(),
        };
        assert!(DomainRecord::Snapshot(s).encode().is_err());
    }
}

#[test]
fn a_snapshot_with_an_edit_time_is_kind_3_and_legacy_kind_1_still_decodes() {
    let mut s = snapshot();
    s.edited_at = Some(1_793_000_000_123);
    // Kind 3 is kind 1 with the u64 edit time right after the nonce.
    let expected = concat!(
        "54455848420103",
        "1111111111111111111111111111111111111111111111111111111111111111",
        "22222222222222222222222222222222",
        "000001a17720ca7b",
        "00",
        "000464656d6f",
        "000444656d6f",
        "000a696e6465782e68746d6c",
        "0001",
        "000a696e6465782e68746d6c",
        "3333333333333333333333333333333333333333333333333333333333333333",
        "4444444444444444444444444444444444444444444444444444444444444444",
        "0000000000000007"
    );
    let record = DomainRecord::Snapshot(s.clone());
    let bytes = record.encode().unwrap();
    assert_eq!(crate::store::hex(&bytes), expected);
    assert_eq!(DomainRecord::decode(&bytes).unwrap(), record);
    assert_eq!(record.purpose(), crate::snapshots::codec::SNAPSHOT_PURPOSE);
    let legacy = DomainRecord::Snapshot(snapshot()).encode().unwrap();
    assert_eq!(legacy[6], 1);
    assert_eq!(
        DomainRecord::decode(&legacy).unwrap(),
        DomainRecord::Snapshot(snapshot())
    );
    s.edited_at = Some(u64::MAX);
    assert!(DomainRecord::Snapshot(s).encode().is_err());
    let mut overflow = bytes.clone();
    overflow[55..63].copy_from_slice(&u64::MAX.to_be_bytes());
    assert!(DomainRecord::decode(&overflow).is_err());
}
