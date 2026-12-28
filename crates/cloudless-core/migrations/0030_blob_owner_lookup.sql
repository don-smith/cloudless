-- The primary key starts with (scope, owner). Retention, fetch scheduling and
-- collection also look up all owners of one blob, irrespective of owner name.
CREATE INDEX IF NOT EXISTS blob_owners_by_blob ON blob_owners(scope, id, fetch);
-- The usual background-only queue can take its first eligible item in order.
CREATE INDEX IF NOT EXISTS blob_foreground_owners ON blob_owners(scope, id)
    WHERE foreground = 1 AND fetch = 1;
CREATE INDEX IF NOT EXISTS blob_download_order ON blob_downloads(scope, last_attempt, id);
CREATE INDEX IF NOT EXISTS blob_reserved_bytes ON blob_downloads(reserved) WHERE reserved > 0;
