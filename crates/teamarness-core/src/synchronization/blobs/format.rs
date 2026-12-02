use super::*;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;
const HEADER: usize = 98;
const SEGMENT: usize = 65_536;
// Fixed v1 KDF labels. Changing either label changes the envelope format.
const SEAL_LABEL: &[u8] = b"teamarness.blobs/sealing/v1\0";
const REUSE_LABEL: &[u8] = b"teamarness.blobs/reuse/v1\0";
fn derive(key: &ContentKey, scope: [u8; 32], label: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut h = blake3::Hasher::new_keyed(key.expose());
    h.update(label);
    h.update(&scope);
    h.update(&key.id());
    Zeroizing::new(*h.finalize().as_bytes())
}
pub(super) fn reuse(key: &ContentKey, scope: [u8; 32], plain: &[u8]) -> [u8; 32] {
    *blake3::keyed_hash(&derive(key, scope, REUSE_LABEL), plain).as_bytes()
}
pub(super) fn encoded_size(size: u64) -> Result<u64, BlobError> {
    if size > MAX_PLAIN {
        return Err(BlobError::InvalidInput);
    }
    Ok(98 + size + size.div_ceil(SEGMENT as u64).max(1) * 48)
}
fn binding(header: &[u8], index: u64, length: usize) -> [u8; 32] {
    let mut h = blake3::Hasher::new();
    h.update(header);
    h.update(&index.to_be_bytes());
    h.update(&(length as u32).to_be_bytes());
    *h.finalize().as_bytes()
}
fn nonce(prefix: &[u8], index: u64) -> [u8; 24] {
    let mut n = [0; 24];
    n[..16].copy_from_slice(prefix);
    n[16..].copy_from_slice(&index.to_be_bytes());
    n
}
pub(super) fn seal(
    key: &ContentKey,
    scope: [u8; 32],
    prefix: [u8; 16],
    plain: &[u8],
) -> Result<Vec<u8>, BlobError> {
    let mut out = Vec::with_capacity(encoded_size(plain.len() as u64)? as usize);
    out.extend_from_slice(b"TBLOB\x01");
    out.extend_from_slice(&scope);
    out.extend_from_slice(&key.id());
    out.extend_from_slice(&(plain.len() as u64).to_be_bytes());
    out.extend_from_slice(&(SEGMENT as u32).to_be_bytes());
    out.extend_from_slice(&prefix);
    let header = out.clone();
    let sealing = derive(key, scope, SEAL_LABEL);
    for index in 0..plain.len().div_ceil(SEGMENT).max(1) {
        let start = index * SEGMENT;
        let part = &plain[start..(start + SEGMENT).min(plain.len())];
        let mut bound = Zeroizing::new(Vec::with_capacity(32 + part.len()));
        bound.extend_from_slice(&binding(&header, index as u64, part.len()));
        bound.extend_from_slice(part);
        let encrypted = p2panda_encryption::crypto::xchacha20::x_aead_encrypt(
            &sealing,
            &bound,
            nonce(&prefix, index as u64),
            None,
        )
        .map_err(|_| BlobError::Integrity)?;
        out.extend_from_slice(&encrypted);
    }
    Ok(out)
}
pub(super) fn open(
    key: &ContentKey,
    scope: [u8; 32],
    blob: BlobDescriptor,
    encoded: &[u8],
) -> Result<Zeroizing<Vec<u8>>, BlobError> {
    if encoded.len() as u64 != encoded_size(blob.size)?
        || encoded.len() < HEADER
        || encoded[..6] != *b"TBLOB\x01"
        || encoded[6..38] != scope
        || encoded[38..70] != key.id()
        || encoded[70..78] != blob.size.to_be_bytes()
        || encoded[78..82] != (SEGMENT as u32).to_be_bytes()
        || blake3::hash(encoded).as_bytes() != &blob.id.0
    {
        return Err(BlobError::Integrity);
    }
    let sealing = derive(key, scope, SEAL_LABEL);
    let header = &encoded[..HEADER];
    let mut cursor = HEADER;
    let mut plain = Zeroizing::new(Vec::with_capacity(blob.size as usize));
    for index in 0..(blob.size as usize).div_ceil(SEGMENT).max(1) {
        let length = (blob.size as usize - plain.len()).min(SEGMENT);
        let end = cursor + length + 48;
        let bound = Zeroizing::new(
            p2panda_encryption::crypto::xchacha20::x_aead_decrypt(
                &sealing,
                &encoded[cursor..end],
                nonce(&header[82..98], index as u64),
                None,
            )
            .map_err(|_| BlobError::Integrity)?,
        );
        if bound.len() != length + 32 || bound[..32] != binding(header, index as u64, length) {
            return Err(BlobError::Integrity);
        }
        plain.extend_from_slice(&bound[32..]);
        cursor = end;
    }
    if cursor != encoded.len()
        || plain.len() as u64 != blob.size
        || <[u8; 32]>::from(Sha256::digest(plain.as_slice())) != blob.sha256
    {
        return Err(BlobError::Integrity);
    }
    Ok(plain)
}
