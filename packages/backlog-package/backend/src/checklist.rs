//! Checklist counts: how many of a Ticket body's task items are done.
//!
//! The rule matches the UI's task-list renderer (`ui/src/markdown.ts`): a list item counts when
//! its first paragraph starts with `[ ]`, `[x]` or `[X]` followed by a space, a tab or the end of
//! the line. `fixtures/checklist-cases.json` holds the cases both sides assert.

use comrak::nodes::NodeValue;
use comrak::{Arena, Options, parse_document};

/// The done and total task items of one body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Checklist {
    pub done: u32,
    pub total: u32,
}

/// Counts the task items of `body`; `None` when it has none.
#[must_use]
pub fn count(body: &str) -> Option<Checklist> {
    let arena = Arena::new();
    let mut options = Options::default();
    options.extension.tasklist = true;
    // comrak's task marker may also end in a vertical tab or form feed; the UI's may not. No
    // other structure counted here depends on either character, so they are replaced first.
    let body = body.replace(['\u{b}', '\u{c}'], "\u{fffd}");
    let root = parse_document(&arena, &body, &options);
    let mut checklist = Checklist { done: 0, total: 0 };
    for node in root.descendants() {
        if let NodeValue::TaskItem(item) = &node.data.borrow().value {
            checklist.total = checklist.total.saturating_add(1);
            if item.symbol.is_some() {
                checklist.done = checklist.done.saturating_add(1);
            }
        }
    }
    (checklist.total > 0).then_some(checklist)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Verifies: TEAM.SYS.BACKLOG-R08 — the UI's `markdown.test.ts` asserts the same fixture, so
    // the counts on a card match the checkboxes the rendered body shows.
    #[test]
    fn counts_every_shared_fixture_case() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/checklist-cases.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let body = case["body"].as_str().unwrap();
            let expected = case["expected"].as_object().map(|counts| Checklist {
                done: u32::try_from(counts["done"].as_u64().unwrap()).unwrap(),
                total: u32::try_from(counts["total"].as_u64().unwrap()).unwrap(),
            });
            assert_eq!(count(body), expected, "{}", case["name"]);
        }
    }
}
