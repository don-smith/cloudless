-- The existing Draft row is the current head; history starts at its known revision.
ALTER TABLE drafts ADD COLUMN incarnation TEXT NOT NULL DEFAULT '';
UPDATE drafts SET incarnation = lower(hex(randomblob(16)));
CREATE UNIQUE INDEX drafts_incarnation ON drafts(incarnation);

CREATE TABLE draft_revisions (
    incarnation TEXT NOT NULL REFERENCES drafts(incarnation) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision > 0),
    title TEXT NOT NULL,
    entry TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by_kind TEXT NOT NULL CHECK (updated_by_kind IN ('person','agent')),
    updated_by TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('update','restore','migration')),
    source_revision INTEGER,
    PRIMARY KEY (incarnation, revision)
) STRICT;
CREATE TABLE revision_files (
    incarnation TEXT NOT NULL,
    revision INTEGER NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    PRIMARY KEY (incarnation, revision, path),
    FOREIGN KEY (incarnation, revision) REFERENCES draft_revisions ON DELETE CASCADE
) STRICT;
CREATE INDEX revision_files_content ON revision_files(sha256);
INSERT INTO draft_revisions
SELECT incarnation, revision, title, entry, updated_at, updated_by_kind, updated_by, 'migration', NULL FROM drafts;
INSERT INTO revision_files
SELECT d.incarnation, d.revision, f.path, f.sha256, f.size FROM drafts d JOIN draft_files f ON f.draft_id=d.id;

-- Minimal receipts outlive deletion. They contain no manifest or file bytes.
CREATE TABLE local_command_receipts (
    operation_id TEXT PRIMARY KEY NOT NULL,
    payload_digest TEXT NOT NULL,
    result TEXT NOT NULL
) STRICT;
-- All plaintext retention, including later durable operation captures, uses this view.
CREATE TABLE operation_files (
    operation_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY(operation_id, sha256)
) STRICT;
CREATE VIEW live_content_references AS
SELECT sha256 FROM revision_files UNION SELECT sha256 FROM operation_files;
