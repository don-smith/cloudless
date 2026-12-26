//! Converting what an older build stored into the structured nodes this build edits.
//!
//! Before tables, front matter and task items were body nodes, import kept a GFM table or YAML
//! front matter as a `preserved_block` holding its source, and read a task item's `[ ] ` as
//! literal text. Such a tree still reads and exports, but the editor shows those blocks
//! read-only. [`convert_legacy`] rewrites each one the editor can now carry **in place**: the same
//! Loro map gets the new `nodeName` and new `attributes` and `children` containers. The map keys
//! are last-writer-wins, so two Installations converting the same body concurrently converge on
//! one node, never two. They converge on one side's containers, though: edits a Member made
//! inside a converted node on the Installation whose conversion loses are lost without notice.
//! That is accepted (ADR 0060).

use loro::{
    Container, ContainerID, ContainerTrait, ExportMode, LoroDoc, LoroError, LoroList, LoroMap,
    LoroValue, PeerID, ValueOrContainer,
};

use super::export::{canonicalize, reimport, serialize, structured_source};
use super::merge::MergeError;
use super::schema::{
    ATTRIBUTES, Block, CHILDREN, Inline, Item, Marks, PreservedKind, SchemaViolation, body_list,
    child_list, configure, fill_node, is_named, list_entries, read_block, read_tree,
};

/// The literal task markers an older build kept as text, and whether each means done. Each is
/// four characters.
const TASK_MARKERS: [(&str, bool); 3] = [("[ ] ", false), ("[x] ", true), ("[X] ", true)];

/// A converted body.
#[derive(Debug)]
pub struct Converted {
    /// One Loro update from the conversion peer, at most the size it was asked to fit.
    pub update: Vec<u8>,
    /// How many blocks and list items the update converts.
    pub converted: usize,
    /// How many more could convert but did not fit the update; a later conversion takes them.
    pub left: usize,
}

/// One rewrite of a node an older build stored.
enum Change {
    /// A `preserved_block` becomes `block`, in place.
    Node(ContainerID, Block),
    /// A `list_item` becomes a task item: `checked` is set and the literal marker is removed from
    /// the start of its first paragraph's first text run.
    Task {
        item: ContainerID,
        text: ContainerID,
        done: bool,
    },
}

/// Converts, as the fresh peer `peer`, every node of `doc` an older build stored that this build
/// carries as a structured node, and returns the one update that does it, or `None` when nothing
/// needs converting. `doc` is not changed: the caller appends the update and then imports it.
///
/// - A `preserved_block` table converts when its source imports as exactly one structured table
///   (no HTML in a cell, no dropped cells, at most [`super::MAX_TABLE_CELLS`]); other tables stay
///   preserved.
/// - A `preserved_block` front matter, always the first top-level block, converts when its source
///   imports as exactly one front matter block.
/// - An ordinary list item whose first paragraph starts with the literal, unmarked `[ ] `,
///   `[x] ` or `[X] ` becomes a task item, when that item exports and imports back as itself.
///
/// The update holds at most `max_update` bytes. When every change does not fit, changes are
/// taken in document order while they fit, and the rest are counted in [`Converted::left`]; a
/// change that does not fit on its own never converts.
pub fn convert_legacy(
    doc: &LoroDoc,
    peer: PeerID,
    max_update: usize,
) -> Result<Option<Converted>, MergeError> {
    if doc.oplog_vv().get(&peer).is_some_and(|end| *end > 0) {
        return Err(MergeError::PeerInUse);
    }
    // Only a valid body is converted, and the walk below relies on its bounded depth.
    read_tree(doc)?;
    let mut changes = Vec::new();
    collect(&body_list(doc)?, true, &mut changes)?;
    if changes.is_empty() {
        return Ok(None);
    }
    let every: Vec<usize> = (0..changes.len()).collect();
    let update = attempt(doc, peer, &changes, &every)?;
    if update.len() <= max_update {
        return Ok(Some(Converted {
            update,
            converted: changes.len(),
            left: 0,
        }));
    }
    let mut chosen = Vec::new();
    let mut fitting = None;
    for index in 0..changes.len() {
        chosen.push(index);
        let update = attempt(doc, peer, &changes, &chosen)?;
        if update.len() <= max_update {
            fitting = Some(update);
        } else {
            chosen.pop();
        }
    }
    Ok(fitting.map(|update| Converted {
        update,
        converted: chosen.len(),
        left: changes.len() - chosen.len(),
    }))
}

