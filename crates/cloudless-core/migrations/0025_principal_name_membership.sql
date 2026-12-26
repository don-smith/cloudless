CREATE TABLE principal_name_membership (
    workspace_id BLOB PRIMARY KEY NOT NULL CHECK(length(workspace_id)=16),
    membership_version BLOB NOT NULL CHECK(length(membership_version)=32),
    witness_count INTEGER NOT NULL CHECK(witness_count BETWEEN 0 AND 1024),
    FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
