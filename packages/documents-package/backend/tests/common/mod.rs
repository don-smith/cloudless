//! Shared generators and helpers for the Markdown core suites.
#![allow(dead_code)]

use cloudless_documents_package::markdown::{
    Align, Block, Inline, Item, Link, Marks, PreservedKind, write_tree,
};
use loro::{
    Container, ContainerID, ContainerTrait, ExportMode, LoroDoc, LoroList, LoroMap,
    ValueOrContainer,
};
use proptest::prelude::*;

/// Cases per Markdown property; merge properties run a third of it.
/// `CASES=60000 cargo test --release` runs the long search.
pub fn cases() -> u32 {
    std::env::var("CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3000)
}

// ---------------------------------------------------------------- model helpers

/// Merges adjacent equal-mark text and drops empty text, as ProseMirror does.
pub fn normalize_inlines(inlines: Vec<Inline>) -> Vec<Inline> {
    let mut out: Vec<Inline> = Vec::new();
    for inline in inlines {
        match inline {
            Inline::Text(text, _) if text.is_empty() => {}
            Inline::Text(text, marks) => match out.last_mut() {
                Some(Inline::Text(previous, previous_marks)) if *previous_marks == marks => {
                    previous.push_str(&text)
                }
                _ => out.push(Inline::Text(text, marks)),
            },
            Inline::Break => out.push(Inline::Break),
        }
    }
    out
}

/// Plain text of a block tree, used to check that no content is lost.
pub fn plain_text(blocks: &[Block]) -> String {
    let mut out = String::new();
    for block in blocks {
        match block {
            Block::Paragraph(content) | Block::Heading { content, .. } => {
                for inline in content {
                    match inline {
                        Inline::Text(text, _) => out.push_str(text),
                        Inline::Break => out.push('\n'),
                    }
                }
            }
            Block::Blockquote(children) => out.push_str(&plain_text(children)),
            Block::Rule => {}
            Block::Code { text, .. }
            | Block::FrontMatter { yaml: text }
            | Block::Preserved { source: text, .. } => out.push_str(text),
            Block::Table { rows, .. } => {
                for cell in rows.iter().flatten() {
                    for inline in cell {
                        if let Inline::Text(text, _) = inline {
                            out.push_str(text);
                        }
                    }
                    out.push('\n');
                }
            }
            Block::Bullet { items, .. } | Block::Ordered { items, .. } => {
                for item in items {
                    out.push_str(&plain_text(&item.blocks));
                }
            }
        }
        out.push('\n');
    }
    out
}

pub fn para(text: &str) -> Block {
    Block::Paragraph(vec![Inline::Text(text.into(), Marks::default())])
}

// ---------------------------------------------------------------- document helpers

pub const AGENT: u64 = 0xA6E7;
pub const HUMAN: u64 = 0x4855;

/// A document whose body holds `body`, written by peer 1.
pub fn doc_with(body: &[Block]) -> LoroDoc {
    let doc = LoroDoc::new();
    doc.set_peer_id(1).unwrap();
    write_tree(&doc, body).unwrap();
    doc
}

/// Another replica of `doc` with its own peer.
pub fn peer_copy(doc: &LoroDoc, peer: u64) -> LoroDoc {
    let copy = LoroDoc::from_snapshot(&doc.export(ExportMode::Snapshot).unwrap()).unwrap();
    copy.set_peer_id(peer).unwrap();
    copy
}

pub fn sync(a: &LoroDoc, b: &LoroDoc) {
    a.import(&b.export(ExportMode::all_updates()).unwrap())
        .unwrap();
    b.import(&a.export(ExportMode::all_updates()).unwrap())
        .unwrap();
}

pub fn top_level(doc: &LoroDoc) -> LoroList {
    match doc.get_map("doc").get("children") {
        Some(ValueOrContainer::Container(Container::List(list))) => list,
        _ => panic!("no body tree"),
    }
}

pub fn block_map(doc: &LoroDoc, index: usize) -> LoroMap {
    match top_level(doc).get(index) {
        Some(ValueOrContainer::Container(Container::Map(map))) => map,
        _ => panic!("no block {index}"),
    }
}

pub fn block_ids(doc: &LoroDoc) -> Vec<ContainerID> {
    (0..top_level(doc).len())
        .map(|index| block_map(doc, index).id())
        .collect()
}

/// What the binding does when a person types: insert into the block's first text run.
pub fn human_types(doc: &LoroDoc, block: usize, at_end: bool, text: &str) {
    let children = match block_map(doc, block).get("children") {
        Some(ValueOrContainer::Container(Container::List(list))) => list,
        _ => panic!("block {block} has no children"),
    };
    match children.get(0) {
        Some(ValueOrContainer::Container(Container::Text(run))) => {
            let pos = if at_end { run.len_unicode() } else { 0 };
            run.insert(pos, text).unwrap();
        }
        _ => panic!("block {block} has no text"),
    }
    doc.commit();
}

fn children_of(map: &LoroMap) -> LoroList {
    match map.get("children") {
        Some(ValueOrContainer::Container(Container::List(list))) => list,
        _ => panic!("the node has no children"),
    }
}

fn map_in(list: &LoroList, index: usize) -> LoroMap {
    match list.get(index) {
        Some(ValueOrContainer::Container(Container::Map(map))) => map,
        _ => panic!("no node {index}"),
    }
}

/// What the binding does when a person types in a table cell: insert into the cell's first text
/// run, creating it when the cell is empty.
pub fn human_types_in_cell(
    doc: &LoroDoc,
    block: usize,
    (row, column): (usize, usize),
    at_end: bool,
    text: &str,
) {
    let row = map_in(&children_of(&block_map(doc, block)), row);
    let content = children_of(&map_in(&children_of(&row), column));
    let run = match content.get(0) {
        Some(ValueOrContainer::Container(Container::Text(run))) => run,
        None => content.insert_container(0, loro::LoroText::new()).unwrap(),
        Some(_) => panic!("the cell does not start with a text run"),
    };
    let pos = if at_end { run.len_unicode() } else { 0 };
    run.insert(pos, text).unwrap();
    doc.commit();
}

/// What the binding writes when a person adds a table row: a `table_row` of body cells, each
/// with the span attributes `prosemirror-tables` sets. It may hold fewer cells than the header.
pub fn human_inserts_row(doc: &LoroDoc, block: usize, at: usize, cells: &[&str]) {
    let row = children_of(&block_map(doc, block))
        .insert_container(at, LoroMap::new())
        .unwrap();
    row.insert("nodeName", "table_row").unwrap();
    row.insert_container("attributes", LoroMap::new()).unwrap();
    let list = row.insert_container("children", LoroList::new()).unwrap();
    for (index, text) in cells.iter().enumerate() {
        let cell = list.insert_container(index, LoroMap::new()).unwrap();
        cell.insert("nodeName", "table_cell").unwrap();
        let attributes = cell.insert_container("attributes", LoroMap::new()).unwrap();
        attributes.insert("colspan", 1.0).unwrap();
        attributes.insert("rowspan", 1.0).unwrap();
        let content = cell.insert_container("children", LoroList::new()).unwrap();
        if !text.is_empty() {
            let run = content.insert_container(0, loro::LoroText::new()).unwrap();
            run.insert(0, text).unwrap();
        }
    }
    doc.commit();
}

/// What the editor does when a person ticks or clears a task item's checkbox: set `checked` on
/// item `item` of the list `block`.
pub fn human_toggles(doc: &LoroDoc, block: usize, item: usize, checked: bool) {
    let item = map_in(&children_of(&block_map(doc, block)), item);
    let attributes = match item.get("attributes") {
        Some(ValueOrContainer::Container(Container::Map(attributes))) => attributes,
        _ => panic!("the item has no attributes"),
    };
    attributes.insert("checked", checked).unwrap();
    doc.commit();
}

/// What the binding does when a person types in a list item: insert into the first text run of
/// the item's leading paragraph, item `item` of the list `block`.
pub fn human_types_in_item(doc: &LoroDoc, block: usize, item: usize, at_end: bool, text: &str) {
    let item = map_in(&children_of(&block_map(doc, block)), item);
    let paragraph = map_in(&children_of(&item), 0);
    match children_of(&paragraph).get(0) {
        Some(ValueOrContainer::Container(Container::Text(run))) => {
            let pos = if at_end { run.len_unicode() } else { 0 };
            run.insert(pos, text).unwrap();
        }
        _ => panic!("the item's paragraph has no text"),
    }
    doc.commit();
}

/// A person's insert at a character offset in the block's first text run, as another Installation
/// can make it.
pub fn human_inserts(doc: &LoroDoc, block: usize, at: usize, text: &str) {
    let children = match block_map(doc, block).get("children") {
        Some(ValueOrContainer::Container(Container::List(list))) => list,
        _ => panic!("block {block} has no children"),
    };
    match children.get(0) {
        Some(ValueOrContainer::Container(Container::Text(run))) => run.insert(at, text).unwrap(),
        _ => panic!("block {block} has no text"),
    }
    doc.commit();
}

// ---------------------------------------------------------------- generators

pub fn nasty_char() -> impl Strategy<Value = char> {
    prop_oneof![
        6 => prop::char::range('a', 'z'),
        2 => Just(' '),
        1 => prop::sample::select(vec![
            '*', '_', '`', '~', '[', ']', '(', ')', '<', '>', '#', '-', '+', '=', '!', '\\',
            '&', ';', '.', '1', '|', ':', '"', '\'', '{', '}', '$', '%', '^', '@',
            'é', '日', '🎉', '\t', '\u{a0}', '\u{200b}',
        ]),
    ]
}

pub fn word_text() -> impl Strategy<Value = String> {
    prop::collection::vec(nasty_char(), 1..12).prop_map(|c| c.into_iter().collect())
}

/// Words; runs are separated by unmarked spaces (see `inlines`).
pub fn spaced_text() -> impl Strategy<Value = String> {
    "[a-z][a-z0-9]{0,7}( [a-z0-9]{1,8}){0,3}"
}

pub fn link() -> impl Strategy<Value = Link> {
    (
        "https://[a-z]{1,8}\\.test/[a-z0-9_()]{0,6}",
        prop::option::of("[a-zA-Z \"']{1,10}"),
    )
        .prop_map(|(href, title)| Link { href, title })
}

pub fn marks() -> impl Strategy<Value = Marks> {
    (
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        prop::bool::weighted(0.15),
        prop::option::weighted(0.2, link()),
    )
        .prop_map(|(strong, em, strike, code, link)| Marks {
            strong,
            em,
            strike,
            code,
            link,
        })
}

pub fn inlines(
    text: BoxedStrategy<String>,
    breaks: bool,
    spaced: bool,
) -> BoxedStrategy<Vec<Inline>> {
    let run = (text, marks()).prop_map(|(t, m)| Inline::Text(t, m));
    let item = if breaks {
        prop_oneof![9 => run, 1 => Just(Inline::Break)].boxed()
    } else {
        run.boxed()
    };
    prop::collection::vec(item, 1..6)
        .prop_map(move |v| {
            let mut spaced_out: Vec<Inline> = Vec::new();
            for inline in v {
                let both_text = matches!(
                    (spaced_out.last(), &inline),
                    (Some(Inline::Text(..)), Inline::Text(..))
                );
                if spaced && both_text {
                    spaced_out.push(Inline::Text(" ".into(), Marks::default()));
                }
                spaced_out.push(inline);
            }
            let mut v = normalize_inlines(spaced_out);
            while matches!(v.first(), Some(Inline::Break)) {
                v.remove(0);
            }
            while matches!(v.last(), Some(Inline::Break)) {
                v.pop();
            }
            v
        })
        .boxed()
}

pub fn leaf(text: BoxedStrategy<String>, spaced: bool) -> impl Strategy<Value = Block> {
    prop_oneof![
        5 => inlines(text.clone(), true, spaced).prop_map(Block::Paragraph),
        2 => (1u8..=6, inlines(text.clone(), false, spaced))
            .prop_map(|(level, content)| Block::Heading { level, content }),
        1 => Just(Block::Rule),
        1 => ("[a-z]{0,6}", "[a-z =(){};\n`~]{0,40}")
            .prop_map(|(params, text)| Block::Code { params, text }),
        1 => preserved(),
        1 => table(text),
    ]
}

/// A structured table: one to four columns, one to four rows, cells empty or holding inline
/// content with no break, any alignments, and a ragged row a fifth of the time (as concurrent
/// edits leave one).
pub fn table(text: BoxedStrategy<String>) -> impl Strategy<Value = Block> {
    let cell = prop_oneof![1 => Just(Vec::new()), 4 => inlines(text, false, false)];
    let align = prop::option::of(prop::sample::select(vec![
        Align::Left,
        Align::Center,
        Align::Right,
    ]));
    (1usize..5, 1usize..5)
        .prop_flat_map(move |(columns, rows)| {
            (
                prop::collection::vec(align.clone(), columns),
                prop::collection::vec(prop::collection::vec(cell.clone(), columns), rows),
                prop::option::weighted(0.2, (0..rows, 0..=columns + 1)),
            )
        })
        .prop_map(|(mut align, mut rows, ragged)| {
            if let Some((row, width)) = ragged {
                rows[row].resize(width, Vec::new());
            }
            // One alignment per header cell, as the tree stores them.
            align.resize(rows[0].len(), None);
            Block::Table { align, rows }
        })
}

/// A GFM table the editor cannot carry, so it stays a Preserved Block: one header cell holds
/// inline HTML, or a body row holds a cell past the header's width. Its cells hold pipes
/// (escaped), dashes, `<` and other Markdown punctuation.
pub fn table_source() -> impl Strategy<Value = String> {
    (structured_table_source(), any::<bool>()).prop_map(|(source, html)| {
        let mut lines: Vec<String> = source.lines().map(str::to_owned).collect();
        if html || lines.len() < 3 {
            let header = &mut lines[0];
            match header.strip_suffix(" |") {
                Some(start) => *header = format!("{start} <br> |"),
                None => header.push_str(" <br>"),
            }
        } else {
            let last = lines.last_mut().expect("a body row");
            match last.strip_suffix(" |") {
                Some(start) => *last = format!("{start} | extra |"),
                None => last.push_str(" | extra"),
            }
        }
        lines.join("\n")
    })
}

/// A GFM table whose cells hold pipes (escaped), dashes, `<` and other Markdown punctuation.
pub fn structured_table_source() -> impl Strategy<Value = String> {
    let cell = "[a-z0-9<>*_~-]{1,6}( \\\\\\|)?";
    (1usize..4)
        .prop_flat_map(move |columns| {
            (
                prop::collection::vec(cell, columns),
                prop::sample::select(vec!["---", ":--", "--:", ":-:"]),
                prop::collection::vec(prop::collection::vec(cell, columns), 0..3),
                any::<bool>(),
            )
        })
        .prop_map(|(header, delimiter, rows, piped)| {
            let row = |cells: &[String]| {
                if piped || cells.len() == 1 {
                    format!("| {} |", cells.join(" | "))
                } else {
                    // Without an outer pipe, a line must not start as another block does.
                    format!("c{}", cells.join(" | "))
                }
            };
            let delimiters = vec![delimiter.to_owned(); header.len()];
            let delimiter_row = if piped || header.len() == 1 {
                row(&delimiters)
            } else {
                delimiters.join(" | ")
            };
            let mut lines = vec![row(&header), delimiter_row];
            lines.extend(rows.iter().map(|cells| row(cells)));
            lines.join("\n")
        })
}

/// An HTML block with no blank line in it: a comment, or an element over several lines.
pub fn html_source() -> impl Strategy<Value = String> {
    prop_oneof![
        "[a-z|<>= ]{0,12}".prop_map(|text| format!("<!-- {text} -->")),
        (
            prop::sample::select(vec!["div", "section", "details", "table", "center"]),
            prop::collection::vec("[a-z0-9<][a-z0-9 |<>/=-]{0,12}[a-z0-9>]", 0..3),
        )
            .prop_map(|(tag, lines)| {
                let mut out = vec![format!("<{tag} class=\"a|b\">")];
                out.extend(lines);
                out.push(format!("</{tag}>"));
                out.join("\n")
            }),
    ]
}

/// Front matter YAML: fields whose values hold pipes, dashes, `<` and colons.
pub fn front_matter_fields() -> impl Strategy<Value = String> {
    prop::collection::vec(("[a-z]{1,6}", "[a-z0-9|<: -]{0,10}"), 1..4).prop_map(|fields| {
        fields
            .iter()
            .map(|(key, value)| format!("{key}: {value}"))
            .collect::<Vec<_>>()
            .join("\n")
    })
}

/// Front matter YAML as a Member can type it: fields, and now and then a line Markdown cannot
/// carry as it is (a blank line at an edge, a line that reads as a delimiter, a carriage return),
/// or nothing at all.
pub fn front_matter_yaml() -> impl Strategy<Value = String> {
    let line = prop_oneof![
        6 => ("[a-z]{1,6}", "[a-z0-9|<: -]{0,10}").prop_map(|(key, value)| format!("{key}: {value}")),
        1 => prop::sample::select(vec!["", "  ", "---", "--- ", "---\t", " ---", "----", "a: b\r", "- x"])
            .prop_map(str::to_owned),
    ];
    prop::collection::vec(line, 0..5).prop_map(|lines| lines.join("\n"))
}

/// Front matter as an older build kept it, as a Preserved Block source.
pub fn front_matter_source() -> impl Strategy<Value = String> {
    front_matter_fields().prop_map(|yaml| format!("---\n{yaml}\n---"))
}

/// A Preserved Block that may sit anywhere a code block may.
pub fn preserved() -> impl Strategy<Value = Block> {
    // Whitespace after the final line is part of the source.
    let trailing = || prop_oneof![4 => Just(""), 1 => Just(" "), 1 => Just("  "), 1 => Just("\t")];
    prop_oneof![
        (table_source(), trailing()).prop_map(|(source, trailing)| Block::Preserved {
            kind: PreservedKind::Table,
            source: source + trailing,
        }),
        (html_source(), trailing()).prop_map(|(source, trailing)| Block::Preserved {
            kind: PreservedKind::Html,
            source: source + trailing,
        }),
    ]
}

/// Blocks as [`blocks`] makes them, opening with front matter a quarter of the time.
pub fn document(text: BoxedStrategy<String>, spaced: bool) -> impl Strategy<Value = Vec<Block>> {
    (
        prop::option::weighted(0.25, front_matter_yaml()),
        blocks(text, spaced),
    )
        .prop_map(|(front, rest)| {
            front
                .map(|yaml| Block::FrontMatter { yaml })
                .into_iter()
                .chain(rest)
                .collect()
        })
}

pub fn blocks(text: BoxedStrategy<String>, spaced: bool) -> impl Strategy<Value = Vec<Block>> {
    let tree = leaf(text.clone(), spaced).prop_recursive(3, 24, 4, move |inner| {
        let para = inlines(text.clone(), true, spaced).prop_map(Block::Paragraph);
        // Known gap, excluded here: an ordinary item whose only written content starts
        // with a horizontal rule (comrak writes it after a blank line). A task item, done
        // or not, is a quarter of the items, so lists mix task items and ordinary ones.
        let checked = prop_oneof![3 => Just(None), 1 => any::<bool>().prop_map(Some)];
        let item = (para, prop::collection::vec(inner.clone(), 0..2), checked)
            .prop_map(|(p, rest, checked)| {
                let mut blocks = vec![p];
                blocks.extend(rest);
                if checked.is_none()
                    && matches!(blocks.as_slice(), [Block::Paragraph(c), Block::Rule, ..] if c.is_empty())
                {
                    blocks[0] = Block::Paragraph(vec![Inline::Text("x".into(), Marks::default())]);
                }
                Item { checked, blocks }
            })
            .boxed();
        prop_oneof![
            prop::collection::vec(inner.clone(), 1..3).prop_map(Block::Blockquote),
            prop::collection::vec(item.clone(), 1..4).prop_map(|items| Block::Bullet { items }),
            (1u32..20, prop::collection::vec(item, 1..4))
                .prop_map(|(order, items)| Block::Ordered { order, items }),
        ]
    });
    prop::collection::vec(tree, 1..6)
}
