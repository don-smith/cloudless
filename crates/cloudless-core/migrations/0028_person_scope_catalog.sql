CREATE INDEX person_scope_geneses_catalog
    ON person_scope_geneses(workspace_id, package_identity, owner_person_id, person_scope_id);

CREATE TABLE person_scope_catalog_interests (
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id) CHECK (length(workspace_id) = 16),
    package_identity TEXT NOT NULL,
    owner_person_id BLOB NOT NULL CHECK (length(owner_person_id) = 32),
    wake_generation INTEGER NOT NULL DEFAULT 1 CHECK (wake_generation > 0),
    PRIMARY KEY (workspace_id, package_identity, owner_person_id)
) STRICT;

CREATE TABLE person_scope_catalog_progress (
    workspace_id BLOB NOT NULL,
    package_identity TEXT NOT NULL,
    owner_person_id BLOB NOT NULL,
    peer_public_identity BLOB NOT NULL CHECK (length(peer_public_identity) = 32),
    after_scope_id BLOB CHECK (length(after_scope_id) = 32),
    consumed_generation INTEGER NOT NULL CHECK (consumed_generation >= 0),
    PRIMARY KEY (workspace_id, package_identity, owner_person_id, peer_public_identity),
    FOREIGN KEY (workspace_id, package_identity, owner_person_id)
        REFERENCES person_scope_catalog_interests(workspace_id, package_identity, owner_person_id)
        ON DELETE CASCADE
) STRICT;
