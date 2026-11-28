ALTER TABLE blob_owners ADD COLUMN foreground INTEGER NOT NULL DEFAULT 0 CHECK(foreground IN (0,1));
CREATE TABLE blob_wakes (
 scope BLOB PRIMARY KEY REFERENCES blob_scopes(scope) ON DELETE CASCADE,
 generation INTEGER NOT NULL,
 foreground_turn INTEGER NOT NULL DEFAULT 1 CHECK(foreground_turn IN (0,1))
) STRICT;
-- Tokens fence a released/recreated demand. Offsets commit only after file sync.
CREATE TABLE blob_downloads (
 scope BLOB NOT NULL REFERENCES blob_scopes(scope) ON DELETE CASCADE,
 id BLOB NOT NULL CHECK(length(id)=32),
 token BLOB NOT NULL CHECK(length(token)=16),
 size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 16777216),
 offset INTEGER NOT NULL DEFAULT 0 CHECK(offset BETWEEN 0 AND 16789602),
 reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved BETWEEN 0 AND 16789602),
 state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','fetching','unavailable','failed')),
 reason TEXT NOT NULL DEFAULT 'none' CHECK(reason IN ('none','no_peer','storage','integrity','capacity')),
 last_attempt INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(scope,id),
 UNIQUE(token)
) STRICT;
CREATE TABLE blob_attempts (
 scope BLOB NOT NULL,
 id BLOB NOT NULL,
 peer BLOB NOT NULL CHECK(length(peer)=32),
 generation INTEGER NOT NULL,
 PRIMARY KEY(scope,id,peer),
 FOREIGN KEY(scope,id) REFERENCES blob_downloads(scope,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE blob_partial_cleanup (
 token BLOB PRIMARY KEY CHECK(length(token)=16),
 reserved INTEGER NOT NULL CHECK(reserved BETWEEN 0 AND 16789602)
) STRICT;
CREATE TRIGGER blob_download_cleanup BEFORE DELETE ON blob_downloads BEGIN
 INSERT OR IGNORE INTO blob_partial_cleanup(token,reserved) VALUES(OLD.token,OLD.reserved);
END;
CREATE TABLE blob_peer_progress (
 scope BLOB NOT NULL REFERENCES blob_scopes(scope) ON DELETE CASCADE,
 peer_public_identity BLOB NOT NULL CHECK(length(peer_public_identity)=32),
 consumed_generation INTEGER NOT NULL,
 PRIMARY KEY(scope,peer_public_identity)
) STRICT;
INSERT INTO blob_wakes(scope,generation) SELECT DISTINCT scope,1 FROM blob_owners WHERE fetch=1;
INSERT INTO blob_downloads(scope,id,token,size)
 SELECT scope,id,randomblob(16),size FROM blob_owners o WHERE fetch=1
 AND NOT EXISTS(SELECT 1 FROM blob_files f WHERE f.scope=o.scope AND f.id=o.id) GROUP BY scope,id;
