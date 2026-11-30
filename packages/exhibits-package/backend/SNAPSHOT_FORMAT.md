# Snapshot record format, version 1

All integers are unsigned big endian. Text is exact UTF-8, prefixed with a u16
byte length. Hashes and signer keys are raw 32 bytes, not hexadecimal text.
Every record begins `TEXHB`, byte `1` (version), then one kind byte.

- **Kind 1**, purpose `exhibit.snapshot`: author key, 16-byte nonce, ancestry
  flag (0: neither reference; 1: root then base Record IDs), Exhibit ID, title,
  entry path, u16 file count, then files in strictly increasing path order.
  Each file is path, Blob ID, plaintext SHA-256, u64 plaintext size.
- **Kind 2**, purpose `exhibit.snapshot.archive`: author key, target Snapshot
  Record ID, archived byte (exactly 0 or 1), 16-byte operation ID.
- **Kind 3**, purpose `exhibit.snapshot`: kind 1 with a u64 edit time right
  after the nonce. The time is when the author last edited the shared revision,
  in Unix milliseconds by the author's clock, at most `i64::MAX`. It is
  author-asserted and orders the Person UI's revision list only; nothing trusts
  it. Publications record kind 3. Kind 1 stays valid for earlier Snapshots and
  for publications captured before the edit time was recorded.

No trailing bytes or other flag/kind/version encoding is valid. IDs/titles,
paths/types, entry presence, descriptor consistency, file counts and byte totals
use the Package's existing content rules. A maximum title is 120 Unicode scalar
values (480 UTF-8 bytes); non-file fields occupy at most 792 bytes, below the
reserved 1,024-byte budget. A maximum manifest is 202,792 bytes (202,784 as kind 1), below 203,024.
Signers/purposes and historical attribution are validated after authenticated
opening. A Snapshot requires a Person; an archive permits Person or Agent.
Ancestry resolves through earlier Order Keys in the same Exhibit ID/root.

`src/snapshots/tests.rs` freezes independent literal Snapshot/archive vectors.
The system `exhibits_ports_proof` independently builds the maximum manifest and
passes it through actual Core sealing and credited Host/Backend replay. The
Package persists only sealed records plus opaque projection/lifecycle metadata.
