//! Property suites for the Markdown core: Canonical Markdown fidelity (P1–P3), the tree
//! store, base-versioned merge (P4–P7), and tables and Preserved Blocks (P8–P10). The body
//! generators hold structured tables, ragged ones included, task items, and Preserved Blocks.
//! `CASES` sets the scale (default 3 000; merge properties run a third of it).

use cloudless_documents_package::markdown::testing::{canonicalize, parse};
use cloudless_documents_package::markdown::{
    Align, Block, Inline, Item, Link, MAX_NESTING, Marks, MergeError, Merged, PreservedKind,
    SchemaViolation, export, lost_tokens, merge, read_tree, write_tree,
};
use loro::{Container, ContainerTrait, ExportMode, Frontiers, LoroDoc, ValueOrContainer};
use proptest::prelude::*;

mod common;
use common::*;

/// Canonical Markdown of a body, through the public writer and export.
fn to_markdown(body: &[Block]) -> String {
    let doc = LoroDoc::new();
    write_tree(&doc, body).unwrap();
    export(&doc).unwrap()
}

/// Merges `markdown` against `base` as `peer` and imports the update into `doc`.
fn merge_into(doc: &LoroDoc, base: &Frontiers, markdown: &str, peer: u64) -> Merged {
    let merged = merge(doc, base, markdown, peer).unwrap();
    doc.import(&merged.update).unwrap();
    merged
}

