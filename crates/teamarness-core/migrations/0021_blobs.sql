-- A namespace exists independently of key acquisition but cannot outlive its
-- Workspace. Foreign keys fence late blocking publication after local erasure.
CREATE TABLE IF NOT EXISTS blob_scopes (
    scope BLOB PRIMARY KEY CHECK(length(scope)=32),
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id),
    package TEXT NOT NULL,
    UNIQUE(workspace_id,package)
) STRICT;
CREATE TABLE IF NOT EXISTS blob_cleanup (
    scope BLOB NOT NULL CHECK(length(scope)=32),
    id BLOB NOT NULL CHECK(length(id)=32),
    PRIMARY KEY(scope,id)
) STRICT;
-- Only complete verified envelopes enter blob_files. Desired references may
-- precede availability and do not require a Content Key to be present.
CREATE TABLE IF NOT EXISTS blob_files (
    scope BLOB NOT NULL REFERENCES blob_scopes(scope) CHECK(length(scope)=32),
    id BLOB NOT NULL CHECK(length(id)=32),
    sha256 BLOB NOT NULL CHECK(length(sha256)=32),
    size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 16777216),
    reuse BLOB NOT NULL CHECK(length(reuse)=32),
    PRIMARY KEY(scope,id)
) STRICT;
CREATE INDEX IF NOT EXISTS blob_reuse ON blob_files(scope,reuse);
CREATE TABLE IF NOT EXISTS blob_owners (
    scope BLOB NOT NULL REFERENCES blob_scopes(scope) CHECK(length(scope)=32),
    owner TEXT NOT NULL CHECK(length(CAST(owner AS BLOB)) BETWEEN 1 AND 128),
    id BLOB NOT NULL CHECK(length(id)=32),
    sha256 BLOB NOT NULL CHECK(length(sha256)=32),
    size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 16777216),
    fetch INTEGER NOT NULL CHECK(fetch IN (0,1)),
    PRIMARY KEY(scope,owner,id)
) STRICT;
CREATE TABLE IF NOT EXISTS blob_owner_versions (
    scope BLOB NOT NULL REFERENCES blob_scopes(scope) CHECK(length(scope)=32),
    owner TEXT NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY(scope,owner)
) STRICT;
-- Unowned file rows remain until confirmed unlink and directory sync. They
-- and blob_cleanup are durable retry markers, not claims of availability.
