CREATE TABLE shared_records (
    ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id TEXT NOT NULL UNIQUE,
    order_key TEXT NOT NULL,
    author TEXT NOT NULL,
    purpose TEXT NOT NULL,
    signature TEXT NOT NULL,
    sealed_record BLOB NOT NULL,
    disposition TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE shared_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), cursor TEXT, show_archived INTEGER NOT NULL DEFAULT 0);
INSERT INTO shared_state(singleton) VALUES(1);
-- Opaque lifecycle state only. Shared titles, paths and descriptors are rebuilt by opening
-- sealed_records; never persist their plaintext in this Package database.
CREATE TABLE snapshot_owners (
    snapshot_id TEXT PRIMARY KEY REFERENCES shared_records(record_id),
    removed INTEGER NOT NULL DEFAULT 0,
    dirty INTEGER NOT NULL DEFAULT 1,
    policy_version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE snapshot_index (
    snapshot_id TEXT PRIMARY KEY REFERENCES shared_records(record_id),
    root_id TEXT NOT NULL,
    archived INTEGER NOT NULL,
    order_key TEXT NOT NULL
);