fn latest(doc: &LoroDoc) -> Frontiers {
    doc.oplog_frontiers()
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), max_global_rejects: 200_000, ..ProptestConfig::default() })]

    /// P1: a body whose formatting sits on word boundaries survives export → import exactly.
    #[test]
    fn expressible_bodies_round_trip_exactly(body in document(spaced_text().boxed(), true)) {
        prop_assume!(canonicalize(&body) == body);
        let md = to_markdown(&body);
        prop_assert_eq!(parse(&md), body, "markdown was:\n{}", md);
    }

    /// P1b: ANY body imports back as its canonical form (formatting Markdown
    /// cannot express is dropped; nothing else changes).
    #[test]
    fn any_body_round_trips_to_canonical(body in document(word_text().boxed(), false)) {
        let md = to_markdown(&body);
        prop_assert_eq!(parse(&md), canonicalize(&body), "markdown was:\n{}", md);
    }

    /// P2: for ANY body (hostile text, any marks), the exported Markdown is a
    /// fixed point: import → export reproduces it byte for byte.
    #[test]
    fn export_is_a_fixed_point(body in document(word_text().boxed(), false)) {
        let md = to_markdown(&body);
        let again = to_markdown(&parse(&md));
        prop_assert_eq!(&again, &md, "body: {:?}", body);
    }

    /// P3: for ANY body, no character of content is lost by export → import
    /// (whitespace at line edges may be normalised).
    #[test]
    fn export_loses_no_content(body in document(word_text().boxed(), false)) {
        let md = to_markdown(&body);
        let squash = |s: String| s.split_whitespace().collect::<Vec<_>>().join(" ");
        prop_assert_eq!(squash(plain_text(&parse(&md))), squash(plain_text(&body)), "markdown was:\n{}", md);
    }

    /// The loss check passes Canonical Markdown: a file Cloudless wrote is never refused.
    #[test]
    fn the_loss_check_passes_canonical_markdown(body in document(word_text().boxed(), false)) {
        let md = to_markdown(&body);
        prop_assert_eq!(lost_tokens(&md), Ok(Vec::new()), "markdown was:\n{}", md);
    }

    /// Every generated Preserved Block is sound wherever it sits, so the suites above and below
    /// do exercise verbatim sources and not their literal-text fallback.
    #[test]
    fn generated_preserved_blocks_are_verbatim_anywhere(
        block in preserved(),
        yaml in front_matter_fields(),
    ) {
        let body = vec![
            Block::FrontMatter { yaml },
            block.clone(),
            Block::Blockquote(vec![block.clone()]),
            Block::Bullet { items: vec![vec![Block::Paragraph(vec![]), block.clone()].into()] },
            Block::Ordered { order: 2, items: vec![vec![para("x"), block].into()] },
        ];
        prop_assert_eq!(canonicalize(&body), body.clone());
        let md = to_markdown(&body);
        prop_assert_eq!(parse(&md), body, "markdown was:\n{}", md);
    }

    /// The Loro tree stores the body exactly.
    #[test]
    fn loro_tree_round_trips(body in document(word_text().boxed(), false)) {
        let doc = LoroDoc::new();
        write_tree(&doc, &body).unwrap();
        prop_assert_eq!(read_tree(&doc).unwrap(), body.clone());
        // And so does a replica that only saw the snapshot.
        let replica = LoroDoc::from_snapshot(&doc.export(ExportMode::Snapshot).unwrap()).unwrap();
        prop_assert_eq!(read_tree(&replica).unwrap(), body);
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases() / 3, max_global_rejects: 200_000, ..ProptestConfig::default() })]

    /// P4: merging back exactly what was exported changes nothing — even for
    /// bodies Markdown cannot represent exactly (empty paragraphs, odd marks).
    #[test]
    fn unchanged_revision_is_a_no_op(body in document(word_text().boxed(), false)) {
        let doc = doc_with(&body);
        let before = read_tree(&doc).unwrap();
        let md = export(&doc).unwrap();
        let merged = merge_into(&doc, &latest(&doc), &md, AGENT);
        prop_assert_eq!(merged.ops, 0, "markdown:\n{}", md);
        prop_assert_eq!(read_tree(&doc).unwrap(), before);
    }

    /// P5: after merging any revision, the body exports exactly that revision's canonical Markdown.
    #[test]
    fn any_revision_lands_exactly(
        from in document(word_text().boxed(), false),
        to in document(word_text().boxed(), false),
    ) {
        let doc = doc_with(&from);
        let revision = to_markdown(&to);
        merge_into(&doc, &latest(&doc), &revision, AGENT);
        prop_assert_eq!(export(&doc).unwrap(), revision);
    }

    /// P6: editing one top-level block touches only that block; every other
    /// block keeps its Loro identity (so concurrent edits inside them survive).
    #[test]
    fn one_block_edit_keeps_other_blocks(
        body in document(word_text().boxed(), false),
        pick in any::<prop::sample::Index>(),
        replacement in blocks(word_text().boxed(), false),
    ) {
        let canonical = canonicalize(&body);
        prop_assume!(canonical.len() >= 2);
        let doc = doc_with(&canonical);
        let ids = block_ids(&doc);
        let index = pick.index(canonical.len());
        let mut revised = canonical.clone();
        revised[index] = canonicalize(&replacement[..1]).into_iter().next().unwrap_or(para("x"));
        prop_assume!(revised[index] != canonical[index]);
        let revision = to_markdown(&revised);
        // Skip revisions where Markdown itself merges blocks (e.g. adjacent lists).
        prop_assume!(parse(&revision).len() == revised.len());
        merge_into(&doc, &latest(&doc), &revision, AGENT);
        // All but the edited block keep their container identity. With
        // duplicate blocks the surviving copy may be either one (an LCS tie).
        let after = block_ids(&doc);
        prop_assert_eq!(after.len(), ids.len());
        let kept = ids.iter().filter(|id| after.contains(id)).count();
        prop_assert!(kept >= ids.len() - 1, "only {} of {} blocks kept identity", kept, ids.len());
        prop_assert_eq!(export(&doc).unwrap(), revision);
    }

    /// P7: a person types in one paragraph while an agent revises another
    /// (or the same) paragraph from an older export; both edits survive.
    #[test]
    fn concurrent_human_and_agent_edits_both_survive(
        words in prop::collection::vec("[a-z]{1,8}( [a-z]{1,8}){0,5}", 2..8),
        human_block in any::<prop::sample::Index>(),
        agent_block in any::<prop::sample::Index>(),
    ) {
        let body: Vec<Block> = words.iter().map(|w| para(w)).collect();
        let server = doc_with(&body);
        let human = peer_copy(&server, HUMAN);
        let base = latest(&server);
        let exported = export(&server).unwrap();

        let h = human_block.index(body.len());
        human_types(&human, h, false, "HUMAN ");

        let a = agent_block.index(body.len());
        let mut revised = parse(&exported);
        if let Block::Paragraph(content) = &mut revised[a] {
            content.push(Inline::Text(" AGENT".into(), Marks::default()));
        }
        server.import(&human.export(ExportMode::all_updates()).unwrap()).unwrap();
        merge_into(&server, &base, &to_markdown(&revised), AGENT);
        sync(&server, &human);

        let text = plain_text(&read_tree(&server).unwrap());
        prop_assert_eq!(text.matches("HUMAN").count(), 1, "{}", text);
        prop_assert_eq!(text.matches("AGENT").count(), 1, "{}", text);
        prop_assert_eq!(read_tree(&server).unwrap(), read_tree(&human).unwrap());
    }

    /// Verifies: TEAM.SYS.DOCS-R11. P8: a person types in any cell of a structured table while an
    /// agent, from the same base, edits any body cell (the same one included) and may add a
    /// column anywhere. Both edits survive, the person's lands in its own cell (moved over by the
    /// new column), and the table is never duplicated.
    #[test]
    fn concurrent_edits_to_one_table_both_survive(
        body in prop::collection::vec(prop::collection::vec("[a-z]{1,6}", 2), 1..5),
        human_cell in (any::<prop::sample::Index>(), any::<prop::sample::Index>()),
        agent_cell in (any::<prop::sample::Index>(), any::<prop::sample::Index>()),
        new_column in prop::option::of(0usize..=2),
    ) {
        let text = |s: &str| vec![Inline::Text(s.into(), Marks::default())];
        let mut rows: Vec<Vec<Vec<Inline>>> = vec![vec![text("first"), text("second")]];
        rows.extend(body.iter().map(|row| row.iter().map(|cell| text(cell)).collect()));
        let table = Block::Table { align: vec![None, None], rows: rows.clone() };
        let server = doc_with(&[para("before"), table, para("after")]);
        let human = peer_copy(&server, HUMAN);
        let base = latest(&server);

        let (hr, hc) = (human_cell.0.index(rows.len()), human_cell.1.index(2));
        human_types_in_cell(&human, 1, (hr, hc), false, "HUMAN");

        let (ar, ac) = (1 + agent_cell.0.index(body.len()), agent_cell.1.index(2));
        let mut revised = rows.clone();
        revised[ar][ac].push(Inline::Text("AGENT".into(), Marks::default()));
        if let Some(at) = new_column {
            for (index, row) in revised.iter_mut().enumerate() {
                row.insert(at, text(if index == 0 { "added" } else { "new" }));
            }
        }
        let width = revised[0].len();
        let revision = to_markdown(&[
            para("before"),
            Block::Table { align: vec![None; width], rows: revised },
            para("after"),
        ]);
        server.import(&human.export(ExportMode::all_updates()).unwrap()).unwrap();
        merge_into(&server, &base, &revision, AGENT);
        sync(&server, &human);

        let after = read_tree(&server).unwrap();
        prop_assert_eq!(after.len(), 3);
        let Block::Table { rows: merged, .. } = &after[1] else {
            return Err(TestCaseError::fail(format!("not a table: {after:?}")));
        };
        let cell_text = |cell: &[Inline]| -> String {
            cell.iter().map(|inline| match inline {
                Inline::Text(text, _) => text.as_str(),
                Inline::Break => "\n",
            }).collect()
        };
        let all: Vec<String> = merged.iter().flatten().map(|cell| cell_text(cell)).collect();
        prop_assert_eq!(all.iter().filter(|cell| cell.contains("HUMAN")).count(), 1, "{:?}", all);
        prop_assert_eq!(all.iter().filter(|cell| cell.contains("AGENT")).count(), 1, "{:?}", all);
        let column = hc + usize::from(new_column.is_some_and(|at| at <= hc));
        let original = cell_text(&rows[hr][hc]);
        let expected = if (hr, hc) == (ar, ac) {
            format!("HUMAN{original}AGENT")
        } else {
            format!("HUMAN{original}")
        };
        prop_assert_eq!(cell_text(&merged[hr][column]), expected, "{:?}", all);
        prop_assert_eq!(after.clone(), read_tree(&human).unwrap());
    }

    /// Verifies: TEAM.SYS.DOCS-R11. A revision of a stored table of any shape (ragged rows, empty
    /// rows, mis-typed alignments) into any other table lands exactly, edits the table in place,
    /// and merging that export back changes nothing.
    #[test]
    fn a_table_revised_into_any_table_lands_in_place(
        from in table(word_text().boxed()),
        to in table(word_text().boxed()),
        empty_row in prop::option::weighted(0.2, any::<prop::sample::Index>()),
    ) {
        let mut from = from;
        if let (Some(at), Block::Table { align, rows }) = (empty_row, &mut from) {
            let at = at.index(rows.len() + 1);
            rows.insert(at, Vec::new());
            align.resize(rows[0].len(), None);
        }
        let revision = to_markdown(&[para("x"), to]);
        prop_assume!(matches!(parse(&revision).as_slice(), [_, Block::Table { .. }]));
        // A table with no cell at all shows nothing, so a revision cannot mention it (as with
        // an empty paragraph) and it stays.
        prop_assume!(matches!(&from, Block::Table { rows, .. } if rows.iter().any(|row| !row.is_empty())));
        let doc = doc_with(&[para("x"), from]);
        let ids = block_ids(&doc);
        merge_into(&doc, &latest(&doc), &revision, AGENT);
        prop_assert_eq!(export(&doc).unwrap(), revision.clone());
        prop_assert_eq!(block_ids(&doc), ids);
        let again = merge_into(&doc, &latest(&doc), &revision, AGENT ^ 1);
        prop_assert_eq!(again.ops, 0);
    }

    /// P8b: a person and an agent edit different rows of one table that stays a Preserved Block
    /// (its header holds HTML) from one base. Both edits survive, the rows keep their characters,
    /// and the block is never duplicated.
    #[test]
    fn concurrent_edits_to_one_preserved_block_both_survive(
        cells in prop::collection::vec("[a-z]{1,6}", 2..6),
        human_row in any::<prop::sample::Index>(),
        agent_row in any::<prop::sample::Index>(),
    ) {
        let row = |cell: &str| format!("| {cell} |");
        let rows: Vec<String> = cells.iter().map(|cell| row(cell)).collect();
        let table = format!("| head <br> |\n|---|\n{}", rows.join("\n"));
        let body = [Block::Preserved { kind: PreservedKind::Table, source: table.clone() }];
        let server = doc_with(&body);
        let human = peer_copy(&server, HUMAN);
        let base = latest(&server);

        let h = human_row.index(rows.len());
        let offset = "| head <br> |\n|---|\n".len()
            + rows[..h].iter().map(|row| row.len() + 1).sum::<usize>()
            + 2;
        human_inserts(&human, 0, offset, "HUMAN");

        let a = agent_row.index(rows.len());
        let mut revised = rows.clone();
        revised[a] = row(&format!("{}AGENT", cells[a]));
        let revision = format!("| head <br> |\n|---|\n{}\n", revised.join("\n"));
        server.import(&human.export(ExportMode::all_updates()).unwrap()).unwrap();
        merge_into(&server, &base, &revision, AGENT);
        sync(&server, &human);

        let after = read_tree(&server).unwrap();
        prop_assert_eq!(after.len(), 1);
        let Block::Preserved { kind, source } = &after[0] else {
            return Err(TestCaseError::fail(format!("not preserved: {after:?}")));
        };
        prop_assert_eq!(*kind, PreservedKind::Table);
        prop_assert_eq!(source.matches("HUMAN").count(), 1, "{}", source);
        prop_assert_eq!(source.matches("AGENT").count(), 1, "{}", source);
        prop_assert_eq!(after.clone(), read_tree(&human).unwrap());
    }

    /// P9: a source a concurrent edit left in any shape still exports stably as literal text, a
    /// fixed point with no content lost, and merging that export back changes nothing.
    #[test]
    fn a_source_of_any_shape_exports_stably(
        kind in prop::sample::select(vec![PreservedKind::Table, PreservedKind::Html]),
        source in "[a-z|<>:* #-]{0,12}(\n[a-z|<>:* #-]{0,12}){0,3}",
        rest in blocks(word_text().boxed(), false),
    ) {
        let mut body = vec![Block::Preserved { kind, source }];
        body.extend(rest);
        let doc = doc_with(&body);
        let md = export(&doc).unwrap();
        prop_assert_eq!(to_markdown(&parse(&md)), md.clone(), "body: {:?}", body);
        let squash = |s: String| s.split_whitespace().collect::<Vec<_>>().join(" ");
        prop_assert_eq!(squash(plain_text(&parse(&md))), squash(plain_text(&canonicalize(&body))));
        let merged = merge_into(&doc, &latest(&doc), &md, AGENT);
        prop_assert_eq!(merged.ops, 0, "markdown:\n{}", md);
    }

    /// P9b: a structured table of any shape a concurrent edit can leave (ragged rows, empty
    /// rows, mis-typed alignments) exports stably: a fixed point, no content lost, and merging
    /// that export back changes nothing.
    #[test]
    fn a_table_of_any_shape_exports_stably(
        table in table(word_text().boxed()),
        empty_row in prop::option::weighted(0.2, any::<prop::sample::Index>()),
        rest in blocks(word_text().boxed(), false),
    ) {
        let mut table = table;
        if let (Some(at), Block::Table { align, rows }) = (empty_row, &mut table) {
            let at = at.index(rows.len() + 1);
            rows.insert(at, Vec::new());
            align.resize(rows[0].len(), None);
        }
        let mut body = vec![table];
        body.extend(rest);
        let doc = doc_with(&body);
        prop_assert_eq!(read_tree(&doc).unwrap(), body.clone());
        let md = export(&doc).unwrap();
        prop_assert_eq!(to_markdown(&parse(&md)), md.clone(), "body: {:?}", body);
        let squash = |s: String| s.split_whitespace().collect::<Vec<_>>().join(" ");
        prop_assert_eq!(squash(plain_text(&parse(&md))), squash(plain_text(&canonicalize(&body))));
        let merged = merge_into(&doc, &latest(&doc), &md, AGENT);
        prop_assert_eq!(merged.ops, 0, "markdown:\n{}", md);
    }

    /// P10: a structured table's link through a reference definition keeps its target in its
    /// cell, anywhere and beside any body. The export is a fixed point, and bringing the
    /// definition back changes nothing.
    #[test]
    fn a_tables_reference_link_keeps_its_target(
        text in "[a-z]{1,6}( [a-z]{1,6})?",
        path in "[a-z]{1,6}",
        place in 0..3,
        rest in blocks(word_text().boxed(), false),
    ) {
        // A placeholder paragraph where the table goes, replaced by its lines and their prefix.
        let placeholder = para("tableplaceholder");
        let (first, prefix) = match place {
            0 => (placeholder, ""),
            1 => (Block::Blockquote(vec![placeholder]), "> "),
            _ => (Block::Bullet { items: vec![vec![placeholder].into()] }, "  "),
        };
        let mut body = vec![first];
        body.extend(rest);
        let table = format!("| a |\n{prefix}|---|\n{prefix}| [{text}][r] |");
        let definition = format!("\n[r]: https://x.test/{path}\n");
        let revision = format!(
            "{}{definition}",
            to_markdown(&body).replacen("tableplaceholder", &table, 1)
        );

        let doc = doc_with(&[]);
        merge_into(&doc, &latest(&doc), &revision, AGENT);
        let md = export(&doc).unwrap();
        let link = format!("| [{text}](https://x.test/{path}) |");
        prop_assert!(md.contains(&link), "markdown:\n{}", md);
        prop_assert_eq!(to_markdown(&parse(&md)), md.clone());

        let unchanged = merge_into(&doc, &latest(&doc), &md, HUMAN);
        prop_assert_eq!(unchanged.ops, 0, "markdown:\n{}", md);
        let again = format!("{md}{definition}");
        let unchanged = merge_into(&doc, &latest(&doc), &again, HUMAN + 1);
        prop_assert_eq!(unchanged.ops, 0, "markdown:\n{}", again);
    }

    /// P10b: a link through a reference definition in a table that stays a Preserved Block keeps
    /// its target in the paragraph after the table, anywhere and beside any body. The export is a
    /// fixed point, and bringing the definition back changes nothing.
    #[test]
    fn a_preserved_tables_reference_link_keeps_its_target(
        text in "[a-z]{1,6}( [a-z]{1,6})?",
        path in "[a-z]{1,6}",
        place in 0..3,
        rest in blocks(word_text().boxed(), false),
    ) {
        let table = Block::Preserved {
            kind: PreservedKind::Table,
            source: format!("| a <br> |\n|---|\n| [{text}][r] |"),
        };
        let mut body = vec![match place {
            0 => table,
            1 => Block::Blockquote(vec![table]),
            _ => Block::Bullet { items: vec![vec![Block::Paragraph(vec![]), table].into()] },
        }];
        body.extend(rest);
        let definition = format!("\n[r]: https://x.test/{path}\n");
        let revision = format!("{}{definition}", to_markdown(&body));

        let doc = doc_with(&[]);
        merge_into(&doc, &latest(&doc), &revision, AGENT);
        let md = export(&doc).unwrap();
        let link = format!("[{text}](https://x.test/{path})");
        prop_assert!(md.contains(&link), "markdown:\n{}", md);
        prop_assert_eq!(to_markdown(&parse(&md)), md.clone());

        let unchanged = merge_into(&doc, &latest(&doc), &md, HUMAN);
        prop_assert_eq!(unchanged.ops, 0, "markdown:\n{}", md);
        let again = format!("{md}{definition}");
        let unchanged = merge_into(&doc, &latest(&doc), &again, HUMAN + 1);
        prop_assert_eq!(unchanged.ops, 0, "markdown:\n{}", again);
    }
}