/// The update that makes `chosen` of `changes` on a fork of `doc`, as `peer`.
fn attempt(
    doc: &LoroDoc,
    peer: PeerID,
    changes: &[Change],
    chosen: &[usize],
) -> Result<Vec<u8>, MergeError> {
    let work = doc.fork();
    work.set_peer_id(peer)?;
    configure(&work);
    let before = work.oplog_vv();
    for &index in chosen {
        apply(&work, &changes[index])?;
    }
    // The update must leave a body that every reader accepts.
    read_tree(&work)?;
    work.commit();
    Ok(work
        .export(ExportMode::updates(&before))
        .map_err(LoroError::from)?)
}

fn apply(work: &LoroDoc, change: &Change) -> Result<(), MergeError> {
    match change {
        Change::Node(id, block) => {
            let Some(Container::Map(map)) = work.get_container(id.clone()) else {
                return Err(MergeError::Internal("a converted node is not in the fork"));
            };
            fill_node(&map, block)?;
        }
        Change::Task { item, text, done } => {
            let (Some(Container::Map(item)), Some(Container::Text(text))) = (
                work.get_container(item.clone()),
                work.get_container(text.clone()),
            ) else {
                return Err(MergeError::Internal("a converted item is not in the fork"));
            };
            let attributes = match item.get(ATTRIBUTES) {
                Some(ValueOrContainer::Container(Container::Map(attributes))) => attributes,
                _ => item.insert_container(ATTRIBUTES, LoroMap::new())?,
            };
            attributes.insert("checked", *done)?;
            text.delete(0, 4)?;
        }
    }
    Ok(())
}

/// Collects the changes under `list`, a `children` list of blocks; `top` when it is the body's.
/// The tree was read whole first, so this walk is bounded by its depth.
fn collect(list: &LoroList, top: bool, out: &mut Vec<Change>) -> Result<(), SchemaViolation> {
    for (index, entry) in list_entries(list).into_iter().enumerate() {
        let ValueOrContainer::Container(Container::Map(map)) = entry else {
            continue;
        };
        if is_named(&map, "preserved_block") {
            if let Block::Preserved { kind, source } = read_block(&map, "doc", 1)?
                && let Some(block) = structured(kind, &source, top && index == 0)
            {
                out.push(Change::Node(map.id(), block));
            }
        } else if is_named(&map, "blockquote") {
            if let Some(children) = child_list(&map, "blockquote")? {
                collect(&children, false, out)?;
            }
        } else if is_named(&map, "bullet_list") || is_named(&map, "ordered_list") {
            let Some(items) = child_list(&map, "list")? else {
                continue;
            };
            for item in list_entries(&items) {
                let ValueOrContainer::Container(Container::Map(item)) = item else {
                    continue;
                };
                if let Some(change) = literal_task(&item)? {
                    out.push(change);
                }
                if let Some(children) = child_list(&item, "list_item")? {
                    collect(&children, false, out)?;
                }
            }
        }
    }
    Ok(())
}

/// The structured block a Preserved Block's source imports as, when it imports as exactly one of
/// its kind. Front matter converts only as the body's first block.
fn structured(kind: PreservedKind, source: &str, first: bool) -> Option<Block> {
    match kind {
        PreservedKind::Table => structured_source(source),
        PreservedKind::FrontMatter if first => match reimport(source) {
            Ok(mut blocks) if matches!(blocks.as_slice(), [Block::FrontMatter { yaml }] if !yaml.is_empty()) => {
                blocks.pop()
            }
            _ => None,
        },
        PreservedKind::FrontMatter | PreservedKind::Html => None,
    }
}

