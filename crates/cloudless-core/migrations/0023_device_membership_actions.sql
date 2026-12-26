-- Keep old action indexes and canonical bytes; allow attach device (7),
-- remove device (8), and whole-Person revocation by group (9).
CREATE TABLE membership_operations_v23 (
    operation_id BLOB PRIMARY KEY CHECK (length(operation_id) = 32),
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id),
    author_public_identity BLOB NOT NULL CHECK (length(author_public_identity) = 32),
    authored_at_unix_ms INTEGER NOT NULL,
    action INTEGER NOT NULL CHECK (action IN (0, 1, 2, 3, 4, 5, 6, 7, 8, 9)),
    canonical_envelope BLOB NOT NULL UNIQUE
) STRICT;

INSERT INTO membership_operations_v23 (
    operation_id, workspace_id, author_public_identity, authored_at_unix_ms, action,
    canonical_envelope
)
SELECT operation_id, workspace_id, author_public_identity, authored_at_unix_ms, action,
       canonical_envelope
FROM membership_operations;

DROP TRIGGER membership_operations_no_update;
DROP TRIGGER membership_operations_no_delete;
DROP TRIGGER membership_dependencies_no_delete;
DROP TABLE membership_operations;
ALTER TABLE membership_operations_v23 RENAME TO membership_operations;

CREATE TRIGGER membership_operations_no_update
BEFORE UPDATE ON membership_operations BEGIN
    SELECT RAISE(ABORT, 'canonical membership operations are append-only');
END;

CREATE TRIGGER membership_operations_no_delete
BEFORE DELETE ON membership_operations
WHEN NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace_id = OLD.workspace_id) BEGIN
    SELECT RAISE(ABORT, 'canonical membership operations are append-only');
END;

CREATE TRIGGER membership_dependencies_no_delete
BEFORE DELETE ON membership_dependencies
WHEN NOT EXISTS (
    SELECT 1 FROM workspace_deletions d
    JOIN membership_operations o ON o.workspace_id = d.workspace_id
    WHERE o.operation_id = OLD.operation_id
) BEGIN
    SELECT RAISE(ABORT, 'canonical membership dependencies are append-only');
END;