// ---------------------------------------------------------------- regressions

/// Found at 30 000 cases: comrak writes this as a link reference definition,
/// which would silently delete the paragraph.
#[test]
fn text_that_reads_as_a_reference_definition_is_not_lost() {
    let body = vec![Block::Paragraph(vec![
        Inline::Text(
            "]:".into(),
            Marks {
                code: true,
                link: Some(Link {
                    href: "https://a.test/".into(),
                    title: None,
                }),
                ..Marks::default()
            },
        ),
        Inline::Text("a".into(), Marks::default()),
    ])];
    let md = to_markdown(&body);
    assert_eq!(plain_text(&parse(&md)), plain_text(&body));
    assert_eq!(to_markdown(&parse(&md)), md);
    // The same body inside a quoted list, as the generator first found it.
    let nested = vec![Block::Blockquote(vec![Block::Ordered {
        order: 1,
        items: vec![body.clone().into()],
    }])];
    let md = to_markdown(&nested);
    assert_eq!(plain_text(&parse(&md)), plain_text(&nested));
    assert_eq!(to_markdown(&parse(&md)), md);
}

/// Whitespace on a source's final line is part of the source, but a blank final line does not
/// re-import, so that source is not sound. Nothing is lost, and the export is a fixed point.
#[test]
fn a_stored_source_with_a_blank_final_line_exports_as_literal_text() {
    for ending in ["\n", "\n  ", "\n\n"] {
        let body = vec![Block::Preserved {
            kind: PreservedKind::Html,
            source: format!("<div>\nx\n</div>{ending}"),
        }];
        let md = to_markdown(&body);
        assert_eq!(
            md, "\\<div\\> x \\</div\\>\n",
            "from a source ending {ending:?}"
        );
        assert_eq!(to_markdown(&parse(&md)), md);
    }
}

