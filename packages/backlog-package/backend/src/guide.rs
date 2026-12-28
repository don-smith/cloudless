//! Runtime advice for the Backlog Ports (1.2). Statuses, priorities, defaults and limits come
//! from the constants that enforce them.

use std::fmt::Write as _;

use serde_json::{Value as JsonValue, json};

use super::ports::{MAX_CANDIDATES, MAX_PAGE, PORT_PAYLOAD_BYTES};
use crate::domain::{DEFAULT_PRIORITY, DEFAULT_STATUS, MAX_BODY, MAX_TITLE, Priority, Status};

/// What each status means, in listing order.
pub(super) fn status_meaning(status: Status) -> &'static str {
    match status {
        Status::NotReady => "not yet specified enough to start",
        Status::Ready => "specified, can be started",
        Status::InProgress => "someone is working on it",
        Status::Done => "finished",
        Status::Cancelled => "closed, and will not be done",
    }
}

pub(super) fn response() -> JsonValue {
    let mut statuses = String::new();
    for status in Status::ALL {
        let _ = writeln!(
            statuses,
            "- `{}`: {}.",
            status.as_str(),
            status_meaning(status)
        );
    }
    let priorities = Priority::ALL
        .iter()
        .map(|priority| format!("`{}`", priority.as_str()))
        .collect::<Vec<_>>()
        .join(", ");
    let markdown = format!(
        r#"# Backlog Port guide

## Internal Links

Links resolve only in the current Workspace and grant no access. These examples use the bundled Team admission, including a local Team override. For a Personal installation, use its actual admission tier; neither source kind nor Port Contract Identity establishes tier. Use the full IDs returned by the existing Ports, not names or short references. Paste ordinary Markdown in Ticket bodies, Channel messages, Document comments, or Document bodies. No Port schema changes are needed. About and Configuration use `/_/about` and `/_/configuration` on the same Package authority.

Use `/tickets/<ticket-id>` with the full 64-lowercase-hex `ticketId` from `ticket.list`, `ticket.get`, or `ticket.create`. A short `ref` is not a link identity. Renaming, moving, and archiving preserve this address. Fragments are not supported.

Example for an illustrative full ID: [Ticket](cloudless://team.cloudless.backlog.team/tickets/0000000000000000000000000000000000000000000000000000000000000002).

## What this is

The Backlog holds Epics, each a titled group of Tickets. A Ticket is a unit of work with a title, a Markdown body, a status, a priority and an optional assignee. Every Ticket belongs to exactly one Epic. Epic and Ticket IDs are 64 lowercase hexadecimal characters: use an ID that ticket.list returned, never a guessed title.

Every Ticket also has a short `ref`: the shortest prefix of its ID, at least {MIN_REF} characters, that no other Ticket shares. People write it with a leading `#`, for example `#a3f2`. A ref grows by a character when another Ticket arrives with the same prefix, so a ref written down earlier can later match several Tickets.

## Statuses

{statuses}
## Priorities

The priorities, from most to least urgent, are {priorities}. New Tickets default to `{default_status}` / `{default_priority}`.

## What you can do

- ticket.list returns Epics and Ticket summaries without bodies: Epics first, then Tickets, each in creation order, at most {MAX_PAGE} of each per page. A page can be shorter to fit the {payload_kib} KiB Port value bound. While nextCursor is present, pass it as cursor, with the same filters, for the next page. Filter with epicId, status or priority. Archived Epics, archived Tickets and the Tickets of archived Epics are omitted unless includeArchived is true. An unknown epicId is refused with backlog.not_found, and a cursor ticket.list did not return with backlog.invalid_cursor.
- ticket.get takes exactly one of ticketId or ref and returns the whole Ticket: ref, title, body, status, priority, assignee (a Principal ID or null), archived, version, creator, createdAt, lastEditor and lastAt. creator and lastEditor are signing keys; times are Unix milliseconds. A ref is {MIN_REF} to 64 hexadecimal characters, with or without `#`, in any case. A ref that matches no Ticket is refused with backlog.not_found. One that matches several is refused with backlog.ambiguous_ref: its details list up to {MAX_CANDIDATES} `candidates` (ticketId, ref and title), and `more` is true when there are others. Never pick one yourself; show the candidates to the Person. Archived Tickets count. Every command takes the full ticketId, never a ref.
- ticket.create takes epicId, title and optional body, status and priority, and returns ticketId and version. The Epic must exist (backlog.not_found) and must not be archived (backlog.epic_archived).
- ticket.update changes title, body, status or priority. A Ticket closed without being done is `cancelled`, not `done`.
- ticket.assign sets a Ticket's assignee to the principalId of a current Workspace Person, or clears it with null. Agents cannot be assignees: anyone else is refused with backlog.assignee_invalid.
- ticket.move moves a Ticket to another Epic, which must exist (backlog.not_found) and must not be archived (backlog.epic_archived).
- ticket.archive hides a Ticket from ticket.list unless includeArchived is true; ticket.restore brings it back. Archive only what the Person asked you to; nothing is deleted.
- ticket.assign, ticket.move, ticket.archive and ticket.restore each take ticketId and baseVersion, are checked against the version like ticket.update, and return the new version.
- member.list returns the current Workspace Persons and Agents in principalId order, at most {MAX_PAGE} per page: principalId, kind (`person` or `agent`) and name as the Backlog shows it. Filter with kind; while nextCursor is present, pass it as cursor. Use it to find a Person's principalId for ticket.assign and to name an assignee.
- epic.create takes a title and returns the new Epic: epicId, title and archived. epic.rename takes epicId and title. epic.archive hides an Epic and its Tickets from ticket.list unless includeArchived is true, and no Ticket can be created in or moved to it until epic.restore. Each returns the Epic as it now is. Epics have no version: the latest change wins.
- backlog.changed is an empty, live-only notice that may coalesce, with no initial event or replay. List or read again on receipt and after reconnecting.

Your records are signed as you: the Host-derived actor is the Agent the calling Package is bound to, or the local Person. Never supply an actor, author or Principal. A Person from another Installation is refused with backlog.actor_unauthorized.

## Saving

Always call ticket.get first and pass its `version` as `baseVersion`; send only the fields you change, at least one. If someone changed the Ticket after you read it, ticket.update is refused with backlog.stale_version and nothing is written. Its details hold the current Ticket as `ticket`; with `bodyOmitted: true` the body did not fit, so read it with ticket.get. On `backlog.stale_version`, re-read the returned Ticket, re-apply your change to it and retry once; tell the Person if it fails again. The returned `version` is the base for your next update.

ticket.assign, ticket.move, ticket.archive and ticket.restore take `baseVersion` and handle backlog.stale_version in the same way.

A refusal arrives as provider_error with details.provider.code and details.provider.details; inspect outcomeUncertain as well. backlog.unavailable means the Backlog cannot write or read now; retry later. ticket.list, ticket.get, member.list and runtime.guide are read-only and repeatable. Never automatically retry an uncertain ticket.create or epic.create: every accepted create makes a new Ticket or Epic, so list and look for it first. After any other uncertain command, read the Ticket or list the Epic and decide from what it holds.

## Limits

A title has 1 to {MAX_TITLE} characters, with no control characters and no leading or trailing whitespace. A body is at most {MAX_BODY} bytes of UTF-8 Markdown and may be empty; tables and `- [ ]` task lists render. A field over its limit is refused with backlog.too_large and its limit; any other invalid field with backlog.invalid and the field name.
"#,
        default_status = DEFAULT_STATUS.as_str(),
        default_priority = DEFAULT_PRIORITY.as_str(),
        payload_kib = PORT_PAYLOAD_BYTES / 1024,
        MIN_REF = crate::refs::MIN_REF,
    );
    json!({ "markdown": markdown })
}

#[cfg(test)]
mod internal_link_tests {
    use super::*;

    #[test]
    fn guide_documents_full_id_links_and_actual_admission() {
        let markdown = response()["markdown"].as_str().unwrap().to_owned();
        assert!(markdown.contains("cloudless://team.cloudless.backlog.team/"));
        assert!(markdown.contains("actual admission tier"));
        assert!(markdown.contains("current Workspace"));
        assert!(markdown.contains("/_/about"));
        assert!(markdown.contains("/_/configuration"));
        assert!(markdown.len() < 32768);
    }
}