/// The task an ordinary list item an older build stored was written as: its first paragraph
/// starts with an unmarked literal marker, and the item without that marker, as a task item,
/// exports and imports back as itself.
fn literal_task(item: &LoroMap) -> Result<Option<Change>, SchemaViolation> {
    if let Some(ValueOrContainer::Container(Container::Map(attributes))) = item.get(ATTRIBUTES)
        && !matches!(
            attributes.get("checked"),
            None | Some(ValueOrContainer::Value(LoroValue::Null))
        )
    {
        return Ok(None);
    }
    let Some(children) = child_list(item, "list_item")? else {
        return Ok(None);
    };
    let Some(ValueOrContainer::Container(Container::Map(paragraph))) = children.get(0) else {
        return Ok(None);
    };
    if !is_named(&paragraph, "paragraph") {
        return Ok(None);
    }
    let Some(ValueOrContainer::Container(Container::List(runs))) = paragraph.get(CHILDREN) else {
        return Ok(None);
    };
    let Some(ValueOrContainer::Container(Container::Text(run))) = runs.get(0) else {
        return Ok(None);
    };
    let Block::Paragraph(mut content) = read_block(&paragraph, "list_item", 1)? else {
        return Ok(None);
    };
    let Some(Inline::Text(text, marks)) = content.first() else {
        return Ok(None);
    };
    let Some(done) = TASK_MARKERS
        .iter()
        .find(|(marker, _)| text.starts_with(marker))
        .map(|(_, done)| *done)
    else {
        return Ok(None);
    };
    let rest = &text[4..];
    // Spaces after the marker are not content of a task item; leave such text as it is.
    if *marks != Marks::default() || rest.starts_with(char::is_whitespace) {
        return Ok(None);
    }
    if rest.is_empty() {
        content.remove(0);
    } else {
        content[0] = Inline::Text(rest.to_owned(), Marks::default());
    }
    let list = [Block::Bullet {
        items: vec![Item::task(done, vec![Block::Paragraph(content)])],
    }];
    if reimport(&serialize(&list)).ok() != Some(canonicalize(&list)) {
        return Ok(None);
    }
    Ok(Some(Change::Task {
        item: item.id(),
        text: run.id(),
        done,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::markdown::{MAX_TABLE_CELLS, export, write_tree};

    fn text(value: &str) -> Vec<Inline> {
        vec![Inline::Text(value.into(), Marks::default())]
    }

    fn para(value: &str) -> Block {
        Block::Paragraph(text(value))
    }

    fn preserved(kind: PreservedKind, source: &str) -> Block {
        Block::Preserved {
            kind,
            source: source.into(),
        }
    }

    const FRONT_MATTER: &str = "---\ntitle: Plan\ntags: [a, b]\n---";
    const TABLE: &str = "| a | b |\n| :-- | --: |\n| 1 | **2** |";

    /// A body as an older build stored it: front matter and a table as Preserved Blocks, a table
    /// inside a quote and inside a list item, and task items as literal text.
    fn legacy_blocks() -> Vec<Block> {
        vec![
            preserved(PreservedKind::FrontMatter, FRONT_MATTER),
            para("Prose."),
            preserved(PreservedKind::Table, TABLE),
            Block::Blockquote(vec![preserved(
                PreservedKind::Table,
                "| q |\n| --- |\n| 1 |",
            )]),
            Block::Bullet {
                items: vec![
                    Item::from(vec![para("[ ] buy milk")]),
                    Item::from(vec![
                        para("[x] done"),
                        preserved(PreservedKind::Table, "| n |\n| --- |"),
                    ]),
                    Item::from(vec![para("[X] also done")]),
                    Item::from(vec![para("plain")]),
                ],
            },
        ]
    }

    fn stored(blocks: &[Block]) -> LoroDoc {
        let doc = LoroDoc::new();
        doc.set_peer_id(1).unwrap();
        write_tree(&doc, blocks).unwrap();
        doc.commit();
        doc
    }

    /// `doc` with its conversion as `peer` applied, as the caller appends and imports it.
    fn converted(doc: &LoroDoc, peer: PeerID) -> LoroDoc {
        let out = doc.fork();
        let update = convert_legacy(doc, peer, usize::MAX)
            .unwrap()
            .expect("something converts")
            .update;
        out.import(&update).unwrap();
        out
    }

    fn table(align: Vec<Option<super::super::Align>>, rows: &[&[&str]]) -> Block {
        Block::Table {
            align,
            rows: rows
                .iter()
                .map(|row| row.iter().map(|cell| text(cell)).collect())
                .collect(),
        }
    }

    fn structured_blocks() -> Vec<Block> {
        use super::super::Align;
        vec![
            Block::FrontMatter {
                yaml: "title: Plan\ntags: [a, b]".into(),
            },
            para("Prose."),
            Block::Table {
                align: vec![Some(Align::Left), Some(Align::Right)],
                rows: vec![
                    vec![text("a"), text("b")],
                    vec![
                        text("1"),
                        vec![Inline::Text(
                            "2".into(),
                            Marks {
                                strong: true,
                                ..Marks::default()
                            },
                        )],
                    ],
                ],
            },
            Block::Blockquote(vec![table(vec![None], &[&["q"], &["1"]])]),
            Block::Bullet {
                items: vec![
                    Item::task(false, vec![para("buy milk")]),
                    Item::task(true, vec![para("done"), table(vec![None], &[&["n"]])]),
                    Item::task(true, vec![para("also done")]),
                    Item::from(vec![para("plain")]),
                ],
            },
        ]
    }

    /// The map of the body's block at `index`.
    fn block_map(doc: &LoroDoc, index: usize) -> LoroMap {
        match body_list(doc).unwrap().get(index) {
            Some(ValueOrContainer::Container(Container::Map(map))) => map,
            _ => panic!("block {index} is a map"),
        }
    }

    // Verifies: TEAM.SYS.DOCS-R11/R13 — a body an older build stored with Preserved Block tables
    // and front matter, and literal task items, reads as structured nodes once converted, each
    // block rewritten in place, and its Markdown export is unchanged except the task markers.
    #[test]
    fn legacy_tables_front_matter_and_task_items_convert_in_place() {
        let doc = stored(&legacy_blocks());
        let before = export(&doc).unwrap();
        let ids: Vec<ContainerID> = (0..5).map(|index| block_map(&doc, index).id()).collect();
        let result = convert_legacy(&doc, 7, usize::MAX).unwrap().unwrap();
        assert_eq!((result.converted, result.left), (7, 0));

        let after = doc.fork();
        after.import(&result.update).unwrap();
        assert_eq!(read_tree(&after).unwrap(), structured_blocks());
        // The same maps, now the new nodes: nothing was deleted and inserted.
        let same: Vec<ContainerID> = (0..5).map(|index| block_map(&after, index).id()).collect();
        assert_eq!(same, ids);
        assert_eq!(body_list(&after).unwrap().len(), 5);
        // The update holds the conversion peer's operations only.
        let meta = LoroDoc::decode_import_blob_meta(&result.update, false).unwrap();
        assert_eq!(meta.partial_end_vv.keys().copied().collect::<Vec<_>>(), [7]);

        let exported = export(&after).unwrap();
        assert_eq!(
            exported,
            before
                .replace("\\[ \\] buy", "[ ] buy")
                .replace("\\[x\\] done", "[x] done")
                .replace("\\[X\\] also", "[x] also")
        );
        assert!(exported.starts_with("---\ntitle: Plan\ntags: [a, b]\n---\n"));
        assert!(exported.contains("- [ ] buy milk\n"), "{exported}");
        // The mapped-file export is Canonical Markdown: it imports back as itself.
        assert_eq!(crate::markdown::canonical(&exported).unwrap(), exported);
    }

    // Verifies: TEAM.SYS.DOCS-R13 — conversion is idempotent: a converted body, or one with nothing
    // an older build stored, converts to nothing, and no update is written.
    #[test]
    fn a_converted_body_converts_to_nothing() {
        let doc = converted(&stored(&legacy_blocks()), 7);
        assert!(convert_legacy(&doc, 8, usize::MAX).unwrap().is_none());
        let fresh = stored(&structured_blocks());
        assert!(convert_legacy(&fresh, 8, usize::MAX).unwrap().is_none());
    }

    // Verifies: TEAM.SYS.DOCS-R11 — two Installations converting the same stored body at once,
    // beside a concurrent paragraph edit, converge on one table, one front matter and one set of
    // task items: never two.
    #[test]
    fn concurrent_conversions_converge_on_one_of_each() {
        let base = stored(&legacy_blocks());
        let a = converted(&base, 7);
        let b = converted(&base, 8);
        let editor = base.fork();
        editor.set_peer_id(9).unwrap();
        configure(&editor);
        let Some(ValueOrContainer::Container(Container::List(prose))) =
            block_map(&editor, 1).get(CHILDREN)
        else {
            panic!("the paragraph has children");
        };
        let Some(ValueOrContainer::Container(Container::Text(run))) = prose.get(0) else {
            panic!("the paragraph has text");
        };
        run.insert(0, "More ").unwrap();
        editor.commit();

        for doc in [&a, &b, &editor] {
            for other in [&a, &b, &editor] {
                doc.import(&other.export(ExportMode::all_updates()).unwrap())
                    .unwrap();
            }
        }
        let mut expected = structured_blocks();
        expected[1] = para("More Prose.");
        for doc in [&a, &b, &editor] {
            assert_eq!(read_tree(doc).unwrap(), expected);
            assert!(convert_legacy(doc, 10, usize::MAX).unwrap().is_none());
        }
    }

    /// The text run of the node `map`'s first child, following `path` through child nodes.
    fn run_at(map: &LoroMap, path: &[usize]) -> loro::LoroText {
        let mut node = map.clone();
        for &index in path {
            let Some(ValueOrContainer::Container(Container::List(children))) = node.get(CHILDREN)
            else {
                panic!("the node has children");
            };
            let Some(ValueOrContainer::Container(Container::Map(child))) = children.get(index)
            else {
                panic!("child {index} is a node");
            };
            node = child;
        }
        let Some(ValueOrContainer::Container(Container::List(children))) = node.get(CHILDREN)
        else {
            panic!("the node has children");
        };
        let Some(ValueOrContainer::Container(Container::Text(run))) = children.get(0) else {
            panic!("the node has text");
        };
        run
    }

    // Verifies: TEAM.SYS.DOCS-R11 (ADR 0060, accepted behaviour) — two Installations converting the same
    // stored body before they sync converge on one node per block, but on one side's containers:
    // Loro keeps the `attributes` and `children` written by the peer that wins the map keys (the
    // higher peer for concurrent writes). An edit made inside a converted table or front matter on
    // the losing side is lost on both sides; on the winning side it survives.
    #[test]
    fn concurrent_conversion_keeps_one_side_and_drops_edits_inside_the_losing_node() {
        let base = stored(&legacy_blocks());
        for (editing_peer, other_peer) in [(7, 8), (8, 7)] {
            let editing = converted(&base, editing_peer);
            editing.set_peer_id(20).unwrap();
            configure(&editing);
            let other = converted(&base, other_peer);
            // A cell of the table's second row, and the front matter's YAML.
            run_at(&block_map(&editing, 2), &[1, 0])
                .insert(1, " edited")
                .unwrap();
            let yaml = run_at(&block_map(&editing, 0), &[]);
            yaml.insert(yaml.len_unicode(), "\nowner: A").unwrap();
            editing.commit();

            editing
                .import(&other.export(ExportMode::all_updates()).unwrap())
                .unwrap();
            other
                .import(&editing.export(ExportMode::all_updates()).unwrap())
                .unwrap();

            let tree = read_tree(&editing).unwrap();
            assert_eq!(read_tree(&other).unwrap(), tree);
            assert_eq!(export(&editing).unwrap(), export(&other).unwrap());
            let mut expected = structured_blocks();
            if editing_peer > other_peer {
                expected[0] = Block::FrontMatter {
                    yaml: "title: Plan\ntags: [a, b]\nowner: A".into(),
                };
                let Block::Table { rows, .. } = &mut expected[2] else {
                    panic!("block 2 is the table");
                };
                rows[1][0] = text("1 edited");
            }
            assert_eq!(tree, expected, "editing peer {editing_peer}");
        }
    }

    // Verifies: TEAM.SYS.DOCS-R11 (ADR-0042 re-evaluation) — a table the editor still cannot carry
    // stays a Preserved Block: inline HTML in a cell, a row with extra cells, more than
    // MAX_TABLE_CELLS cells. Front matter that is not first and text that only looks like a task
    // stay as they are.
    #[test]
    fn what_the_editor_cannot_carry_stays_as_it_was() {
        let wide = format!(
            "|{}\n|{}\n",
            " h |".repeat(MAX_TABLE_CELLS + 1),
            " --- |".repeat(MAX_TABLE_CELLS + 1)
        );
        let blocks = vec![
            para("First."),
            preserved(
                PreservedKind::Table,
                "| a <br> | b |\n| --- | --- |\n| 1 | 2 |",
            ),
            preserved(PreservedKind::Table, "| a |\n| --- |\n| 1 | 2 |"),
            preserved(PreservedKind::Table, wide.trim_end()),
            preserved(PreservedKind::Html, "<div>\n</div>"),
            Block::Bullet {
                items: vec![
                    Item::from(vec![para("[ ]  two spaces")]),
                    Item::from(vec![para("[y] not a marker")]),
                    Item::from(vec![Block::Paragraph(vec![Inline::Text(
                        "[ ] marked".into(),
                        Marks {
                            em: true,
                            ..Marks::default()
                        },
                    )])]),
                    Item::from(vec![para("no [ ] marker")]),
                    Item::task(false, vec![para("[ ] already a task")]),
                ],
            },
        ];
        let doc = stored(&blocks);
        assert_eq!(read_tree(&doc).unwrap(), blocks);
        assert!(convert_legacy(&doc, 7, usize::MAX).unwrap().is_none());
    }

    // Verifies: TEAM.SYS.DOCS-R13 — a conversion that does not fit one record converts what fits,
    // in document order, and leaves the rest for a later conversion; a change that never fits is
    // never written.
    #[test]
    fn a_conversion_larger_than_one_record_converts_what_fits() {
        let rows: String = (0..40)
            .map(|row| format!("| {row} {} |\n", "x".repeat(40)))
            .collect();
        let source = format!("| h |\n| --- |\n{rows}");
        let blocks = vec![
            preserved(PreservedKind::Table, source.trim_end()),
            preserved(PreservedKind::Table, source.trim_end()),
            preserved(PreservedKind::Table, "| a |\n| --- |"),
        ];
        let doc = stored(&blocks);
        let whole = convert_legacy(&doc, 7, usize::MAX).unwrap().unwrap();
        let one = {
            let single = stored(&blocks[..1]);
            convert_legacy(&single, 7, usize::MAX)
                .unwrap()
                .unwrap()
                .update
                .len()
        };
        assert!(whole.update.len() > one);

        // Room for the first table and the small one, not both large ones.
        let limit = one + 400;
        assert!(whole.update.len() > limit);
        let first = convert_legacy(&doc, 7, limit).unwrap().unwrap();
        assert_eq!((first.converted, first.left), (2, 1));
        assert!(first.update.len() <= limit);
        let next = doc.fork();
        next.import(&first.update).unwrap();
        let kinds = |doc: &LoroDoc| -> Vec<&'static str> {
            read_tree(doc)
                .unwrap()
                .iter()
                .map(|block| match block {
                    Block::Table { .. } => "table",
                    _ => "other",
                })
                .collect()
        };
        assert_eq!(kinds(&next), ["table", "other", "table"]);
        let second = convert_legacy(&next, 8, limit).unwrap().unwrap();
        assert_eq!((second.converted, second.left), (1, 0));
        next.import(&second.update).unwrap();
        assert_eq!(kinds(&next), ["table", "table", "table"]);

        // Too small for any change: nothing is written.
        assert!(convert_legacy(&doc, 7, 16).unwrap().is_none());
    }

    #[test]
    fn a_peer_with_operations_is_refused() {
        let doc = stored(&legacy_blocks());
        assert!(matches!(
            convert_legacy(&doc, 1, usize::MAX),
            Err(MergeError::PeerInUse)
        ));
    }
}
