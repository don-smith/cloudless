# Sealed blob format 1

This reference fixes the binary envelope used by ADR 0051. All integers are unsigned big-endian values. A Blob ID is BLAKE3 of the entire encoded envelope, including the header.

## Header

The header is exactly 98 bytes:

| Offset | Width | Value |
|---|---|---|
| 0 | 5 | ASCII `TBLOB` |
| 5 | 1 | Version `1` |
| 6 | 32 | Existing record scope digest |
| 38 | 32 | Content Key ID: BLAKE3 of the Content Key |
| 70 | 8 | Plaintext byte length, 0 through 16,777,216 |
| 78 | 4 | Segment size, exactly 65,536 |
| 82 | 16 | Random nonce prefix |

## Key derivation and segments

For each derived key, the BLAKE3 key is the existing 32-byte Content Key. The input is `label || scopeDigest || contentKeyId` with no lengths or separators beyond the label's final NUL:

- Sealing label: UTF-8 `teamarness.blobs/sealing/v1` followed by byte `00`.
- Private reuse label: UTF-8 `teamarness.blobs/reuse/v1` followed by byte `00`.

The reuse index is keyed BLAKE3 of the complete plaintext under the derived reuse key. It is Installation-local bookkeeping, not a replicated plaintext identity.

There are `max(1, ceil(plaintextLength / 65536))` segments. Segment index starts at zero. The XChaCha20-Poly1305 nonce is `noncePrefix || index:u64`. Each encrypted segment contains `bindingDigest || plaintextSegment`, followed by the primitive's 16-byte tag. There is no associated-data argument. The 32-byte binding digest is BLAKE3 of `exactHeader || index:u64 || segmentPlaintextLength:u32`.

Segment plaintext length is 65,536 except the last segment, whose length is the remaining plaintext. The sole segment of an empty file has length zero. No segment-length prefix or footer is encoded. Encoded size is `98 + plaintextLength + 48 * segmentCount`: 146 bytes for empty content and 16,789,602 bytes for maximum content.

Opening verifies the complete envelope hash against the expected Blob ID, exact header, each authenticated binding, segment count, total length and expected plaintext SHA-256. Wrong scope, key, order, length, version, truncation or trailing bytes is a refusal. Reads authenticate the actual complete file again; no cached verification verdict survives file changes.

## Independent vectors

[`blobs.golden.json`](blobs.golden.json) contains public test keys and expectations for empty, exact-boundary, boundary-plus-one and maximum-sized content. The standalone reference encoder in `crates/teamarness-core/examples/blob_vectors.rs` constructs its own header, KDF input, binding and segments without calling production blob code. Regenerate its output with `cargo run --locked -p teamarness-core --example blob_vectors`. Compare the output before replacing the fixture; production format tests compare their results to the frozen fixture.