/// Found at 20 000 cases: with duplicate blocks, either copy may survive an edit
/// to one of them; both alignments change exactly one block.
#[test]
fn duplicate_blocks_tie_keeps_all_but_one_identity() {
    let rule_quote = Block::Blockquote(vec![Block::Rule]);
    let canonical = vec![para("a"), para("a"), rule_quote.clone()];
    let doc = doc_with(&canonical);
    let ids = block_ids(&doc);
    let revision = to_markdown(&[para("a"), rule_quote.clone(), rule_quote]);
    let merged = merge_into(&doc, &latest(&doc), &revision, AGENT);
    assert!(merged.ops > 0);
    let after = block_ids(&doc);
    assert_eq!(after.len(), 3);
    assert_eq!(ids.iter().filter(|id| after.contains(id)).count(), 2);
    assert_eq!(export(&doc).unwrap(), revision);
}

// ---------------------------------------------------------------- merge behaviour

#[test]
fn formatting_only_revision_marks_without_rewriting_text() {
    let server = doc_with(&[para("Ship it on Friday.")]);
    let run_id = |doc: &LoroDoc| match top_children(doc, 0).get(0) {
        Some(ValueOrContainer::Container(Container::Text(run))) => run.id(),
        _ => unreachable!(),
    };
    let before = run_id(&server);
    let merged = merge_into(&server, &latest(&server), "Ship it on **Friday**.\n", AGENT);
    assert_eq!(run_id(&server), before);
    // A Loro mark is two ops (its start and end anchors); no text ops.
    assert_eq!(merged.ops, 2);
}

fn top_children(doc: &LoroDoc, index: usize) -> loro::LoroList {
    match block_map(doc, index).get("children") {
        Some(ValueOrContainer::Container(Container::List(list))) => list,
        _ => panic!("no children"),
    }
}

#[test]
fn blank_paragraphs_a_person_left_are_kept() {
    let server = doc_with(&[para("one"), Block::Paragraph(vec![]), para("two")]);
    assert_eq!(export(&server).unwrap(), "one\n\ntwo\n");
    merge_into(&server, &latest(&server), "one\n\ntwo changed\n", AGENT);
    assert_eq!(
        read_tree(&server).unwrap(),
        vec![para("one"), Block::Paragraph(vec![]), para("two changed")]
    );
}

#[test]
fn a_blank_body_is_replaced_by_the_first_revision() {
    // A new Document's genesis is one empty paragraph; the first revision edits it in place.
    let server = doc_with(&[]);
    let genesis = block_ids(&server);
    merge_into(&server, &latest(&server), "first\n\nsecond\n", AGENT);
    assert_eq!(
        read_tree(&server).unwrap(),
        vec![para("first"), para("second")]
    );
    assert_eq!(block_ids(&server)[0], genesis[0]);
}

#[test]
fn an_empty_revision_leaves_one_empty_paragraph() {
    let server = doc_with(&[para("one"), para("two")]);
    merge_into(&server, &latest(&server), "", AGENT);
    assert_eq!(read_tree(&server).unwrap(), vec![Block::Paragraph(vec![])]);
    assert_eq!(export(&server).unwrap(), "");
}

#[test]
fn merge_does_not_change_the_document() {
    let server = doc_with(&[para("one")]);
    let before = latest(&server);
    let merged = merge(&server, &before, "two\n", AGENT).unwrap();
    assert!(merged.ops > 0);
    assert_eq!(latest(&server), before);
    assert_eq!(export(&server).unwrap(), "one\n");
}

