//! The body tree format across languages, pinned by committed fixtures in
//! `packages/documents-package/fixtures/body-trees/`:
//!
//! - `from-rust/` holds trees the Rust core writes (every node and mark). The UI suite
//!   (`ui/src/editor/cross-language.test.ts`) loads them through `loro-crdt` and the
//!   `loro-prosemirror` reader and checks them against the shared ProseMirror schema.
//! - `from-binding/` holds snapshots `loro-prosemirror` writes
//!   (`ui/scripts/write-binding-fixtures.mjs`). This suite reads them with the strict reader and
//!   exports them to their recorded Canonical Markdown.
//!
//! Regenerate after a reviewed format change, in this order:
//!
//! 1. `BODY_TREES_BLESS=1 cargo test -p cloudless-documents-package --test cross_language`
//!    writes `from-rust/`.
//! 2. `node packages/documents-package/ui/scripts/write-binding-fixtures.mjs` writes the binding
//!    snapshots into `from-binding/`, starting from the Rust genesis.
//! 3. `BODY_TREES_BLESS=1 cargo test ...` again records each binding tree's `.md` export.
//!
//! The same suite checks that the Rust `loro` and the npm `loro-crdt` are one exact version.

use std::fs;
use std::path::{Path, PathBuf};

use cloudless_documents_package::markdown::testing::parse;
use cloudless_documents_package::markdown::{
    Align, Block, Inline, Marks, PreservedKind, export, read_tree, write_tree,
};
use loro::{ExportMode, LoroDoc};

/// Every node and mark of the schema in one body, beyond what the corpus already covers.
const ALL_NODES: &str = "# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six\n\n\
Plain **strong** *em* ~~strike~~ `code` [link](https://example.com/a \"Title\") \
[bare](https://example.com/b) ***both*** and a hard  \nbreak.\n\n\
- [ ] open task\n- [x] done task\n- plain item\n\n\
> A quote\n>\n> - with a list\n\n\
1. first\n2. second\n   - nested **bold**\n\n\
5. five\n6. six\n\n\
---\n\n\
```rust\nfn main() {}\n```\n\n\
```\nplain code\n```\n\n\
| Left | Centre | Right | None |\n|:--|:-:|--:|---|\n| **b** | `c \\| d` | [l](https://example.com/c) |  |\n";

/// Tables nested in a list item and in a blockquote.
const NESTED_TABLES: &str = "- item\n\n  | a | b |\n  |---|--:|\n  | 1 | 2 |\n\n\
> | c |\n> |:-:|\n> | 3 |\n";

/// Every kind of Preserved Block, top level and nested, after the front matter an older build
/// kept as one ([`preserved_kinds`]). Its tables hold inline HTML, so they stay Preserved Blocks.
const PRESERVED_KINDS: &str = "| a <br> | b |\n|---|---|\n| 1 | 2 |\n\n\
<div class=\"x\">\n</div>\n\n\
> | <b>c</b> |\n> |---|\n\n\
- item\n\n  <!-- note -->\n";

/// [`PRESERVED_KINDS`] after front matter as a Preserved Block, which import no longer makes but
/// a tree an older build wrote still holds.
fn preserved_kinds() -> Vec<Block> {
    let mut blocks = vec![Block::Preserved {
        kind: PreservedKind::FrontMatter,
        source: "---\ntitle: \"a | b\"\n---".into(),
    }];
    blocks.extend(parse(PRESERVED_KINDS));
    blocks
}

/// A table as concurrent edits can leave it: a short header row, an empty row and a long row.
fn ragged_table() -> Vec<Block> {
    let text = |value: &str| vec![Inline::Text(value.into(), Marks::default())];
    vec![Block::Table {
        align: vec![Some(Align::Right)],
        rows: vec![
            vec![text("h")],
            vec![],
            vec![text("1"), text("2"), Vec::new()],
        ],
    }]
}

/// Where a Rust fixture comes from.
enum Source {
    Markdown(String),
    Blocks(Vec<Block>),
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/body-trees")
}

fn blessing() -> bool {
    std::env::var_os("BODY_TREES_BLESS").is_some()
}

/// What each Rust fixture is written from: a genesis, one body with every node and mark, the
/// canonical corpus, one body with every kind of Preserved Block, nested tables, and a ragged
/// table.
fn rust_sources() -> Vec<(String, Source)> {
    let corpus =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/markdown-corpus/canonical");
    let mut files: Vec<PathBuf> = fs::read_dir(corpus)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "md"))
        .collect();
    files.sort();
    let mut sources = vec![
        ("00-genesis".to_owned(), Source::Markdown(String::new())),
        (
            "01-all-nodes".to_owned(),
            Source::Markdown(ALL_NODES.to_owned()),
        ),
    ];
    for (index, path) in files.iter().enumerate() {
        let stem = path.file_stem().unwrap().to_string_lossy();
        let name = stem.split_once('-').map_or(&*stem, |(_, rest)| rest);
        sources.push((
            format!("{:02}-corpus-{name}", index + 2),
            Source::Markdown(fs::read_to_string(path).unwrap()),
        ));
    }
    let next = files.len() + 2;
    sources.push((
        format!("{next:02}-preserved-all-kinds"),
        Source::Blocks(preserved_kinds()),
    ));
    sources.push((
        format!("{:02}-nested-tables", next + 1),
        Source::Markdown(NESTED_TABLES.to_owned()),
    ));
    sources.push((
        format!("{:02}-ragged-table", next + 2),
        Source::Blocks(ragged_table()),
    ));
    sources
}

