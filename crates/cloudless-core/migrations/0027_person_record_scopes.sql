-- Catalog identity is independent of key and journal presence. The genesis
-- envelope holds immutable attribution; its ID is not a Workspace scope digest.
CREATE TABLE person_scope_geneses (
    person_scope_id BLOB PRIMARY KEY CHECK (length(person_scope_id) = 32),
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id),
    package_identity TEXT NOT NULL,
    owner_person_id BLOB NOT NULL CHECK (length(owner_person_id) = 32),
    genesis BLOB NOT NULL CHECK (length(genesis) > 64),
    UNIQUE (person_scope_id, workspace_id, package_identity),
    UNIQUE (person_scope_id, workspace_id, package_identity, owner_person_id)
) STRICT;
CREATE INDEX person_scope_geneses_workspace ON person_scope_geneses(workspace_id);
CREATE TRIGGER person_scope_geneses_no_update BEFORE UPDATE ON person_scope_geneses BEGIN
    SELECT RAISE(ABORT, 'Person scope genesis is immutable');
END;
CREATE TRIGGER person_scope_geneses_no_delete BEFORE DELETE ON person_scope_geneses
WHEN NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace_id = OLD.workspace_id) BEGIN
    SELECT RAISE(ABORT, 'Person scope genesis is immutable');
END;

CREATE TABLE person_scope_create_operations (
    installation BLOB NOT NULL CHECK (length(installation) = 32),
    workspace_id BLOB NOT NULL,
    package_identity TEXT NOT NULL,
    owner_person_id BLOB NOT NULL,
    token BLOB NOT NULL CHECK (length(token) = 16),
    person_scope_id BLOB NOT NULL UNIQUE,
    PRIMARY KEY (installation, workspace_id, package_identity, owner_person_id, token),
    FOREIGN KEY (person_scope_id, workspace_id, package_identity, owner_person_id)
        REFERENCES person_scope_geneses(person_scope_id, workspace_id, package_identity, owner_person_id)
        ON DELETE CASCADE
) STRICT;

-- Preserve referenced table names, including in the append-only triggers on
-- other tables. The migration runner disables foreign keys until commit.
PRAGMA legacy_alter_table=ON;
CREATE TABLE new_sync_scopes (
    scope_id BLOB PRIMARY KEY CHECK (length(scope_id) = 32),
    package_identity TEXT NOT NULL,
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id),
    journal_id BLOB NOT NULL CHECK (length(journal_id) = 16),
    content_key_id BLOB NOT NULL CHECK (length(content_key_id) = 32),
    content_key BLOB NOT NULL CHECK (length(content_key) = 32),
    person_scope_id BLOB UNIQUE,
    FOREIGN KEY (person_scope_id, workspace_id, package_identity)
        REFERENCES person_scope_geneses(person_scope_id, workspace_id, package_identity)
) STRICT;
INSERT INTO new_sync_scopes(scope_id,package_identity,workspace_id,journal_id,content_key_id,content_key)
    SELECT scope_id,package_identity,workspace_id,journal_id,content_key_id,content_key FROM sync_scopes;
DROP TABLE sync_scopes;
ALTER TABLE new_sync_scopes RENAME TO sync_scopes;
CREATE UNIQUE INDEX sync_scopes_workspace_pair ON sync_scopes(package_identity,workspace_id)
    WHERE person_scope_id IS NULL;
CREATE INDEX sync_scopes_workspace ON sync_scopes(workspace_id);

CREATE TABLE new_sync_scope_key_demands (
    scope_id BLOB PRIMARY KEY CHECK (length(scope_id) = 32),
    package_identity TEXT NOT NULL,
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id) CHECK (length(workspace_id) = 16),
    demand_generation INTEGER NOT NULL DEFAULT 1 CHECK (demand_generation > 0),
    person_scope_id BLOB UNIQUE,
    FOREIGN KEY (person_scope_id, workspace_id, package_identity)
        REFERENCES person_scope_geneses(person_scope_id, workspace_id, package_identity)
) STRICT;
INSERT INTO new_sync_scope_key_demands(scope_id,package_identity,workspace_id,demand_generation)
    SELECT scope_id,package_identity,workspace_id,demand_generation FROM sync_scope_key_demands;
DROP TABLE sync_scope_key_demands;
ALTER TABLE new_sync_scope_key_demands RENAME TO sync_scope_key_demands;
PRAGMA legacy_alter_table=OFF;
CREATE UNIQUE INDEX sync_scope_key_demands_workspace_pair ON sync_scope_key_demands(package_identity,workspace_id)
    WHERE person_scope_id IS NULL;
CREATE INDEX sync_scope_key_demands_workspace ON sync_scope_key_demands(workspace_id);
