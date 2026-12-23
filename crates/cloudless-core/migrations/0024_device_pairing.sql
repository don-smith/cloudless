CREATE TABLE device_pairing_offers (
    token_id BLOB PRIMARY KEY CHECK (length(token_id) = 32),
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id),
    issuer BLOB NOT NULL CHECK (length(issuer) = 32),
    person_group BLOB NOT NULL REFERENCES membership_operations(operation_id),
    expires_at_unix_ms INTEGER NOT NULL,
    claimant BLOB CHECK (length(claimant) = 32),
    declined INTEGER NOT NULL DEFAULT 0 CHECK (declined IN (0, 1)),
    attachment BLOB UNIQUE REFERENCES membership_operations(operation_id),
    CHECK (claimant IS NOT NULL OR (declined = 0 AND attachment IS NULL)),
    CHECK (declined = 0 OR attachment IS NULL)
) STRICT;

CREATE TABLE device_pairing_imports (
    workspace_id BLOB PRIMARY KEY REFERENCES workspaces(workspace_id),
    token_id BLOB NOT NULL UNIQUE CHECK (length(token_id) = 32),
    attachment BLOB NOT NULL UNIQUE REFERENCES membership_operations(operation_id)
) STRICT;
