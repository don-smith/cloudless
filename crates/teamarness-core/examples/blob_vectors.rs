//! Independent v1 fixture encoder. No production blob code is called.
//! Run: cargo run --locked -p teamarness-core --example blob_vectors
use p2panda_core::Hash;
use sha2::{Digest, Sha256};
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn main() {
    let content_key = [7u8; 32];
    let scope = [3u8; 32];
    let key_id = Hash::digest(content_key);
    let derive = |label: &[u8]| {
        let message = [label, scope.as_slice(), key_id.as_bytes()].concat();
        *blake3::keyed_hash(&content_key, &message).as_bytes()
    };
    let sealing = derive(b"teamarness.blobs/sealing/v1\0");
    let reuse = derive(b"teamarness.blobs/reuse/v1\0");
    let mut vectors = Vec::new();
    for length in [0usize, 65536, 65537, 16777216] {
        let plain = vec![19u8; length];
        let mut header = b"TBLOB\x01".to_vec();
        header.extend(scope);
        header.extend(key_id.as_bytes());
        header.extend((length as u64).to_be_bytes());
        header.extend(65536u32.to_be_bytes());
        header.extend([11u8; 16]);
        let mut envelope = header.clone();
        for index in 0..length.div_ceil(65536).max(1) {
            let start = index * 65536;
            let part = &plain[start..(start + 65536).min(length)];
            let binding = Hash::digest(
                [
                    header.as_slice(),
                    &(index as u64).to_be_bytes(),
                    &(part.len() as u32).to_be_bytes(),
                ]
                .concat(),
            );
            let authenticated = [binding.as_bytes().as_slice(), part].concat();
            let mut nonce = [11u8; 24];
            nonce[16..].copy_from_slice(&(index as u64).to_be_bytes());
            envelope.extend(
                p2panda_encryption::crypto::xchacha20::x_aead_encrypt(
                    &sealing,
                    &authenticated,
                    nonce,
                    None,
                )
                .unwrap(),
            );
        }
        vectors.push(serde_json::json!({"size":length,"encodedSize":envelope.len(),"headerHex":hex(&header),"blobId":hex(Hash::digest(&envelope).as_bytes()),"sha256":hex(&Sha256::digest(&plain)),"reuse":hex(blake3::keyed_hash(&reuse,&plain).as_bytes()),"firstSegmentPrefixHex":hex(&envelope[98..envelope.len().min(162)])}));
    }
    println!("{}",serde_json::to_string_pretty(&serde_json::json!({"version":1,"contentKeyHex":hex(&content_key),"scopeHex":hex(&scope),"noncePrefixHex":hex(&[11u8;16]),"plaintextByte":19,"sealingKeyHex":hex(&sealing),"reuseKeyHex":hex(&reuse),"vectors":vectors})).unwrap());
}
