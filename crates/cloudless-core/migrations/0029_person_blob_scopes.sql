-- Keep dependent tables, tokens, offsets and filesystem identities unchanged.
CREATE TABLE blob_scopes_0029 (
    scope BLOB PRIMARY KEY CHECK(length(scope)=32),
    workspace_id BLOB NOT NULL REFERENCES workspaces(workspace_id),
    package TEXT NOT NULL,
    person_scope_id BLOB UNIQUE REFERENCES person_scope_geneses(person_scope_id)
) STRICT;
INSERT INTO blob_scopes_0029(scope,workspace_id,package)
    SELECT scope,workspace_id,package FROM blob_scopes;
DROP TABLE blob_scopes;
ALTER TABLE blob_scopes_0029 RENAME TO blob_scopes;
CREATE UNIQUE INDEX blob_workspace_scope ON blob_scopes(workspace_id,package)
    WHERE person_scope_id IS NULL;
CREATE INDEX blob_scopes_workspace ON blob_scopes(workspace_id);