#[test]
fn an_unknown_base_is_refused() {
    let server = doc_with(&[para("one")]);
    let other = doc_with(&[para("elsewhere")]);
    other.set_peer_id(77).unwrap();
    merge_into(&other, &latest(&other), "moved on\n", 78);
    assert!(matches!(
        merge(&server, &latest(&other), "x\n", AGENT),
        Err(MergeError::BaseUnavailable)
    ));
}

#[test]
fn a_peer_with_operations_is_refused() {
    let server = doc_with(&[para("one")]);
    merge_into(&server, &latest(&server), "two\n", AGENT);
    assert!(matches!(
        merge(&server, &latest(&server), "three\n", AGENT),
        Err(MergeError::PeerInUse)
    ));
    assert!(matches!(
        merge(&server, &latest(&server), "three\n", 1),
        Err(MergeError::PeerInUse)
    ));
}

#[test]
fn a_document_without_a_body_is_refused() {
    let empty = LoroDoc::new();
    assert!(matches!(
        merge(&empty, &latest(&empty), "x\n", AGENT),
        Err(MergeError::Schema(SchemaViolation::MissingBody))
    ));
    assert_eq!(export(&empty), Err(SchemaViolation::MissingBody));
}

#[test]
fn revision_nesting_is_bounded() {
    let server = doc_with(&[para("x")]);
    // Blockquotes `depth - 1` deep around a paragraph is `depth` tree nodes.
    let quoted = |depth: usize| format!("{}deep\n", "> ".repeat(depth - 1));
    merge_into(&server, &latest(&server), &quoted(MAX_NESTING), AGENT);
    assert!(export(&server).unwrap().ends_with("deep\n"));
    assert!(matches!(
        merge(
            &server,
            &latest(&server),
            &quoted(MAX_NESTING + 1),
            AGENT + 1
        ),
        Err(MergeError::Schema(SchemaViolation::TooDeep))
    ));
    // Far deeper hostile input is refused before any recursive walk.
    for hostile in ["> ".repeat(100_000), "1. ".repeat(50_000)] {
        assert!(matches!(
            merge(&server, &latest(&server), &hostile, AGENT + 2),
            Err(MergeError::Schema(SchemaViolation::TooDeep))
        ));
    }
    // Inline syntax that does not nest is merged as ordinary text.
    for flat in ["*a ".repeat(30_000), "[".repeat(100_000)] {
        assert!(merge(&server, &latest(&server), &flat, AGENT + 2).is_ok());
    }
}

// ---------------------------------------------------------------- Preserved Blocks

fn kept(kind: PreservedKind, source: &str) -> Block {
    Block::Preserved {
        kind,
        source: source.into(),
    }
}

/// A table that stays a Preserved Block: its header holds HTML.
const TABLE: &str = "| a <br> | b |\n|---|---|\n| 1 | 2 |";
const FRONT: &str = "---\ntitle: x\n---";

fn front(yaml: &str) -> Block {
    Block::FrontMatter { yaml: yaml.into() }
}

#[test]
fn a_kind_change_replaces_a_preserved_block() {
    let server = doc_with(&[kept(PreservedKind::Table, TABLE), para("rest")]);
    let ids = block_ids(&server);
    merge_into(&server, &latest(&server), "<div>\n</div>\n\nrest\n", AGENT);
    assert_eq!(
        read_tree(&server).unwrap()[0],
        kept(PreservedKind::Html, "<div>\n</div>")
    );
    let after = block_ids(&server);
    assert_ne!(after[0], ids[0]);
    assert_eq!(after[1], ids[1]);
}

#[test]
fn a_same_kind_edit_keeps_the_block_identity() {
    let server = doc_with(&[kept(PreservedKind::Table, TABLE)]);
    let ids = block_ids(&server);
    let merged = merge_into(
        &server,
        &latest(&server),
        "| a <br> | b |\n|---|---|\n| 1 | 9 |\n",
        AGENT,
    );
    assert_eq!(block_ids(&server), ids);
    // One character deleted and one inserted.
    assert_eq!(merged.ops, 2);
}

// ---------------------------------------------------------------- structured tables

/// A two-column structured table: header `a | b`, alignments left and none, one body row.
fn small_table() -> Block {
    let text = |s: &str| vec![Inline::Text(s.into(), Marks::default())];
    Block::Table {
        align: vec![Some(Align::Left), None],
        rows: vec![vec![text("a"), text("b")], vec![text("1"), text("2")]],
    }
}

/// The map of cell (`row`, `column`) of the table at top-level block `block`.
fn cell_map(doc: &LoroDoc, block: usize, row: usize, column: usize) -> loro::LoroMap {
    let child = |map: &loro::LoroMap, index: usize| -> loro::LoroMap {
        match map.get("children") {
            Some(ValueOrContainer::Container(Container::List(list))) => match list.get(index) {
                Some(ValueOrContainer::Container(Container::Map(map))) => map,
                _ => panic!("no child {index}"),
            },
            _ => panic!("no children"),
        }
    };
    child(&child(&block_map(doc, block), row), column)
}

/// Verifies: TEAM.SYS.DOCS-R11. A revision that changes one cell edits that cell's text in place:
/// the table, its rows and every cell keep their identity.
#[test]
fn a_table_cell_edit_keeps_every_identity() {
    let server = doc_with(&[small_table()]);
    let ids: Vec<_> = (0..2)
        .flat_map(|row| (0..2).map(move |column| (row, column)))
        .map(|(row, column)| cell_map(&server, 0, row, column).id())
        .collect();
    let table = block_ids(&server);
    let merged = merge_into(
        &server,
        &latest(&server),
        "| a | b |\n| :-- | --- |\n| 1 | 9 |\n",
        AGENT,
    );
    assert_eq!(block_ids(&server), table);
    let after: Vec<_> = (0..2)
        .flat_map(|row| (0..2).map(move |column| (row, column)))
        .map(|(row, column)| cell_map(&server, 0, row, column).id())
        .collect();
    assert_eq!(after, ids);
    // One character deleted and one inserted.
    assert_eq!(merged.ops, 2);
}

/// Verifies: TEAM.SYS.DOCS-R11. A revision that only adds empty columns still widens the table:
/// the header row gets every column, though body rows may stay short.
#[test]
fn a_revision_adding_only_empty_columns_widens_the_table() {
    let text = |s: &str| vec![Inline::Text(s.into(), Marks::default())];
    let server = doc_with(&[Block::Table {
        align: vec![None],
        rows: vec![vec![text("a")], vec![text("1")]],
    }]);
    let revision = "| a |  |  |\n| --- | --- | --- |\n| 1 |  |  |\n";
    merge_into(&server, &latest(&server), revision, AGENT);
    assert_eq!(export(&server).unwrap(), revision);
}

