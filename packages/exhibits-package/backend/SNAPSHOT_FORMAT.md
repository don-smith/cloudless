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

No trailing bytes or other flag/kind/version encoding is valid. IDs/titles,
paths/types, entry presence, descriptor consistency, file counts and byte totals
use the Package's existing content rules. A maximum title is 120 Unicode scalar
values (480 UTF-8 bytes); non-file fields occupy at most 784 bytes, below the
reserved 1,024-byte budget. A maximum manifest is 202,784 bytes, below 203,024.
Signers/purposes and historical attribution are validated after authenticated
opening. A Snapshot requires a Person; an archive permits Person or Agent.
Ancestry resolves through earlier Order Keys in the same Exhibit ID/root.

`src/snapshots/tests.rs` freezes independent literal Snapshot/archive vectors.
The system `exhibits_ports_proof` independently builds the maximum manifest and
passes it through actual Core sealing and credited Host/Backend replay. The
Package persists only sealed records plus opaque projection/lifecycle metadata.
