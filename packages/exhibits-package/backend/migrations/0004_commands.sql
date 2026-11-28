ALTER TABLE snapshot_owners ADD COLUMN close_pending INTEGER NOT NULL DEFAULT 0 CHECK(close_pending IN (0,1));
-- Local captures are private Draft state, not a second shared-content journal.
CREATE TABLE command_intents (
    operation_id TEXT PRIMARY KEY NOT NULL,
    payload_digest TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('publish','archive')),
    author TEXT NOT NULL,
    principal TEXT,
    draft_id TEXT,
    incarnation TEXT,
    revision INTEGER,
    branch INTEGER,
    capture TEXT,
    canonical BLOB,
    state TEXT NOT NULL CHECK(state IN ('captured','ready','admitted','committed','complete','cancelled')),
    admitted_generation TEXT,
    record_id TEXT,
    root_id TEXT,
    error_code TEXT
) STRICT;
CREATE UNIQUE INDEX one_pending_publication ON command_intents(draft_id)
WHERE kind='publish' AND state NOT IN ('complete','cancelled');
CREATE TABLE revision_lineage (
    incarnation TEXT NOT NULL,
    revision INTEGER NOT NULL,
    snapshot_id TEXT,
    root_id TEXT,
    provenance_snapshot TEXT,
    provenance_root TEXT,
    PRIMARY KEY(incarnation,revision),
    FOREIGN KEY(incarnation,revision) REFERENCES draft_revisions ON DELETE CASCADE
) STRICT;
CREATE TABLE draft_lineage (
    incarnation TEXT PRIMARY KEY NOT NULL REFERENCES drafts(incarnation) ON DELETE CASCADE,
    branch INTEGER NOT NULL DEFAULT 0,
    snapshot_id TEXT,
    root_id TEXT
) STRICT;
INSERT INTO draft_lineage(incarnation) SELECT incarnation FROM drafts;
-- Operation descriptors are stored as each safe import returns. Lost replies reuse Core's
-- verified local content; canonical bytes are fixed before append admission.
CREATE TABLE publication_blobs (
    operation_id TEXT NOT NULL REFERENCES command_intents(operation_id),
    sha256 TEXT NOT NULL,
    blob_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY(operation_id,sha256)
) STRICT;