/// Verifies: TEAM.SYS.DOCS-R11. A table an older build kept as a Preserved Block, revised into a
/// different table, is replaced by the structured table: the kinds differ.
#[test]
fn a_preserved_table_revised_into_a_structured_table_is_replaced() {
    let server = doc_with(&[
        kept(PreservedKind::Table, "| a |\n|---|\n| 1 |"),
        para("rest"),
    ]);
    let ids = block_ids(&server);
    merge_into(
        &server,
        &latest(&server),
        "| a |\n| --- |\n| 2 |\n\nrest\n",
        AGENT,
    );
    let after = read_tree(&server).unwrap();
    assert!(matches!(after[0], Block::Table { .. }), "{after:?}");
    assert_eq!(after.len(), 2);
    let now = block_ids(&server);
    assert_ne!(now[0], ids[0]);
    assert_eq!(now[1], ids[1]);
}

/// Verifies: TEAM.SYS.DOCS-R11. Concurrent edits can leave a header cell in a body row or a body
/// cell in the header row. A revision of the table names each paired cell for its row, and gives
/// header cells exactly the revision's alignment and body cells none.
#[test]
fn a_table_revision_corrects_cell_names_and_alignments() {
    let server = doc_with(&[small_table()]);
    let header = cell_map(&server, 0, 0, 0);
    header.insert("nodeName", "table_cell").unwrap();
    let body = cell_map(&server, 0, 1, 1);
    body.insert("nodeName", "table_header").unwrap();
    let attributes = |map: &loro::LoroMap| match map.get("attributes") {
        Some(ValueOrContainer::Container(Container::Map(map))) => map,
        _ => panic!("no attributes"),
    };
    attributes(&body).insert("align", "right").unwrap();
    server.commit();
    merge_into(
        &server,
        &latest(&server),
        "| a | b |\n| --- | :-: |\n| 1 | 3 |\n",
        AGENT,
    );
    let name = |map: &loro::LoroMap| map.get("nodeName").unwrap().into_value().unwrap();
    let align = |map: &loro::LoroMap| attributes(map).get("align");
    assert_eq!(name(&cell_map(&server, 0, 0, 0)), "table_header".into());
    assert_eq!(name(&cell_map(&server, 0, 0, 1)), "table_header".into());
    assert_eq!(name(&cell_map(&server, 0, 1, 1)), "table_cell".into());
    assert!(align(&cell_map(&server, 0, 0, 0)).is_none());
    assert_eq!(
        align(&cell_map(&server, 0, 0, 1))
            .unwrap()
            .into_value()
            .unwrap(),
        "center".into()
    );
    assert!(align(&cell_map(&server, 0, 1, 1)).is_none());
    assert_eq!(
        export(&server).unwrap(),
        "| a | b |\n| --- | :-: |\n| 1 | 3 |\n"
    );
}

#[test]
fn new_front_matter_goes_before_a_blank_paragraph_the_revision_cannot_mention() {
    let server = doc_with(&[Block::Paragraph(vec![]), para("text")]);
    merge_into(
        &server,
        &latest(&server),
        &format!("{FRONT}\n\ntext\n"),
        AGENT,
    );
    assert_eq!(
        read_tree(&server).unwrap(),
        vec![front("title: x"), Block::Paragraph(vec![]), para("text")]
    );
}

#[test]
fn paragraph_lines_that_read_as_a_table_stay_a_paragraph() {
    for row in ["|-|", "|---|---|", ":-|-:", "| - |", "-|-"] {
        let body = vec![Block::Paragraph(vec![
            Inline::Text("| a | b |".into(), Marks::default()),
            Inline::Break,
            Inline::Text(row.into(), Marks::default()),
        ])];
        let md = to_markdown(&body);
        assert_eq!(parse(&md), body, "markdown was:\n{md}");
    }
}

#[test]
fn an_exported_rule_never_reads_as_front_matter() {
    let body = vec![Block::Rule, para("between"), Block::Rule];
    let md = to_markdown(&body);
    assert_eq!(md, "-----\n\nbetween\n\n-----\n");
    assert_eq!(parse(&md), body);
}

#[test]
fn every_kind_round_trips_at_the_top_level_and_nested() {
    let body = vec![
        front("title: x"),
        Block::Blockquote(vec![kept(PreservedKind::Table, TABLE), para("q")]),
        Block::Ordered {
            order: 3,
            items: vec![
                vec![
                    Block::Paragraph(vec![]),
                    kept(PreservedKind::Html, "<pre>\n\ntext\n</pre>"),
                ]
                .into(),
            ],
        },
    ];
    let md = to_markdown(&body);
    assert_eq!(parse(&md), body, "markdown was:\n{md}");
    assert_eq!(to_markdown(&parse(&md)), md);
}

#[test]
fn line_endings_in_a_source_become_line_feeds() {
    assert_eq!(
        parse("| a <br> |\r\n|---|\r\n| 1 |\r\n"),
        vec![kept(PreservedKind::Table, "| a <br> |\n|---|\n| 1 |")]
    );
    assert_eq!(
        parse("---\r\nt: 1\r\nu: 2\r\n---\r\n\r\ntext\r\n"),
        vec![front("t: 1\nu: 2"), para("text")]
    );
}

#[test]
fn front_matter_is_only_recognised_where_it_can_be_written() {
    // A blank line inside either delimiter is how rules are written.
    assert_eq!(
        parse("---\n\nbetween\n\n---\n"),
        vec![Block::Rule, para("between"), Block::Rule]
    );
    // Not the first block: a rule, as ever.
    assert_eq!(parse("text\n\n---\nt: 1\n---\n")[1], Block::Rule,);
}

/// The parser recognises at most one front matter, so one revision cannot leave a tree that
/// breaks the first-block rule.
#[test]
fn a_revision_holds_at_most_one_front_matter() {
    let parsed = parse(&format!("{FRONT}\n\n{FRONT}\n"));
    assert_eq!(parsed[0], front("title: x"));
    assert!(
        parsed[1..]
            .iter()
            .all(|block| !matches!(block, Block::FrontMatter { .. }))
    );
}

// ---------------------------------------------------------------- front matter

/// Verifies: TEAM.SYS.DOCS-R13. Front matter is a block of YAML: the writer adds the delimiters,
/// and the YAML comes back exactly, whatever it holds between them.
#[test]
fn front_matter_is_yaml_between_delimiters_the_writer_adds() {
    let yaml = "title: \"a | b\"\ntags: [x, y]\n# a comment\nlist:\n  - <one>\n  - two: --";
    let body = vec![front(yaml), para("text")];
    let md = to_markdown(&body);
    assert_eq!(md, format!("---\n{yaml}\n---\n\ntext\n"));
    assert_eq!(parse(&md), body);
    // Alone, and before a rule, a table and a heading.
    for rest in [
        vec![],
        vec![Block::Rule, para("x")],
        vec![Block::Heading {
            level: 2,
            content: vec![Inline::Text("h".into(), Marks::default())],
        }],
    ] {
        let mut body = vec![front("a: 1")];
        body.extend(rest);
        let md = to_markdown(&body);
        assert_eq!(parse(&md), body, "markdown was:\n{md}");
    }
}