/// The tree the Rust core writes for `markdown`, as one Loro snapshot from a fixed peer.
fn rust_tree(markdown: &str, peer: u64) -> LoroDoc {
    blocks_tree(&parse(markdown), peer)
}

fn blocks_tree(blocks: &[Block], peer: u64) -> LoroDoc {
    let doc = LoroDoc::new();
    doc.set_peer_id(peer).unwrap();
    write_tree(&doc, blocks).unwrap();
    doc
}

fn source_tree(source: &Source, peer: u64) -> LoroDoc {
    match source {
        Source::Markdown(markdown) => rust_tree(markdown, peer),
        Source::Blocks(blocks) => blocks_tree(blocks, peer),
    }
}

fn snapshot_of(path: &Path) -> LoroDoc {
    let doc = LoroDoc::new();
    doc.import(&fs::read(path).unwrap()).unwrap();
    doc
}

fn names(dir: &Path, extension: &str) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == extension))
        .map(|path| path.file_stem().unwrap().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn rust_written_trees_are_the_committed_fixtures() {
    let dir = fixtures().join("from-rust");
    let sources = rust_sources();
    if blessing() {
        fs::create_dir_all(&dir).unwrap();
        for entry in fs::read_dir(&dir).unwrap() {
            fs::remove_file(entry.unwrap().path()).unwrap();
        }
        for (index, (name, source)) in sources.iter().enumerate() {
            let doc = source_tree(source, index as u64 + 1);
            fs::write(
                dir.join(format!("{name}.loro")),
                doc.export(ExportMode::Snapshot).unwrap(),
            )
            .unwrap();
            fs::write(dir.join(format!("{name}.md")), export(&doc).unwrap()).unwrap();
        }
    }
    let expected: Vec<String> = sources.iter().map(|(name, _)| name.clone()).collect();
    assert_eq!(
        names(&dir, "loro"),
        expected,
        "regenerate with BODY_TREES_BLESS=1"
    );
    for (index, (name, source)) in sources.iter().enumerate() {
        let committed = snapshot_of(&dir.join(format!("{name}.loro")));
        let recorded = fs::read_to_string(dir.join(format!("{name}.md"))).unwrap();
        let fresh = source_tree(source, index as u64 + 1);
        let blocks =
            read_tree(&committed).unwrap_or_else(|violation| panic!("{name}: {violation:?}"));
        assert_eq!(export(&committed).unwrap(), recorded, "{name}");
        assert_eq!(export(&fresh).unwrap(), recorded, "{name}");
        assert_eq!(
            blocks,
            read_tree(&fresh).unwrap(),
            "{name}: the Rust writer no longer writes the committed tree"
        );
    }
}

#[test]
fn binding_written_trees_read_and_export_to_their_recorded_markdown() {
    let dir = fixtures().join("from-binding");
    let trees = names(&dir, "loro");
    assert!(
        trees.len() >= 8,
        "the binding fixtures are present: {trees:?}"
    );
    for name in trees {
        let doc = snapshot_of(&dir.join(format!("{name}.loro")));
        read_tree(&doc).unwrap_or_else(|violation| panic!("{name}: {violation:?}"));
        let markdown = export(&doc).unwrap();
        let path = dir.join(format!("{name}.md"));
        if blessing() {
            fs::write(&path, &markdown).unwrap();
        }
        assert_eq!(
            markdown,
            fs::read_to_string(&path).unwrap_or_default(),
            "{name}: regenerate with BODY_TREES_BLESS=1"
        );
        // A binding tree is already canonical: its export imports to the same export again.
        let again = rust_tree(&markdown, 7);
        assert_eq!(export(&again).unwrap(), markdown, "{name}");
    }
}

/// The version a lockfile resolves for `name`, from `name = "..."` followed by `version = "..."`.
fn cargo_lock_version(lock: &str, name: &str) -> Option<String> {
    let mut lines = lock.lines();
    while let Some(line) = lines.next() {
        if line.trim() == format!("name = \"{name}\"") {
            let version = lines.next()?.trim();
            return Some(
                version
                    .strip_prefix("version = \"")?
                    .strip_suffix('"')?
                    .to_owned(),
            );
        }
    }
    None
}

#[test]
fn rust_loro_and_npm_loro_crdt_are_one_exact_version() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let cargo = cargo_lock_version(
        &fs::read_to_string(root.join("Cargo.lock")).unwrap(),
        "loro",
    )
    .expect("Cargo.lock resolves loro");
    let npm: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(root.join("package-lock.json")).unwrap()).unwrap();
    let crdt = npm["packages"]["node_modules/loro-crdt"]["version"]
        .as_str()
        .expect("package-lock.json resolves loro-crdt");
    assert_eq!(
        cargo, crdt,
        "Rust loro and npm loro-crdt must be the same version"
    );
}

#[test]
fn internal_link_fixture_retains_its_encoded_destination() {
    let href = "cloudless://team.cloudless.documents.team/documents/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#caf%C3%A9%25%28one%29";
    let markdown = format!("## Café\n\n[Heading]({href})\n");
    let path = fixtures().join("internal-link.loro");
    if blessing() {
        fs::write(
            &path,
            rust_tree(&markdown, 42)
                .export(ExportMode::Snapshot)
                .unwrap(),
        )
        .unwrap();
    }
    let doc = snapshot_of(&path);
    let exported = export(&doc).unwrap();
    assert_eq!(
        exported
            .split("](")
            .nth(1)
            .unwrap()
            .split(')')
            .next()
            .unwrap(),
        href
    );
}
