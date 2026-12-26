-- Draft offers did not authorize one-step redemption. Keep the canonical
-- membership operations and local import receipts; retire all draft offers.
DROP TABLE device_pairing_offers;
CREATE TABLE device_pairing_offers (
    token_id BLOB PRIMARY KEY CHECK (length(token_id) = 32),
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id),
    issuer BLOB NOT NULL CHECK (length(issuer) = 32),
    person_group BLOB NOT NULL REFERENCES membership_operations(operation_id),
    expires_at_unix_ms INTEGER NOT NULL,
    recipient BLOB CHECK (length(recipient) = 32),
    attachment BLOB UNIQUE REFERENCES membership_operations(operation_id),
    CHECK ((recipient IS NULL) = (attachment IS NULL))
) STRICT;