/// Verifies: TEAM.SYS.DOCS-R13. What a Member types into front matter that Markdown cannot carry
/// as it is: a line that would end it early gets a space before it, blank lines directly inside
/// the delimiters go, carriage returns become line feeds, and front matter with nothing in it has
/// no Markdown form. The export imports back as exactly that.
#[test]
fn front_matter_a_member_types_exports_as_markdown_can_carry_it() {
    for (yaml, written) in [
        ("a: 1\n---\nb: 2", Some("a: 1\n ---\nb: 2")),
        ("a: 1\n---  \nb: 2", Some("a: 1\n ---  \nb: 2")),
        ("\n  \na: 1\n\nb: 2\n\t\n", Some("a: 1\n\nb: 2")),
        ("a: 1\r\nb: 2\rc: 3", Some("a: 1\nb: 2\nc: 3")),
        ("----\n --- \n-- -", Some("----\n --- \n-- -")),
        ("", None),
        ("\n \n\t", None),
        ("---", Some(" ---")),
    ] {
        let body = vec![front(yaml), para("text")];
        let md = to_markdown(&body);
        let expected = match written {
            Some(written) => {
                assert_eq!(md, format!("---\n{written}\n---\n\ntext\n"), "{yaml:?}");
                vec![front(written), para("text")]
            }
            None => vec![para("text")],
        };
        assert_eq!(parse(&md), expected, "{yaml:?}: markdown was:\n{md}");
        assert_eq!(canonicalize(&body), expected, "{yaml:?}");
        assert_eq!(to_markdown(&parse(&md)), md, "{yaml:?}");
    }
}

/// Verifies: TEAM.SYS.DOCS-R11 (DELTA-023 #2). Whitespace after either delimiter no longer turns
/// front matter into a rule and a heading: it is front matter, and the delimiters are written
/// without it.
#[test]
fn whitespace_after_a_front_matter_delimiter_is_accepted_and_dropped() {
    for markdown in [
        "--- \ntitle: x\n---\n\ntext\n",
        "---\ntitle: x\n---\t \n\ntext\n",
        "---  \ntitle: x\n--- \ntext\n",
        "\u{feff}--- \r\ntitle: x\r\n---  \r\n\r\ntext\r\n",
    ] {
        assert_eq!(
            parse(markdown),
            vec![front("title: x"), para("text")],
            "{markdown:?}"
        );
        let doc = doc_with(&[]);
        merge_into(&doc, &latest(&doc), markdown, AGENT);
        assert_eq!(export(&doc).unwrap(), "---\ntitle: x\n---\n\ntext\n");
    }
    // The first closing line ends it, with or without whitespace after it.
    assert_eq!(
        parse("---\na: 1\n--- \nb: 2\n---\n"),
        vec![
            front("a: 1"),
            Block::Heading {
                level: 2,
                content: vec![Inline::Text("b: 2".into(), Marks::default())],
            }
        ]
    );
    // Whitespace elsewhere, or a blank line inside a delimiter, is not front matter, as before.
    assert_eq!(
        parse("--- \n\nbetween\n\n--- \n"),
        vec![Block::Rule, para("between"), Block::Rule]
    );
    assert_eq!(parse(" ---\nt: 1\n---\n")[0], Block::Rule);
}

/// Verifies: TEAM.SYS.DOCS-R13. A revision's edit to front matter is a text edit inside the same
/// block, so a concurrent edit to another line survives it.
#[test]
fn a_front_matter_edit_merges_as_text_inside_the_block() {
    let server = doc_with(&[front("title: x\ntags: [a]"), para("text")]);
    let ids = block_ids(&server);
    let base = latest(&server);
    let human = peer_copy(&server, HUMAN);
    human_types(&human, 0, true, ", b]");
    let merged = merge_into(
        &server,
        &base,
        "---\ntitle: y\ntags: [a]\n---\n\ntext\n",
        AGENT,
    );
    assert_eq!(block_ids(&server), ids);
    // One character deleted and one inserted.
    assert_eq!(merged.ops, 2);
    sync(&server, &human);
    assert_eq!(
        read_tree(&server).unwrap()[0],
        front("title: y\ntags: [a], b]")
    );
}

/// Empty front matter, as a Member leaves it while typing, has no Markdown form; a revision that
/// does not mention it keeps it, and one that brings front matter edits it in place, so there is
/// never a second one.
#[test]
fn empty_front_matter_pairs_with_the_revisions_front_matter() {
    let server = doc_with(&[front(""), para("text")]);
    let ids = block_ids(&server);
    assert_eq!(export(&server).unwrap(), "text\n");
    let merged = merge_into(&server, &latest(&server), "text\n", AGENT);
    assert_eq!(merged.ops, 0);
    merge_into(
        &server,
        &latest(&server),
        "---\ntitle: x\n---\n\ntext\n",
        AGENT,
    );
    assert_eq!(
        read_tree(&server).unwrap(),
        vec![front("title: x"), para("text")]
    );
    assert_eq!(block_ids(&server), ids);
}

/// Front matter an older build kept as a Preserved Block exports as the front matter block it
/// imports as, and an unchanged revision of it changes nothing; an edit replaces it with the
/// block.
#[test]
fn front_matter_an_older_build_kept_exports_and_merges_as_the_block() {
    let server = doc_with(&[kept(PreservedKind::FrontMatter, FRONT), para("text")]);
    let md = export(&server).unwrap();
    assert_eq!(md, format!("{FRONT}\n\ntext\n"));
    assert_eq!(merge_into(&server, &latest(&server), &md, AGENT).ops, 0);
    assert_eq!(
        read_tree(&server).unwrap()[0],
        kept(PreservedKind::FrontMatter, FRONT)
    );
    merge_into(
        &server,
        &latest(&server),
        "---\ntitle: y\n---\n\ntext\n",
        AGENT,
    );
    assert_eq!(
        read_tree(&server).unwrap(),
        vec![front("title: y"), para("text")]
    );
    // A stored source that is not front matter any more is literal text, as before.
    let server = doc_with(&[kept(PreservedKind::FrontMatter, "---\n\nt: 1\n---")]);
    assert_eq!(parse(&export(&server).unwrap()), vec![para("--- t: 1 ---")]);
}

