use super::format::*;
use super::*;
use sha2::{Digest, Sha256};

#[test]
fn independent_golden_envelopes_match_the_frozen_v1_format() {
    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }
    let golden: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../contracts/package-capabilities/v1/blobs.golden.json"
    ))
    .unwrap();
    let key = ContentKey::from_column(vec![7; 32]).unwrap();
    for vector in golden["vectors"].as_array().unwrap() {
        let size = vector["size"].as_u64().unwrap();
        let plain = vec![19; size as usize];
        let encoded = seal(&key, [3; 32], [11; 16], &plain).unwrap();
        assert_eq!(hex(&encoded[..98]), vector["headerHex"].as_str().unwrap());
        assert_eq!(
            encoded.len() as u64,
            vector["encodedSize"].as_u64().unwrap()
        );
        assert_eq!(
            hex(blake3::hash(&encoded).as_bytes()),
            vector["blobId"].as_str().unwrap()
        );
        assert_eq!(
            hex(&Sha256::digest(&plain)),
            vector["sha256"].as_str().unwrap()
        );
        assert_eq!(
            hex(&reuse(&key, [3; 32], &plain)),
            vector["reuse"].as_str().unwrap()
        );
        assert_eq!(
            hex(&encoded[98..encoded.len().min(162)]),
            vector["firstSegmentPrefixHex"].as_str().unwrap()
        );
    }
    let plain = b"independent seals";
    assert_ne!(
        seal(&key, [3; 32], [1; 16], plain).unwrap(),
        seal(&key, [3; 32], [2; 16], plain).unwrap()
    );
}

#[test]
fn envelope_bounds_and_all_bindings_are_authenticated() {
    let key = ContentKey::from_column(vec![7; 32]).unwrap();
    for size in [0, 1, 65535, 65536, 65537, 16 * 1024 * 1024] {
        let plain = vec![19; size];
        let encoded = seal(&key, [3; 32], [11; 16], &plain).unwrap();
        let descriptor = BlobDescriptor {
            id: BlobId(*blake3::hash(&encoded).as_bytes()),
            sha256: Sha256::digest(&plain).into(),
            size: size as u64,
        };
        assert_eq!(encoded.len() as u64, encoded_size(size as u64).unwrap());
        if size == 16 * 1024 * 1024 {
            assert_eq!(encoded.len(), 16_789_602);
        }
        assert_eq!(
            open(&key, [3; 32], descriptor, &encoded)
                .unwrap()
                .as_slice(),
            plain
        );
        for offset in [0, 5, 6, 38, 70, 78, 82, 97, 98, encoded.len() - 1] {
            let mut changed = encoded.clone();
            changed[offset] ^= 1;
            let mut claimed = descriptor;
            claimed.id = BlobId(*blake3::hash(&changed).as_bytes());
            assert!(
                open(&key, [3; 32], claimed, &changed).is_err(),
                "offset {offset}, size {size}"
            );
        }
        let mut wrong = descriptor;
        wrong.sha256[0] ^= 1;
        assert!(open(&key, [3; 32], wrong, &encoded).is_err());
        wrong = descriptor;
        wrong.size += 1;
        assert!(open(&key, [3; 32], wrong, &encoded).is_err());
        wrong = descriptor;
        wrong.id.0[0] ^= 1;
        assert!(open(&key, [3; 32], wrong, &encoded).is_err());
        assert!(
            open(
                &ContentKey::from_column(vec![8; 32]).unwrap(),
                [3; 32],
                descriptor,
                &encoded
            )
            .is_err()
        );
        assert!(open(&key, [4; 32], descriptor, &encoded).is_err());
        for bytes in [
            &encoded[..encoded.len() - 1],
            &[encoded.as_slice(), &[0]].concat(),
        ] {
            let mut claimed = descriptor;
            claimed.id = BlobId(*blake3::hash(bytes).as_bytes());
            assert!(open(&key, [3; 32], claimed, bytes).is_err());
        }
        if size >= 131072 {
            let mut changed = encoded.clone();
            let segment = 65536 + 48;
            let (a, b) = changed[98..].split_at_mut(segment);
            a.swap_with_slice(&mut b[..segment]);
            let mut claimed = descriptor;
            claimed.id = BlobId(*blake3::hash(&changed).as_bytes());
            assert!(open(&key, [3; 32], claimed, &changed).is_err());
        }
    }
}
