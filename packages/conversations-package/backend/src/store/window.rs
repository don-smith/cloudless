use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::{ConversationStore, MessageRow, StoreError, lock, rerr};
use crate::domain::{PAGE_SIZE, row_message};

pub(super) const TARGET_SQL: &str = "SELECT m.message_id,m.order_key,m.author,m.record_id,r.sealed_record,m.ingestion_ordinal FROM messages m JOIN records r ON r.record_id=m.record_id WHERE m.channel_id=?1 AND m.message_id=?2";
pub(super) const OLDER_SQL: &str = "SELECT m.message_id,m.order_key,m.author,m.record_id,r.sealed_record,m.ingestion_ordinal FROM messages m JOIN records r ON r.record_id=m.record_id WHERE m.channel_id=?1 AND m.order_key<?2 ORDER BY m.order_key DESC LIMIT ?3";
pub(super) const NEWER_SQL: &str = "SELECT m.message_id,m.order_key,m.author,m.record_id,r.sealed_record,m.ingestion_ordinal FROM messages m JOIN records r ON r.record_id=m.record_id WHERE m.channel_id=?1 AND m.order_key>?2 ORDER BY m.order_key ASC LIMIT ?3";

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Direction {
    Older,
    Newer,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WindowCursor {
    pub version: u8,
    pub channel: String,
    pub epoch: String,
    pub direction: Direction,
    pub position: String,
}

pub(crate) enum WindowQuery {
    Around(String),
    Continue(WindowCursor),
}

pub(crate) struct RawWindow {
    pub epoch: String,
    pub revision: u64,
    /// Nearest first, with the target first on jumps. Payload trimming must retain a contiguous range.
    pub rows: Vec<MessageRow>,
    pub more_older: bool,
    pub more_newer: bool,
    pub resync: bool,
}

impl ConversationStore {
    /// Indexed target lookup and at most 34 neighbor rows, all under one projection watermark.
    pub(crate) fn window_rows(
        &self,
        channel: &str,
        query: WindowQuery,
        limit: usize,
    ) -> Result<RawWindow, StoreError> {
        let inner = lock(&self.inner)?;
        let hidden: Option<Option<String>> = inner
            .conn
            .query_row(
                "SELECT hidden_order FROM channels WHERE channel_id=?1",
                [channel],
                |row| row.get(0),
            )
            .optional()
            .map_err(rerr)?;
        match hidden {
            None => return Err(StoreError::UnknownChannel),
            Some(Some(_)) => return Err(StoreError::HiddenChannel),
            Some(None) => {}
        }
        let (epoch, revision): (String, i64) = inner
            .conn
            .query_row(
                "SELECT epoch,revision FROM history_state WHERE singleton=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(rerr)?;
        let mut result = RawWindow {
            epoch,
            revision: revision as u64,
            rows: Vec::new(),
            more_older: false,
            more_newer: false,
            resync: false,
        };
        let limit = limit.clamp(1, PAGE_SIZE);
        let neighbors = |position: &str,
                         direction: Direction,
                         count: usize|
         -> Result<Vec<MessageRow>, StoreError> {
            let sql = if direction == Direction::Older {
                OLDER_SQL
            } else {
                NEWER_SQL
            };
            inner
                .conn
                .prepare(sql)
                .map_err(rerr)?
                .query_map(params![channel, position, count as i64], row_message)
                .map_err(rerr)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(rerr)
        };
        match query {
            WindowQuery::Around(id) => {
                let target = inner
                    .conn
                    .query_row(TARGET_SQL, params![channel, id], row_message)
                    .optional()
                    .map_err(rerr)?;
                let Some(target) = target else {
                    // A missing Message still opens its known Channel, with one bounded head page.
                    let mut statement = inner.conn.prepare("SELECT m.message_id,m.order_key,m.author,m.record_id,r.sealed_record,m.ingestion_ordinal FROM messages m JOIN records r ON r.record_id=m.record_id WHERE m.channel_id=?1 ORDER BY m.order_key DESC LIMIT ?2").map_err(rerr)?;
                    result.rows = statement
                        .query_map(params![channel, (limit + 1) as i64], row_message)
                        .map_err(rerr)?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(rerr)?;
                    result.more_older = result.rows.len() > limit;
                    result.rows.truncate(limit);
                    return Ok(result);
                };
                let older_count = (limit - 1) / 2;
                let newer_count = limit - 1 - older_count;
                let mut older = neighbors(&target.1, Direction::Older, older_count + 1)?;
                let mut newer = neighbors(&target.1, Direction::Newer, newer_count + 1)?;
                result.more_older = older.len() > older_count;
                result.more_newer = newer.len() > newer_count;
                older.truncate(older_count);
                newer.truncate(newer_count);
                result.rows.push(target);
                let mut older = older.into_iter();
                let mut newer = newer.into_iter();
                loop {
                    let a = older.next();
                    let b = newer.next();
                    if a.is_none() && b.is_none() {
                        break;
                    }
                    result.rows.extend(a);
                    result.rows.extend(b);
                }
            }
            WindowQuery::Continue(cursor) => {
                if cursor.epoch != result.epoch {
                    result.resync = true;
                    return Ok(result);
                }
                result.rows = neighbors(&cursor.position, cursor.direction, limit + 1)?;
                let more = result.rows.len() > limit;
                result.rows.truncate(limit);
                // The opposite side is already loaded by the caller.
                result.more_older = cursor.direction == Direction::Older && more;
                result.more_newer = cursor.direction == Direction::Newer && more;
            }
        }
        Ok(result)
    }
}