/// Verifies: TEAM.SYS.DOCS-R11. A table an older build stored as a Preserved Block, which the
/// editor can now carry, exports as the structured table it imports as: the export stays a fixed
/// point, and merging it back changes nothing. Found at 20 000 cases.
#[test]
fn a_stored_table_source_the_editor_can_carry_exports_as_a_structured_table() {
    for (source, expected) in [
        ("a\n-:", "| a |\n| --: |\n\nafter\n"),
        (
            "| a | b |\n|---|:-:|\n| 1 | 2 |",
            "| a | b |\n| --- | :-: |\n| 1 | 2 |\n\nafter\n",
        ),
    ] {
        let doc = doc_with(&[kept(PreservedKind::Table, source), para("after")]);
        let md = export(&doc).unwrap();
        assert_eq!(md, expected);
        assert_eq!(to_markdown(&parse(&md)), md);
        let merged = merge_into(&doc, &latest(&doc), &md, AGENT);
        assert_eq!(merged.ops, 0);
    }
}

// ---------------------------------------------------------------- task lists

fn task(done: bool, blocks: Vec<Block>) -> Item {
    Item::task(done, blocks)
}

/// Verifies: TEAM.SYS.DOCS-R11. Task items in bullet, ordered, nested and mixed lists, in a
/// quote, empty, and with a non-paragraph block first, write as GFM task items and import back
/// exactly; export is a fixed point.
#[test]
fn task_lists_round_trip_bullet_ordered_nested_and_mixed() {
    let code = Block::Code {
        params: String::new(),
        text: "code".into(),
    };
    let body = vec![
        Block::Bullet {
            items: vec![
                task(false, vec![para("todo")]),
                task(true, vec![para("done")]),
                vec![para("plain")].into(),
            ],
        },
        Block::Ordered {
            order: 3,
            items: vec![
                task(
                    true,
                    vec![
                        para("parent"),
                        Block::Bullet {
                            items: vec![task(false, vec![para("child")])],
                        },
                    ],
                ),
                task(false, vec![para("second")]),
            ],
        },
        Block::Blockquote(vec![Block::Bullet {
            items: vec![
                task(false, vec![Block::Paragraph(vec![])]),
                task(true, vec![Block::Paragraph(vec![]), code.clone()]),
                task(false, vec![Block::Paragraph(vec![]), Block::Rule]),
                task(true, vec![para("two"), para("paragraphs")]),
            ],
        }]),
    ];
    let md = to_markdown(&body);
    assert!(
        md.starts_with(
            "- [ ] todo\n- [x] done\n- plain\n\n<!-- end list -->\n\n3. [x] parent\n   - [ ] child\n4. [ ] second\n"
        ),
        "markdown was:\n{md}"
    );
    assert_eq!(parse(&md), body, "markdown was:\n{md}");
    assert_eq!(to_markdown(&parse(&md)), md);
    let doc = LoroDoc::new();
    write_tree(&doc, &body).unwrap();
    assert_eq!(read_tree(&doc).unwrap(), body);
}

/// Verifies: TEAM.SYS.DOCS-R11. Every GFM spelling of a task item imports as one: `*`, `+`,
/// `)` and `[X]`, written back canonically; an escaped bracket is text.
#[test]
fn task_items_import_from_every_marker() {
    assert_eq!(
        parse("* [X] a\n+ [ ] b\n"),
        vec![
            Block::Bullet {
                items: vec![task(true, vec![para("a")])],
            },
            Block::Bullet {
                items: vec![task(false, vec![para("b")])],
            },
        ]
    );
    assert_eq!(canonical_of("1) [ ] a\n1) [X] b\n"), "1. [ ] a\n2. [x] b\n");
    assert_eq!(
        parse("- \\[x] not a task\n"),
        vec![Block::Bullet {
            items: vec![vec![para("[x] not a task")].into()],
        }]
    );
}

fn canonical_of(markdown: &str) -> String {
    to_markdown(&parse(markdown))
}

/// Verifies: TEAM.SYS.DOCS-R11. A Preserved Block inside a task item keeps its exact source: the
/// task item's content column comes from its opening line.
#[test]
fn a_preserved_block_in_a_task_item_keeps_its_source() {
    for (markdown, marker) in [
        ("- [ ] x\n\n  <div>\n  a\n  </div>\n", "- [ ] x"),
        ("10. [x] y\n\n    <div>\n    b\n    </div>\n", "10. [x] y"),
        ("-   [ ] z\n\n    <div>\n    c\n    </div>\n", "- [ ] z"),
    ] {
        let blocks = parse(markdown);
        let [Block::Bullet { items } | Block::Ordered { items, .. }] = blocks.as_slice() else {
            panic!("not one list: {blocks:?}");
        };
        assert!(items[0].checked.is_some());
        assert!(
            matches!(&items[0].blocks[1], Block::Preserved { kind: PreservedKind::Html, source }
                if source.starts_with("<div>\n") && source.ends_with("\n</div>")),
            "{markdown}: {:?}",
            items[0].blocks
        );
        assert!(canonical_of(markdown).starts_with(marker));
    }
}

/// Verifies: TEAM.SYS.DOCS-R13. A revision that ticks a task edits only the item's `checked`,
/// keeps every identity, and a revision that makes it an ordinary item removes `checked`.
#[test]
fn a_toggle_revision_changes_only_checked() {
    let server = doc_with(&[Block::Bullet {
        items: vec![
            task(false, vec![para("one")]),
            task(false, vec![para("two")]),
        ],
    }]);
    let ids = block_ids(&server);
    let merged = merge_into(&server, &latest(&server), "- [x] one\n- [ ] two\n", AGENT);
    assert_eq!(merged.ops, 1);
    assert_eq!(block_ids(&server), ids);
    assert_eq!(export(&server).unwrap(), "- [x] one\n- [ ] two\n");
    let merged = merge_into(&server, &latest(&server), "- one\n- [ ] two\n", AGENT + 1);
    assert_eq!(merged.ops, 1);
    assert_eq!(
        read_tree(&server).unwrap(),
        vec![Block::Bullet {
            items: vec![vec![para("one")].into(), task(false, vec![para("two")])],
        }]
    );
}

/// Verifies: TEAM.SYS.DOCS-R13. A person ticks a task while an agent, from the same base, edits
/// that task's text: both survive, and the replicas agree.
#[test]
fn a_concurrent_toggle_and_text_edit_both_survive() {
    let server = doc_with(&[Block::Bullet {
        items: vec![task(false, vec![para("ship it")])],
    }]);
    let human = peer_copy(&server, HUMAN);
    let base = latest(&server);
    human_toggles(&human, 0, 0, true);
    server
        .import(&human.export(ExportMode::all_updates()).unwrap())
        .unwrap();
    merge_into(&server, &base, "- [ ] ship it today\n", AGENT);
    sync(&server, &human);
    assert_eq!(export(&server).unwrap(), "- [x] ship it today\n");
    assert_eq!(read_tree(&server).unwrap(), read_tree(&human).unwrap());
}
