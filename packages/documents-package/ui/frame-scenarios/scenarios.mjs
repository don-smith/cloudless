// The rendered-editor frame scenarios. Each runs in a fresh page, with views mounted in
// sandboxed frames under the frame policy, and drives them with real keyboard and pointer input.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_UPDATE } from "./backend.mjs";
import { DOCUMENT, sleep } from "./harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ALL_NODES = fs.readFileSync(path.resolve(here, "../../fixtures/body-trees/from-rust/01-all-nodes.md"), "utf8");
const MOD = "ControlOrMeta";
/** As a person would, lets the editor see a selection before acting on it. */
const SELECTION_SETTLE_MS = 80;
/** macOS moves to a line's ends with Cmd+Arrow; Home and End only scroll there. */
const mac = process.platform === "darwin";
const LINE_START = mac ? "Meta+ArrowLeft" : "Home";
const LINE_END = mac ? "Meta+ArrowRight" : "End";
const DOCUMENT_END = mac ? "Meta+ArrowDown" : "Control+End";

async function type(h, text) {
  await h.page.keyboard.type(text, { delay: 5 });
}

async function press(h, key, times = 1) {
  for (let index = 0; index < times; index += 1) await h.page.keyboard.press(key);
  // A person never moves the caret and acts in the same instant: let the editor see where it went.
  if (/Arrow|Home|End/.test(key)) await sleep(SELECTION_SETTLE_MS);
}


/** Selects the previous `count` characters with Shift+ArrowLeft. */
async function selectBack(h, count) {
  await press(h, "Shift+ArrowLeft", count);
}

/** Selects the next `count` characters with Shift+ArrowRight. */
async function selectForward(h, count) {
  await press(h, "Shift+ArrowRight", count);
}

/** Types `word`, applies a mark with `chord` to it, and types on unformatted. */
async function markWord(h, word, chord) {
  await type(h, word);
  await selectBack(h, word.length);
  await press(h, chord);
  await press(h, LINE_END);
  await press(h, chord);
  await type(h, " ");
}

/** Puts the caret in the `index`th top-level block of `view`, at its start or end. */
async function caret(h, view, index, where = "end") {
  await h.editor(view).locator(":scope > *").nth(index).click();
  await press(h, where === "end" ? LINE_END : LINE_START);
}

/** Dispatches a real paste event, as the browser does, carrying `data` on its clipboard. */
async function paste(h, view, data) {
  await h.rawFrame(view).evaluate((items) => {
    const body = document.getElementById("cloudless-package-host").shadowRoot.querySelector(".ProseMirror");
    const transfer = new DataTransfer();
    for (const [type, value] of Object.entries(items)) transfer.setData(type, value);
    body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, data);
}

function authored(h, installation) {
  return h.workspace.records.filter((record) => record.author === installation);
}

/** `count` distinct paragraphs of about `each` characters, as Markdown. */
function paragraphsMarkdown(count, each, label = "P") {
  return Array.from({ length: count }, (_, index) => `${label}${index} ${"lorem ipsum dolor sit amet ".repeat(Math.ceil(each / 27))}`.slice(0, each).trim()).join("\n\n");
}

/** Gives Installation `id` a large body through port-style revisions of at most one record each. */
async function largeBody(h, id, views, count, each) {
  const half = Math.ceil(count / 2);
  h.workspace.installation(id).revise(`${paragraphsMarkdown(half, each)}\n`);
  await h.converge(views, 30_000);
  h.workspace.installation(id).revise(`${paragraphsMarkdown(half, each)}\n\n${paragraphsMarkdown(count - half, each, "Q")}\n`);
  return h.converge(views, 30_000);
}

/** Waits until the editor notice of `view` reads `pattern`. */
async function noticeMatches(h, view, pattern) {
  const notice = h.frame(view).locator(".editor-notice");
  await h.waitFor(async () => await notice.isVisible() && pattern.test(await notice.innerText()), `${view} notice ${pattern}`);
}

/** Hides the editor notice of `view`, so the next refusal is seen afresh. */
async function clearNotice(h, view) {
  await h.rawFrame(view).evaluate(() => {
    const notice = document.getElementById("cloudless-package-host").shadowRoot.querySelector(".editor-notice");
    if (notice) { notice.hidden = true; notice.textContent = ""; }
  });
}

/** Markdown syntax that must never appear in what a Member sees while editing. */
const MARKDOWN_SYNTAX = [/\*\*/, /~~/, /```/, /\]\(/, /^#{1,6} /m, /^> /m, /^- /m, /^\d+\. /m, /^-{3,}$/m, /`[^`]+`/];

async function assertNoMarkdown(h, view) {
  const visible = await h.visibleText(view);
  for (const pattern of MARKDOWN_SYNTAX) {
    const match = pattern.exec(visible);
    assert.equal(match, null, `${view} shows Markdown ${pattern}: ${JSON.stringify(visible.slice(Math.max(0, (match?.index ?? 0) - 80), (match?.index ?? 0) + 80))}`);
  }
  const fields = await h.rawFrame(view).evaluate(() => [...document.getElementById("cloudless-package-host").shadowRoot.querySelectorAll("textarea, input:not([type=checkbox])")]
    .filter((field) => field.offsetParent !== null).map((field) => field.value));
  for (const value of fields) assert.equal(value, "", `${view} shows text in a visible field`);
}

const EXPECTED_ALL_NODES = [
  "# Heading one",
  "",
  "###### Six",
  "",
  "## Two",
  "",
  "Plain **bold** *italic* ~~strike~~ `code` **keys** *slant* ~~gone~~ `mono` [site](https://example.com/a) end\\",
  "after break",
  "",
  "> quoted",
  "",
  "- bullet a",
  "- bullet b",
  "  - nested",
  "",
  "<!-- end list -->",
  "",
  "1. first",
  "2. second",
  "",
  "<!-- end list -->",
  "",
  "- shortcut item",
  "",
  "> quoted by key",
  "",
  "-----",
  "",
  "between",
  "",
  "-----",
  "",
  "```rust",
  "fn main() {}",
  "```",
  "",
  "```",
  "plain code",
  "```",
  "",
  "```",
  "shortcut code",
  "```",
  "",
  "back to text",
  "",
  "Last line.",
  "",
].join("\n");

const FRONT_MATTER = '---\ntitle: "a | b"\n---';
// A table the editor cannot carry as a structured table (its header holds HTML) stays preserved.
const TABLE = "| a <br> | b |\n|---|---|\n| 1 | 2 |";
const HTML_BLOCK = '<div class="x">\n  <b>kept</b>\n</div>';
const PRESERVED_MARKDOWN = `${FRONT_MATTER}\n\nFirst paragraph.\n\n${TABLE}\n\nSecond paragraph.\n\n${HTML_BLOCK}\n\nThird paragraph.\n`;
const FRONT_MATTER_YAML = 'title: "a | b"\ntags: [x]';
const FRONT_MATTER_MARKDOWN = `---\n${FRONT_MATTER_YAML}\n---\n\nFirst paragraph.\n`;
const TASKS_MARKDOWN = "# Checklist\n\n- [ ] Pick a design\n- [x] Write the plan\n- Plain item\n";
const PRESERVED_TOOLTIP = "Kept exactly as written. Edit it in a mapped file or ask an agent.";

/** The frames of `view` as `[label, source]`, read from the DOM. */
async function frames(h, view) {
  const frame = h.frame(view).locator(".ProseMirror .preserved-block");
  const shown = [];
  for (let index = 0; index < await frame.count(); index += 1) {
    shown.push([await frame.nth(index).locator("figcaption").innerText(), await frame.nth(index).locator("pre").textContent()]);
  }
  return shown;
}

/** Copies through "Copy as Markdown" and returns what reached the clipboard, or the visible fallback's copy. */
async function copyMarkdown(h, view, engine, expected) {
  if (engine === "chromium") await h.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(h.page.url()).origin });
  await h.frame(view).locator(".editor-copy-markdown").click();
  const status = h.frame(view).locator(".editor-copy-status");
  const panel = h.frame(view).locator(".markdown-copy");
  await h.waitFor(async () => (await status.innerText()) === "Copied as Markdown" || await panel.isVisible(), "the copy outcome");
  if (await panel.isVisible()) {
    assert.equal(await panel.locator("textarea").inputValue(), expected);
    await panel.getByRole("button", { name: "Copy", exact: true }).click();
    await h.waitFor(async () => h.copied.length > 0, "the copy command");
    return { path: "visible fallback", copied: h.copied.at(-1).text };
  }
  return { path: "clipboard", copied: await h.pasteClipboard() };
}


/** A cell of the `index`th table of `view` (pad cells are not cells). */
function cell(h, view, row, column, index = 0) {
  return h.editor(view).locator("table").nth(index).locator("tr").nth(row).locator(":scope > :is(th, td):not(.table-pad)").nth(column);
}

/** Clicks into a cell and puts the caret at the end of its text. */
async function caretInCell(h, view, row, column, index = 0) {
  await cell(h, view, row, column, index).click();
  await press(h, LINE_END);
}

function tableToolbar(h, view) {
  return h.frame(view).locator(".table-toolbar");
}

/** Presses a docked table toolbar button by its name. */
async function tableTool(h, view, name) {
  const button = tableToolbar(h, view).getByRole("button", { name, exact: true });
  await button.waitFor({ state: "visible" });
  assert.equal(await button.isDisabled(), false, `${name} is enabled`);
  await button.click();
  await sleep(SELECTION_SETTLE_MS);
}

/** The cell texts of every row of the first table of `view`, as the view shows them. */
async function shownCells(h, view) {
  return h.rawFrame(view).evaluate(() => [...document.getElementById("cloudless-package-host").shadowRoot
    .querySelectorAll(".ProseMirror table tr")].map((row) => [...row.children].map((cell) => (cell.classList.contains("table-pad") ? "(pad)" : cell.textContent))));
}

async function padCells(h, view) {
  return h.editor(view).locator(".table-pad").count();
}

/** Saves a screenshot of `view`'s frame when `FRAME_SCENARIOS_SCREENSHOTS` names a folder. */
async function screenshot(h, view, name) {
  const folder = process.env.FRAME_SCENARIOS_SCREENSHOTS;
  if (!folder) return null;
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${name}.png`);
  const reports = h.csp.length;
  const logged = h.console.length;
  await h.page.locator(`iframe[title="${view}"]`).screenshot({ path: file, caret: "initial" });
  // In WebKit a screenshot injects a style element into every frame, which the frame policy
  // refuses and reports. Those reports are the screenshot's own, not the editor's.
  await sleep(300);
  const own = (entry) => entry.directive === "style-src-elem" || /Refused to apply a stylesheet/.test(entry.text ?? "");
  h.csp.splice(reports, Infinity, ...h.csp.slice(reports).filter((entry) => !own(entry)));
  h.console.splice(logged, Infinity, ...h.console.slice(logged).filter((entry) => !own(entry)));
  return file;
}

/** Waits until every record so far has reached the Backends, and checks no more are written. */
async function quiet(h, ms = 1500) {
  await h.settle();
  const records = h.workspace.records.length;
  await sleep(ms);
  await h.delivery;
  assert.equal(h.workspace.records.length, records, "no Installation keeps writing (no repair storm)");
}

const SPRINT_TABLE = [
  "| Work item | Owner | Status | Due |",
  "| --- | --- | :-: | --: |",
  "| Editable tables in **Documents** | Don | In progress | Jan 12 |",
  "| Loro table `round-trip` in the Rust core | Agent | Review | Jan 9 |",
  "| Column alignment control | Priya | Planned | Jan 16 |",
  "| Task list checkboxes | Agent | Done | Jan 5 |",
  "| Migration of *preserved* tables, see [ADR 0060](https://example.com/adr) | Don | Blocked | Jan 23 |",
].join("\n");
const WIDE_TABLE = [
  `| ${Array.from({ length: 14 }, (_, index) => `Column ${index + 1}`).join(" | ")} |`,
  `|${" --- |".repeat(14)}`,
  ...Array.from({ length: 4 }, (_, row) => `| ${Array.from({ length: 14 }, (_, column) => `Value ${row + 1}.${column + 1}`).join(" | ")} |`),
].join("\n");
const TABLES_MARKDOWN = `# Sprint plan\n\n${SPRINT_TABLE}\n\nThe Status column is centred and the Due column is right-aligned.\n\n## Package overview (wide)\n\n${WIDE_TABLE}\n\nA wide table scrolls sideways inside its own frame.\n`;

export const SCENARIOS = [
  {
    name: "internal links and heading locations preserve collaborative content",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      const href = `cloudless://team.cloudless.documents.team/documents/${DOCUMENT}#caf%C3%A9-plan`;
      h.workspace.installation("A").revise(`[Go](${href})\n\n${paragraphsMarkdown(30, 120)}\n\n## Café\t\u001b\u0085plan\n\n${paragraphsMarkdown(15, 120, "Tail")}\n`);
      const before = await h.converge(["A1", "B1"]);
      const records = h.workspace.records.length;
      assert.equal(await h.editor("A1").locator("h2").textContent(), "Café\t\u001b\u0085plan", "schema-valid tab, ESC and NEL retained");
      await h.page.evaluate(([view, resource]) => window.__deliver(view, { kind: "copyLink", resource }),
        ["A1", { target: { segments: ["documents", DOCUMENT] }, label: "Scenario document" }]);
      await h.waitFor(() => h.copyResults.length === 1, "copy failure result");
      assert.deepEqual(h.copyResults[0], { ok: false, error: "Not a clipboard qualification harness" });
      assert.equal(h.follows.length, 0, "rendering never follows");
      const anchor = h.editor("A1").locator("a");
      await anchor.click();
      assert.equal(h.follows.length, 0, "ordinary click edits");
      await anchor.click({ modifiers: [MOD] });
      await h.waitFor(() => h.follows.length === 1, "modifier follow");
      assert.equal(h.follows[0].href, href);
      await caret(h, "A1", 0, "start");
      await press(h, "ArrowRight");
      await press(h, `${MOD}+Enter`);
      await h.waitFor(() => h.follows.length === 2, "keyboard follow");
      const navigate = async (fragment) => {
        await h.page.evaluate(([view, target]) => window.__deliver(view, { kind: "navigate", target }),
          ["A1", { segments: ["documents", DOCUMENT], ...(fragment ? { fragment } : {}) }]);
      };
      await navigate("café-plan");
      const position = () => h.rawFrame("A1").evaluate(() => {
        const root = document.getElementById("cloudless-package-host").shadowRoot;
        const surface = root.querySelector(".editor-surface");
        const target = root.querySelector(".ProseMirror h2");
        return { top: surface.scrollTop, delta: target.getBoundingClientRect().top - surface.getBoundingClientRect().top,
          height: surface.clientHeight };
      });
      await h.waitFor(async () => { const p = await position(); return p.top > 100 && Math.abs(p.delta) <= 2; }, "heading at viewport top");
      await h.editor("A1").locator("h2").click();
      await press(h, LINE_START);
      await h.waitFor(() => h.currentResources.get("A1")?.target.fragment === "café-plan", "heading current resource");
      assert.equal(h.currentResources.get("A1").label, "Scenario document — Café plan");
      await h.page.locator("#clipboard").focus();
      h.workspace.publishListing();
      await h.delivery;
      assert.equal(h.currentResources.get("A1").target.fragment, "café-plan", "Shell focus preserves heading");
      assert.equal(h.currentResources.get("A1").label, "Scenario document — Café plan", "post-blur render keeps a safe label");
      await h.editor("A1").locator("h2").click();
      await press(h, LINE_START);
      await press(h, "Shift+ArrowRight");
      await h.waitFor(() => h.currentResources.get("A1")?.target.fragment === undefined, "range copies Document");
      // The heading's hover control copies its `#slug` address, without editing or moving the caret.
      const heading = h.editor("A1").locator("h2");
      await heading.hover();
      const headingCopy = heading.getByRole("button", { name: "Copy link to heading Café plan", exact: true });
      const requested = h.copyRequests.length;
      await headingCopy.click();
      await h.waitFor(() => h.copyRequests.length === requested + 1, "heading copy request");
      assert.deepEqual(h.copyRequests.at(-1), { view: "A1", resource: {
        target: { segments: ["documents", DOCUMENT], fragment: "café-plan" }, label: "Scenario document — Café plan" } });
      assert.equal(await heading.textContent(), "Café\t\u001b\u0085plan", "the control adds no heading text");
      await headingCopy.focus();
      await press(h, "Enter");
      await h.waitFor(() => h.copyRequests.length === requested + 2, "keyboard heading copy request");
      await navigate("missing");
      await h.waitFor(async () => (await position()).top === 0, "missing heading falls back to top");
      await navigate("café-plan");
      await h.waitFor(async () => (await position()).top > 100, "repeated same-session heading jump");
      await navigate();
      await h.waitFor(async () => (await position()).top === 0, "plain Document opens at top");
      assert.equal(await h.converge(["A1", "B1"]), before);
      assert.equal(h.workspace.records.length, records, "selection and navigation author no changes");
      assert.equal(h.page.frames().length, 3, "no iframe navigation or popup");
      return "Real editor under the existing sandbox; test runtime, not the production link bridge.";
    },
  },
  {
    name: "folder navigation and placement controls",
    async run(h) {
      const listing = h.workspace.listing;
      const collectionId = listing.collections[0].id;
      const research = "4".repeat(64);
      listing.collections.push({ id: research, name: "Research", archived: false });
      listing.documents.push({ id: "5".repeat(64), collectionId, folder: "Plans/Quarter", title: "Nested", archived: false });
      await h.addView("alice", "alice");
      const frame = h.frame("alice");
      const folder = frame.getByRole("button", { name: "Folder Plans", exact: true });
      await folder.focus();
      await press(h, "Enter");
      assert.equal(await folder.getAttribute("aria-expanded"), "false");
      h.workspace.publishListing();
      await h.delivery;
      assert.equal(await folder.getAttribute("aria-expanded"), "false");
      await press(h, "Space");
      assert.equal(await folder.getAttribute("aria-expanded"), "true");
      await frame.getByRole("button", { name: "Add Document to Frame scenarios", exact: true }).click();
      const create = frame.locator(".document-create");
      await create.getByRole("textbox", { name: "New Document title", exact: true }).fill("Created in folder");
      await create.getByRole("button", { name: "Choose folder", exact: true }).click();
      await create.getByRole("button", { name: "Plans/Quarter", exact: true }).click();
      const draft = create.getByRole("textbox", { name: "New Document folder", exact: true });
      await draft.fill("Typed/Deep");
      h.workspace.publishListing();
      await h.delivery;
      assert.equal(await draft.inputValue(), "Typed/Deep");
      await draft.press("Enter");
      await h.waitFor(() => h.workspace.metadataRequests.length === 1, "foldered create");
      assert.deepEqual(h.workspace.metadataRequests[0], { operation: "documents.document.create", payload: { collectionId, title: "Created in folder", folder: "Typed/Deep" } });
      await create.waitFor({ state: "detached" });
      await frame.getByRole("button", { name: "Actions for Scenario document", exact: true }).click();
      await frame.getByRole("button", { name: "Move to folder", exact: true }).click();
      const placement = frame.getByRole("form", { name: "Move Document to folder" });
      const destination = placement.getByRole("textbox", { name: "Destination folder", exact: true });
      await destination.fill("Plans/Quarter");
      await placement.getByRole("button", { name: "Move", exact: true }).click();
      await h.waitFor(() => listing.documents[0].folder === "Plans/Quarter", "placement");
      await placement.waitFor({ state: "hidden" });
      await folder.click();
      // A teammate's placement reveals the selected Document without losing the editor or its text.
      await h.editor("alice").click();
      await type(h, "pending survives");
      listing.documents[0].folder = "Remote/New";
      h.workspace.publishListing();
      await h.delivery;
      await frame.getByRole("button", { name: "Folder Remote/New", exact: true }).waitFor();
      assert.equal(await frame.locator('[aria-current="true"]').innerText(), "Scenario document");
      assert.match(await h.editor("alice").innerText(), /pending survives/);
      await frame.getByRole("button", { name: "Actions for Scenario document", exact: true }).click();
      await frame.getByRole("button", { name: "Move to folder", exact: true }).click();
      assert.equal(await destination.inputValue(), "Remote/New");
      await placement.getByRole("button", { name: "Choose folder", exact: true }).click();
      await placement.getByRole("button", { name: "Collection root", exact: true }).click();
      await destination.press("Enter");
      await h.waitFor(() => listing.documents[0].folder === "", "root reset");
      await placement.waitFor({ state: "hidden" });
      await frame.getByRole("button", { name: "Actions for Scenario document", exact: true }).click();
      await frame.getByRole("group", { name: "Move to Collection", exact: true }).getByRole("button", { name: "Research", exact: true }).click();
      await h.waitFor(() => listing.documents[0].collectionId === research, "Collection move");
      assert.equal(listing.documents[0].folder, "");
      assert.equal(await frame.locator("select").count(), 0);
      assert.equal(await frame.locator(".folder-group[style], .folder-chooser[style], .document-placement[style], style").count(), 0);
      // The Package, not the Shell, must fit ordinary controls into the existing narrow frame.
      await h.page.locator('iframe[title="alice"]').evaluate((iframe) => { iframe.width = "540"; });
      assert.equal(await h.rawFrame("alice").evaluate(() => innerWidth), 540);
      await frame.getByRole("button", { name: "Actions for Scenario document", exact: true }).click();
      await frame.getByRole("button", { name: "Move to folder", exact: true }).click();
      await destination.fill("Narrow/Folder");
      await placement.getByRole("button", { name: "Move", exact: true }).click();
      await h.waitFor(() => listing.documents[0].folder === "Narrow/Folder", "narrow placement");
      return "keyboard disclosures, typed/chosen create, draft retention, remote reveal, root reset and separate Collection move; no native selects or CSP residue";
    },
  },
  {
    name: "every node and mark through real keyboard input",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "# Heading one");
      await press(h, "Enter");
      await type(h, "###### Six");
      await press(h, "Enter");
      await type(h, "Two");
      await press(h, "Control+Shift+Digit2");
      await press(h, "Enter");
      await type(h, "Plain **bold** *italic* ~~strike~~ `code` ");
      await markWord(h, "keys", `${MOD}+b`);
      await markWord(h, "slant", `${MOD}+i`);
      await markWord(h, "gone", `${MOD}+Shift+KeyS`);
      await markWord(h, "mono", `${MOD}+e`);
      await type(h, "site");
      await selectBack(h, 4);
      await press(h, `${MOD}+k`);
      const prompt = h.frame("A1").locator(".editor-link-prompt input");
      await prompt.waitFor({ state: "visible" });
      await type(h, "https://example.com/a");
      await press(h, "Enter");
      await prompt.waitFor({ state: "hidden" });
      await press(h, LINE_END);
      await type(h, " end");
      await press(h, "Shift+Enter");
      await type(h, "after break");
      await press(h, "Enter");
      await type(h, "> quoted");
      await press(h, "Enter", 2);
      await type(h, "- bullet a");
      await press(h, "Enter");
      await type(h, "bullet b");
      await press(h, "Enter");
      await press(h, `${MOD}+BracketRight`);
      await type(h, "nested");
      await press(h, "Enter", 3);
      await type(h, "1. first");
      await press(h, "Enter");
      await type(h, "second");
      await press(h, "Enter", 2);
      await type(h, "shortcut item");
      await press(h, "Control+Shift+Digit8");
      await press(h, "Enter", 2);
      await type(h, "quoted by key");
      await press(h, "Control+Shift+Period");
      await press(h, "Enter", 2);
      await type(h, "---");
      await type(h, "between");
      await press(h, `${MOD}+Shift+Minus`);
      await type(h, "```rust");
      await press(h, "Enter");
      await type(h, "fn main() {}");
      await press(h, `${MOD}+Enter`);
      await type(h, "``` plain code");
      await press(h, `${MOD}+Enter`);
      await type(h, "shortcut code");
      await press(h, "Control+Shift+Backslash");
      await press(h, `${MOD}+Enter`);
      await type(h, "back to text");
      await press(h, "Control+Shift+Digit1");
      await press(h, "Control+Shift+Digit0");
      await press(h, "Enter");
      await type(h, "Last line.");
      const markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, EXPECTED_ALL_NODES);
      const rendered = await h.rendered("B1");
      for (const tag of ["h1", "h2", "h6", "strong", "em", "s", "code", "a", "br", "blockquote", "ul", "ol", "li", "hr", "pre"]) {
        assert.match(rendered, new RegExp(`<${tag}[ >]`), `B1 renders <${tag}>`);
      }
      await assertNoMarkdown(h, "A1");
      await assertNoMarkdown(h, "B1");
      return `${markdown.length} bytes of Canonical Markdown, identical on both Installations`;
    },
  },
  {
    name: "no Markdown visible",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      h.workspace.installation("A").revise(ALL_NODES);
      const markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, ALL_NODES);
      const rendered = await h.rendered("A1");
      for (const tag of ["h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "s", "code", "a", "br", "blockquote", "ul", "ol", "hr", "pre"]) {
        assert.match(rendered, new RegExp(`<${tag}[ >]`), `A1 renders <${tag}>`);
      }
      await assertNoMarkdown(h, "A1");
      await assertNoMarkdown(h, "B1");
      // Editing the rendered body keeps it rendered.
      await caret(h, "A1", 6);
      await type(h, " typed");
      await h.converge(["A1", "B1"]);
      await assertNoMarkdown(h, "A1");
      await assertNoMarkdown(h, "B1");
      return "every node and mark rendered; no Markdown syntax in either frame";
    },
  },
  {
    name: "same-paragraph concurrent edits with overlapping formatting",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "The quick brown fox jumps over the lazy dog");
      await h.converge(["A1", "B1"]);
      await h.setOnline("A", false);
      await h.setOnline("B", false);
      await caret(h, "A1", 0, "start");
      await press(h, "ArrowRight", 4);
      await selectForward(h, 11);
      await press(h, `${MOD}+b`);
      await press(h, LINE_START);
      await press(h, "ArrowRight", 19);
      await type(h, " AAA");
      await caret(h, "B1", 0, "start");
      await press(h, "ArrowRight", 10);
      await selectForward(h, 15);
      await press(h, `${MOD}+i`);
      await press(h, LINE_START);
      await press(h, "ArrowRight", 19);
      await type(h, " BBB");
      await press(h, LINE_END);
      await press(h, "ArrowLeft", 3);
      await press(h, "Backspace", 5);
      await h.settle();
      assert.doesNotMatch(await h.rendered("A1"), /BBB/);
      assert.doesNotMatch(await h.rendered("B1"), /AAA/);
      await h.setOnline("A", true);
      await h.setOnline("B", true);
      const markdown = await h.converge(["A1", "B1"]);
      const text = (await h.rendered("A1")).replace(/<[^>]+>/g, "");
      for (const part of ["The quick brown fox", "AAA", "BBB", "jumps over the dog"]) assert.ok(text.includes(part), `${part} in ${text}`);
      assert.ok(!text.includes("lazy"), text);
      const rendered = await h.rendered("A1");
      assert.match(rendered, /<strong>[^<]*<em>brown|<em>[^<]*<strong>brown|<strong><em>[^<]*brown|<em><strong>[^<]*brown/, rendered);
      return JSON.stringify(markdown);
    },
  },
  {
    name: "offline-then-online convergence",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "para one");
      await press(h, "Enter");
      await type(h, "para two");
      await press(h, "Enter");
      await type(h, "para three");
      await h.converge(["A1", "B1"]);
      await h.setOnline("B", false);
      await caret(h, "A1", 0);
      await type(h, " A1");
      await caret(h, "A1", 1);
      await type(h, " A2");
      await caret(h, "B1", 1);
      await type(h, " B2");
      await caret(h, "B1", 2);
      await type(h, " B3");
      await press(h, "Control+Shift+Digit2");
      await h.settle();
      assert.doesNotMatch(await h.rendered("A1"), /B2|B3/);
      assert.doesNotMatch(await h.rendered("B1"), /A1|A2/);
      assert.doesNotMatch(h.markdown("A"), /B2/);
      assert.ok(authored(h, "B").length > 0, "B appended its edits locally while offline");
      await h.setOnline("B", true);
      const markdown = await h.converge(["A1", "B1"]);
      // Concurrent inserts at one place are ordered by peer, which is random per session.
      assert.match(markdown, /^para one A1\n\npara two (A2 B2|B2 A2)\n\n## para three B3\n$/);
      return JSON.stringify(markdown);
    },
  },
  {
    name: "two views on one Installation",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("A2", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "shared start");
      await h.converge(["A1", "A2", "B1"]);
      const sessions = [...h.workspace.installation("A").sessions.keys()];
      assert.equal(new Set(sessions).size, 2, "each view holds its own session peer");
      await caret(h, "A1", 0);
      await type(h, " v1");
      await caret(h, "A2", 0, "start");
      await type(h, "v2 ");
      await caret(h, "A1", 0);
      await type(h, " more");
      const markdown = await h.converge(["A1", "A2", "B1"]);
      assert.equal(markdown, "v2 shared start v1 more\n");
      const peers = new Set();
      for (const [peer] of h.workspace.installation("A").body.oplogVersion().toJSON()) peers.add(peer);
      for (const peer of sessions) assert.ok(peers.has(peer), `session peer ${peer} edited`);
      return `${authored(h, "A").length} records from two session peers; ${JSON.stringify(markdown)}`;
    },
  },
  {
    name: "per-person undo with a remote edit and a port-style revise interleaved",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "base text");
      await h.converge(["A1", "B1"]);
      await caret(h, "A1", 0, "start");
      await type(h, "mine ");
      await h.settle();
      await caret(h, "B1", 0);
      await type(h, " theirs");
      await h.converge(["A1", "B1"]);
      const current = h.markdown("A");
      h.workspace.installation("A").revise(`${current}\nAn agent paragraph.\n`);
      await h.converge(["A1", "B1"]);
      await h.editor("A1").focus();
      // "mine " was typed in one burst: one undo takes it back, and only it.
      await press(h, `${MOD}+z`);
      const undone = await h.converge(["A1", "B1"]);
      assert.equal(undone, "base text theirs\n\nAn agent paragraph.\n");
      await press(h, `${MOD}+Shift+KeyZ`);
      const redone = await h.converge(["A1", "B1"]);
      assert.equal(redone, "mine base text theirs\n\nAn agent paragraph.\n");
      await press(h, `${MOD}+z`);
      await press(h, `${MOD}+y`);
      assert.equal(await h.converge(["A1", "B1"]), redone);
      return JSON.stringify(undone);
    },
  },
  {
    name: "a 150 KB paste splits and converges",
    pastesStyledHtml: true,
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "Before the paste.");
      await h.converge(["A1", "B1"]);
      const before = h.workspace.records.length;
      const paragraphs = Array.from({ length: 610 }, (_, index) => `Paragraph ${index} ${"lorem ipsum dolor sit amet ".repeat(9)}`.slice(0, 250).trim());
      const html = paragraphs.map((text, index) => index % 50 === 0 ? `<p style="color: red">${text}</p>` : `<p>${text}</p>`).join("");
      await paste(h, "A1", { "text/html": html, "text/plain": paragraphs.join("\n\n") });
      const markdown = await h.converge(["A1", "B1"], 60_000);
      const added = h.workspace.records.slice(before);
      assert.ok(added.length >= 3, `the paste became ${added.length} records`);
      const largest = Math.max(...added.map((record) => record.bytes.byteLength));
      assert.ok(largest <= MAX_UPDATE, `largest record ${largest} bytes`);
      assert.deepEqual(h.workspace.refusals, []);
      assert.ok(markdown.includes(paragraphs[0]) && markdown.includes(paragraphs.at(-1)), "both ends of the paste arrived");
      const pasted = paragraphs.reduce((total, text) => total + text.length, 0);
      assert.ok(pasted >= 150_000, `${pasted} bytes pasted`);
      return `${pasted} bytes pasted as ${added.length} records, largest ${largest} bytes; UI payload peak ${h.workspace.largestPayload} bytes`;
    },
  },
  {
    name: "an over-bound single block is refused with nothing committed",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "keep me");
      await h.converge(["A1", "B1"]);
      const before = h.workspace.records.length;
      const renderedBefore = await h.rendered("A1");
      await paste(h, "A1", { "text/plain": "x".repeat(170_000) });
      const notice = h.frame("A1").locator(".editor-notice");
      await notice.waitFor({ state: "visible" });
      assert.match(await notice.innerText(), /too large/);
      await h.settle(1000);
      assert.equal(h.workspace.records.length, before, "no record was appended");
      assert.equal(await h.rendered("A1"), renderedBefore);
      assert.equal(await h.converge(["A1", "B1"]), "keep me\n");
      assert.deepEqual(h.workspace.refusals, []);
      // The editor is still usable afterwards.
      await caret(h, "A1", 0);
      await type(h, " and this");
      assert.equal(await h.converge(["A1", "B1"]), "keep me and this\n");
      return "refused before commit; the Backends saw nothing";
    },
  },
  {
    name: "a change too large to undo or redo in one record is refused, and nothing is committed",
    pastesStyledHtml: true,
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "Before the paste.");
      await h.converge(["A1", "B1"]);
      // A 150 KB paste is split into records, but it is one undo step.
      const paragraphs = Array.from({ length: 610 }, (_, index) => `Paragraph ${index} ${"lorem ipsum dolor sit amet ".repeat(9)}`.slice(0, 250).trim());
      await paste(h, "A1", { "text/html": paragraphs.map((text) => `<p>${text}</p>`).join(""), "text/plain": paragraphs.join("\n\n") });
      const pasted = await h.converge(["A1", "B1"], 60_000);
      assert.ok(pasted.includes(paragraphs.at(-1)));
      await h.editor("A1").focus();
      // Undoing the paste only deletes, so it fits one record.
      await press(h, `${MOD}+z`);
      const undone = await h.converge(["A1", "B1"], 30_000);
      assert.equal(undone, "Before the paste.\n");
      // Redoing it would re-insert 150 KB at once: refused, and nothing reaches the Backends.
      const records = h.workspace.records.length;
      await press(h, `${MOD}+Shift+KeyZ`);
      await noticeMatches(h, "A1", /too large to undo or redo/);
      await clearNotice(h, "A1");

      // A delete-all on a 180 KiB body that another peer wrote: its undo cannot fit one record, so
      // it never enters the undo history, and the next undo is refused.
      await largeBody(h, "B", ["A1", "B1"], 186, 990);
      const large = h.markdown("A");
      assert.ok(Buffer.byteLength(large) > 180 * 1024, `${Buffer.byteLength(large)} bytes`);
      await h.editor("A1").focus();
      await press(h, `${MOD}+a`);
      await sleep(SELECTION_SETTLE_MS);
      await press(h, "Backspace");
      assert.equal(await h.converge(["A1", "B1"], 30_000), "");
      const afterDelete = h.workspace.records.length;
      await press(h, `${MOD}+z`);
      await noticeMatches(h, "A1", /too large to undo or redo/);
      // The editor still works, and the refused steps added nothing: only this edit follows.
      await type(h, "after");
      assert.equal(await h.converge(["A1", "B1"]), "after\n");
      assert.equal(h.workspace.records.length, afterDelete + 1, "only the typed edit was appended after the refused undo");
      assert.equal(afterDelete, records + 3, "the refused redo added nothing: two revisions and the delete followed it");
      assert.deepEqual(h.workspace.refusals, []);
      const largest = Math.max(...authored(h, "A").map((record) => record.bytes.byteLength));
      assert.ok(largest <= MAX_UPDATE, `largest record ${largest} bytes`);
      return `redo and undo refused before commit; largest record from A ${largest} bytes`;
    },
  },
  {
    name: "a structural edit over a large body is refused before commit",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      const markdown = await largeBody(h, "B", ["A1", "B1"], 170, 980);
      assert.ok(Buffer.byteLength(markdown) > 160 * 1024, `${Buffer.byteLength(markdown)} bytes`);
      const before = await h.rendered("A1");
      const records = h.workspace.records.length;
      await h.editor("A1").click();
      await press(h, `${MOD}+a`);
      await sleep(SELECTION_SETTLE_MS);
      await h.frame("A1").getByRole("button", { name: "Blockquote" }).click();
      await noticeMatches(h, "A1", /too large to add as one block/);
      assert.equal(await h.rendered("A1"), before);
      // A structural edit of one block still applies, as the only record after the refusal.
      await caret(h, "A1", 0);
      await press(h, "Control+Shift+Digit2");
      const headed = await h.converge(["A1", "B1"], 30_000);
      assert.ok(headed.startsWith("## P0 "), headed.slice(0, 40));
      assert.equal(h.workspace.records.length, records + 1, "only the heading was appended");
      assert.deepEqual(h.workspace.refusals, []);
      return `${Buffer.byteLength(markdown)} bytes; blockquote refused before commit, heading applied`;
    },
  },
  {
    name: "copy as Markdown matches the Rust export",
    async run(h, { engine }) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      h.workspace.installation("B").revise(ALL_NODES);
      await h.converge(["A1", "B1"]);
      await caret(h, "A1", 0);
      await type(h, " (edited)");
      // A long tail makes the export span several 24 KiB chunks.
      h.workspace.installation("B").revise(`${h.markdown("B")}\n${"A long paragraph of text. ".repeat(4000)}\n`);
      const expected = await h.converge(["A1", "B1"]);
      assert.ok(Buffer.byteLength(expected) > 3 * 24 * 1024);
      const { path, copied } = await copyMarkdown(h, "A1", engine, expected);
      assert.equal(copied, expected);
      const markdownRequests = h.workspace.installation("A").markdownCache?.chunks.length;
      return `${path}: ${Buffer.byteLength(expected)} bytes in ${markdownRequests} chunks, equal to the Rust export`;
    },
  },
  {
    name: "Preserved Blocks show read-only, delete and move whole, and copy verbatim",
    async run(h, { engine }) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      h.workspace.installation("A").revise(PRESERVED_MARKDOWN);
      assert.equal(await h.converge(["A1", "B1"]), PRESERVED_MARKDOWN);

      // Every frame shows on both Installations, labelled, with its exact source, read-only. Front
      // matter is not one: it is edited in place (see the front matter scenario).
      const everyFrame = [
        ["Table · preserved Markdown", TABLE],
        ["HTML · preserved Markdown", HTML_BLOCK],
      ];
      assert.deepEqual(await frames(h, "A1"), everyFrame);
      assert.deepEqual(await frames(h, "B1"), everyFrame);
      assert.equal(await h.frame("A1").locator(".ProseMirror > .front-matter pre").textContent(), FRONT_MATTER.slice(4, -4));
      const table = h.frame("A1").locator(".ProseMirror .preserved-block").nth(0);
      assert.equal(await table.getAttribute("contenteditable"), "false");
      assert.equal(await table.getAttribute("role"), "figure");
      assert.equal(await table.getAttribute("title"), PRESERVED_TOOLTIP);
      assert.equal(await table.getAttribute("aria-label"), `Table · preserved Markdown. ${PRESERVED_TOOLTIP}`);
      assert.equal(await table.getAttribute("style"), null);
      assert.equal(await table.locator("pre").evaluate((pre) => getComputedStyle(pre).whiteSpace), "pre");

      // A click selects the whole block, and typing changes nothing.
      const records = h.workspace.records.length;
      await table.locator("pre").click();
      await sleep(SELECTION_SETTLE_MS);
      await h.waitFor(() => table.evaluate((frame) => frame.classList.contains("ProseMirror-selectednode")), "the selected frame");
      await type(h, "typed over");
      await noticeMatches(h, "A1", /kept exactly as written/);
      await clearNotice(h, "A1");
      await h.settle();
      assert.equal(h.workspace.records.length, records, "typing in a frame appended nothing");
      assert.equal(h.markdown("A"), PRESERVED_MARKDOWN);
      assert.deepEqual(await frames(h, "A1"), everyFrame);

      // The rest of the Document stays editable.
      // (Starting from the line's start: at its end, the line-end key moves on to the next block.)
      await caret(h, "A1", 1, "start");
      await press(h, LINE_END);
      await type(h, " Edited.");
      let markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, PRESERVED_MARKDOWN.replace("First paragraph.", "First paragraph. Edited."));

      // A real drag moves the block whole, past the paragraph after it. Both are in view first:
      // the frame is short, and a scroll in the middle of a drag drops nothing.
      await h.frame("A1").locator(".ProseMirror > p").last().scrollIntoViewIfNeeded();
      await table.dragTo(h.frame("A1").locator(".ProseMirror > p").last(), { targetPosition: { x: 20, y: 8 } });
      markdown = await h.converge(["A1", "B1"]);
      assert.ok(markdown.indexOf("Second paragraph.") < markdown.indexOf(TABLE), markdown);
      assert.equal(markdown.split(TABLE).length, 2, "the block moved, not copied");

      // A cell edit from another Installation's agent appears in the frame.
      h.workspace.installation("B").revise(markdown.replace("| 1 |", "| 9 |"));
      markdown = await h.converge(["A1", "B1"]);
      assert.ok(markdown.includes(TABLE.replace("| 1 |", "| 9 |")), markdown);
      assert.ok((await frames(h, "A1")).some(([, source]) => source === TABLE.replace("| 1 |", "| 9 |")));

      // From the keyboard: the arrow moves onto the block as a whole, and Backspace removes it.
      const withBlock = markdown;
      await h.frame("A1").locator(".ProseMirror > p", { hasText: "Second paragraph." }).click();
      await press(h, LINE_START);
      await press(h, LINE_END);
      await press(h, "ArrowRight");
      const html = h.frame("A1").locator('.ProseMirror .preserved-block[data-kind="html"]');
      await h.waitFor(() => html.evaluate((frame) => frame.classList.contains("ProseMirror-selectednode")), "the frame selected by keyboard");
      await press(h, "Backspace");
      markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, withBlock.replace(`${HTML_BLOCK}\n\n`, ""));
      assert.equal(await h.frame("B1").locator('.ProseMirror .preserved-block[data-kind="html"]').count(), 0);
      // Undo brings the source back, byte for byte.
      await press(h, `${MOD}+z`);
      markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, withBlock);

      // Copy as Markdown gives the verbatim source.
      const { path, copied } = await copyMarkdown(h, "A1", engine, markdown);
      assert.equal(copied, markdown);
      for (const source of [FRONT_MATTER, HTML_BLOCK, TABLE.replace("| 1 |", "| 9 |")]) assert.ok(copied.includes(source), source);
      assert.deepEqual(h.workspace.refusals, []);
      return `${path}: ${Buffer.byteLength(copied)} bytes; two frames on both Installations`;
    },
  },
  {
    name: "front matter edits in place as YAML on both Installations, and stays first",
    async run(h, { engine }) {
      await h.addView("A1", "A", { theme: "light" });
      await h.addView("B1", "B", { theme: "dark" });
      h.workspace.installation("A").revise(FRONT_MATTER_MARKDOWN);
      assert.equal(await h.converge(["A1", "B1"]), FRONT_MATTER_MARKDOWN);

      // The YAML, without its delimiters, in a labelled monospace frame that opens the body.
      const frontMatter = (view) => h.frame(view).locator(".ProseMirror > .front-matter");
      for (const view of ["A1", "B1"]) {
        assert.equal(await frontMatter(view).count(), 1);
        assert.equal(await frontMatter(view).evaluate((frame) => getComputedStyle(frame, "::before").content), '"Front matter"');
        assert.equal(await frontMatter(view).locator("pre").textContent(), FRONT_MATTER_YAML);
        assert.equal(await frontMatter(view).getAttribute("style"), null);
        assert.equal(await h.frame(view).locator(".ProseMirror .preserved-block").count(), 0);
        assert.ok(await frontMatter(view).evaluate((frame) => frame.parentElement.firstElementChild === frame), "front matter opens the body");
        assert.match(await frontMatter(view).locator("pre").evaluate((pre) => getComputedStyle(pre).fontFamily), /mono/i);
      }
      const look = [await screenshot(h, "A1", `${engine}-light-front-matter`), await screenshot(h, "B1", `${engine}-dark-front-matter`)];

      // Real keys: the end of the first line, Enter for a new line, and YAML that would be
      // Markdown anywhere else. It stays text in the front matter, and no block appears.
      await frontMatter("A1").locator("pre").click({ position: { x: 14, y: 16 } });
      await press(h, LINE_END);
      await press(h, "Enter");
      await type(h, "owner: don");
      await press(h, "Enter");
      await type(h, "- item: **x** # note");
      const yaml = FRONT_MATTER_YAML.replace("\n", "\nowner: don\n- item: **x** # note\n");
      let markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, FRONT_MATTER_MARKDOWN.replace(FRONT_MATTER_YAML, yaml));
      assert.equal(await frontMatter("B1").locator("pre").textContent(), yaml);
      assert.equal(await h.editor("A1").locator(":scope > *").count(), 2, "no block was added");
      // No block style or mark applies inside it.
      for (const name of ["Heading 1", "Bold", "Code block"]) {
        assert.equal(await h.frame("A1").getByRole("button", { name, exact: true }).isDisabled(), true, name);
      }

      // An agent's edit on the other Installation lands in the same frame.
      h.workspace.installation("B").revise(markdown.replace("tags: [x]", "tags: [x, y]"));
      markdown = await h.converge(["A1", "B1"]);
      assert.equal(await frontMatter("A1").locator("pre").textContent(), yaml.replace("tags: [x]", "tags: [x, y]"));
      assert.equal(await frontMatter("A1").count(), 1);

      // Shift+Enter leaves the YAML for a new paragraph below it.
      await frontMatter("B1").locator("pre").click({ position: { x: 14, y: 16 } });
      await sleep(SELECTION_SETTLE_MS);
      await press(h, "Shift+Enter");
      await type(h, "Intro.");
      markdown = await h.converge(["A1", "B1"]);
      assert.ok(markdown.startsWith(`---\n${yaml.replace("tags: [x]", "tags: [x, y]")}\n---\n\nIntro.\n\nFirst paragraph.`), markdown);

      const { path, copied } = await copyMarkdown(h, "A1", engine, markdown);
      assert.equal(copied, markdown);
      assert.deepEqual(h.workspace.refusals, []);
      return `${path}: ${Buffer.byteLength(copied)} bytes; edited from both Installations${look[0] ? `; screenshots ${look.join(", ")}` : ""}`;
    },
  },
  {
    name: "task items tick on one Installation and show on the other, and start from `[ ] `",
    async run(h, { engine }) {
      await h.addView("A1", "A", { theme: "light" });
      await h.addView("B1", "B", { theme: "dark" });
      h.workspace.installation("A").revise(TASKS_MARKDOWN);
      assert.equal(await h.converge(["A1", "B1"]), TASKS_MARKDOWN);

      // A labelled checkbox on each task item, none on the plain item; a done item is muted and struck.
      const boxes = (view) => h.frame(view).getByRole("checkbox", { name: "Done", exact: true });
      const states = async (view) => {
        const shown = [];
        for (let index = 0; index < await boxes(view).count(); index += 1) shown.push(await boxes(view).nth(index).isChecked());
        return shown;
      };
      for (const view of ["A1", "B1"]) {
        assert.deepEqual(await states(view), [false, true], view);
        assert.equal(await h.frame(view).locator(".ProseMirror li:not(.task-item)").count(), 1, view);
        const done = h.frame(view).locator(".ProseMirror li.task-item[data-checked=true] .task-content > p");
        assert.match(await done.evaluate((p) => getComputedStyle(p).textDecorationLine), /line-through/, view);
      }
      const look = [await screenshot(h, "A1", `${engine}-light-task-list`), await screenshot(h, "B1", `${engine}-dark-task-list`)];

      // One person ticks, the other clears: each sees the other's change.
      await boxes("A1").nth(0).click();
      let markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, TASKS_MARKDOWN.replace("- [ ] Pick", "- [x] Pick"));
      await h.waitFor(async () => await boxes("B1").nth(0).isChecked(), "B1 sees the tick");
      await boxes("B1").nth(1).click();
      markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, "# Checklist\n\n- [x] Pick a design\n- [ ] Write the plan\n- Plain item\n");
      await h.waitFor(async () => !(await boxes("A1").nth(1).isChecked()), "A1 sees the clear");

      // Enter in a ticked task starts an unticked one; `[x] ` at the start of an item makes it a task.
      await h.editor("A1").locator("li", { hasText: "Pick a design" }).locator("p").click();
      await press(h, LINE_END);
      await press(h, "Enter");
      await type(h, "Book the room");
      await h.editor("A1").locator("li", { hasText: "Plain item" }).locator("p").click();
      await press(h, LINE_END);
      await press(h, "Enter");
      await type(h, "[x] Shipped");
      markdown = await h.converge(["A1", "B1"]);
      assert.equal(markdown, "# Checklist\n\n- [x] Pick a design\n- [ ] Book the room\n- [ ] Write the plan\n- Plain item\n- [x] Shipped\n");
      assert.deepEqual(await states("B1"), [true, false, false, true]);
      assert.deepEqual(h.workspace.refusals, []);
      return `ticked on A1, cleared on B1, typed tasks converge${look[0] ? `; screenshots ${look.join(", ")}` : ""}`;
    },
  },
  {
    name: "a table through the insert picker, the keyboard and the docked toolbar, with alignment",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      await h.editor("A1").click();
      await type(h, "Plan");
      await press(h, "Enter");
      assert.equal(await tableToolbar(h, "A1").isVisible(), false, "no table toolbar outside a table");

      // The insert picker: a 3 × 2 table, the first header's text selected for typing over.
      const insert = h.frame("A1").locator('.editor-toolbar [aria-label="Insert table"]');
      await insert.click();
      const picker = h.frame("A1").locator(".table-picker");
      await picker.waitFor({ state: "visible" });
      await picker.getByRole("button", { name: "Close", exact: true }).click();
      await picker.waitFor({ state: "hidden" });
      await insert.click();
      await picker.getByRole("button", { name: "3 by 2 table", exact: true }).hover();
      assert.match(await picker.locator(".table-picker-caption").innerText(), /^3 × 2/);
      await picker.getByRole("button", { name: "3 by 2 table", exact: true }).click();
      await picker.waitFor({ state: "hidden" });
      await tableToolbar(h, "A1").waitFor({ state: "visible" });

      // The keyboard: Tab through the cells, Tab in the last cell adds a row, Enter the cell below.
      await type(h, "Name");
      await press(h, "Tab");
      await type(h, "Role");
      await press(h, "Tab");
      await type(h, "Due");
      await press(h, "Tab");
      await type(h, "Ann");
      await press(h, "Tab");
      await type(h, "Dev");
      await press(h, "Tab");
      await type(h, "Jan 5");
      await press(h, "Tab");
      await type(h, "Bob");
      await press(h, "Shift+Tab");
      await type(h, "Jan 6");
      await press(h, "Shift+Enter");
      await press(h, "Enter");
      await press(h, "Enter");
      await type(h, "Mar 3");
      assert.deepEqual(await shownCells(h, "A1"), [["Name", "Role", "Due"], ["Ann", "Dev", "Jan 6"], ["Bob", "", ""], ["", "", "Mar 3"]]);

      // The toolbar: a column, an alignment, a row removed.
      await caretInCell(h, "A1", 0, 2);
      await tableTool(h, "A1", "Insert column right");
      await caretInCell(h, "A1", 0, 3);
      await type(h, "Notes");
      await caretInCell(h, "A1", 1, 2);
      await tableTool(h, "A1", "Align column right");
      assert.equal(await tableToolbar(h, "A1").getByRole("button", { name: "Align column right", exact: true }).getAttribute("aria-pressed"), "true");
      await caretInCell(h, "A1", 2, 0);
      await tableTool(h, "A1", "Delete row");
      await caretInCell(h, "A1", 0, 0);
      assert.equal(await tableToolbar(h, "A1").getByRole("button", { name: "Delete row", exact: true }).isDisabled(), true, "the header row is never deleted alone");
      assert.equal(await tableToolbar(h, "A1").getByRole("button", { name: "Insert row above", exact: true }).isDisabled(), true, "no row above the header");

      const expected = "Plan\n\n| Name | Role | Due | Notes |\n| --- | --- | --: | --- |\n| Ann | Dev | Jan 6 |  |\n|  |  | Mar 3 |  |\n";
      assert.equal(await h.converge(["A1", "B1"]), expected);
      assert.equal(await cell(h, "B1", 1, 2).evaluate((element) => getComputedStyle(element).textAlign), "right");
      assert.equal(await cell(h, "B1", 0, 2).evaluate((element) => getComputedStyle(element).textAlign), "right");
      assert.equal(await cell(h, "B1", 1, 1).evaluate((element) => getComputedStyle(element).textAlign), "left");
      // The toolbar follows the caret out of the table, and never shows on the other Installation.
      await h.editor("A1").locator(":scope > p").first().click();
      await tableToolbar(h, "A1").waitFor({ state: "hidden" });
      assert.equal(await tableToolbar(h, "B1").isVisible(), false);
      await assertNoMarkdown(h, "A1");
      await assertNoMarkdown(h, "B1");
      assert.deepEqual(h.workspace.refusals, []);
      return JSON.stringify(expected);
    },
  },
  {
    name: "two peers offline then online: a column added beside a row added and typed",
    async run(h, { engine }) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      h.workspace.installation("A").revise("| A | B |\n| --- | --- |\n| 1 | 2 |\n");
      await h.converge(["A1", "B1"]);
      await h.setOnline("B", false);
      // A adds a column and names it.
      await caretInCell(h, "A1", 0, 1);
      await tableTool(h, "A1", "Insert column right");
      await caretInCell(h, "A1", 0, 2);
      await type(h, "C");
      // B, offline, adds a row from the keyboard and types in it.
      await caretInCell(h, "B1", 1, 1);
      await press(h, "Tab");
      await type(h, "x");
      await press(h, "Tab");
      await type(h, "y");
      await h.settle();
      assert.ok(authored(h, "B").length > 0, "B appended its edits locally while offline");
      await h.setOnline("B", true);
      const merged = await h.converge(["A1", "B1"]);
      // Stored ragged, written rectangular: B's row lacks the new column until the next local edit.
      assert.equal(merged, "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |  |\n| x | y |  |\n");
      assert.deepEqual(await shownCells(h, "A1"), [["A", "B", "C"], ["1", "2", ""], ["x", "y", "(pad)"]]);
      assert.equal(await padCells(h, "B1"), 1);
      await quiet(h);
      const shot = await screenshot(h, "B1", `${engine}-two-peers-pad-cell`);
      // The next local edit to the table fills the row, on both Installations.
      await caretInCell(h, "A1", 2, 0);
      await type(h, "z");
      const filled = await h.converge(["A1", "B1"]);
      assert.equal(filled, "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |  |\n| xz | y |  |\n");
      assert.equal(await padCells(h, "A1"), 0);
      assert.equal(await padCells(h, "B1"), 0);
      await quiet(h);
      assert.deepEqual(h.workspace.refusals, []);
      return `${JSON.stringify(filled)}${shot ? `; ${shot}` : ""}`;
    },
  },
  {
    name: "per-person undo of a table command",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("B1", "B");
      h.workspace.installation("A").revise("| A | B |\n| --- | --- |\n| 1 | 2 |\n");
      await h.converge(["A1", "B1"]);
      await caretInCell(h, "A1", 1, 0);
      await tableTool(h, "A1", "Insert row below");
      assert.equal(await h.converge(["A1", "B1"]), "| A | B |\n| --- | --- |\n| 1 | 2 |\n|  |  |\n");
      await caretInCell(h, "B1", 1, 1);
      await type(h, " typed");
      await h.converge(["A1", "B1"]);
      await h.editor("A1").focus();
      await press(h, `${MOD}+z`);
      const undone = await h.converge(["A1", "B1"]);
      assert.equal(undone, "| A | B |\n| --- | --- |\n| 1 | 2 typed |\n");
      await press(h, `${MOD}+Shift+KeyZ`);
      assert.equal(await h.converge(["A1", "B1"]), "| A | B |\n| --- | --- |\n| 1 | 2 typed |\n|  |  |\n");
      return JSON.stringify(undone);
    },
  },
  {
    name: "tables read as tables in light and dark, and a wide one scrolls in its frame",
    async run(h, { engine }) {
      const shots = [];
      for (const theme of ["light", "dark"]) {
        const view = `${theme}`;
        // One Installation each: the panels the light view collapses stay collapsed on its own.
        await h.addView(view, theme === "light" ? "A" : "B", { theme });
        if (theme === "light") {
          h.workspace.installation("A").revise(TABLES_MARKDOWN);
        }
        assert.equal(await h.converge([view]), TABLES_MARKDOWN);
        // The editor at the width a person reads at: the side panels out of the way.
        for (const name of ["Collapse Comments", "Collapse Collections"]) {
          const collapse = h.frame(view).getByRole("button", { name, exact: true });
          if (await collapse.isVisible()) await collapse.click();
        }
        await caretInCell(h, view, 2, 2);
        await tableToolbar(h, view).waitFor({ state: "visible" });
        const look = await h.rawFrame(view).evaluate(() => {
          const root = document.getElementById("cloudless-package-host").shadowRoot;
          const [first, wide] = root.querySelectorAll(".ProseMirror .table-frame");
          const header = first.querySelector("th");
          const body = first.querySelector("td");
          const centred = first.querySelectorAll("tr")[1].children[2];
          const toolbar = root.querySelector(".table-toolbar").getBoundingClientRect();
          const scroller = wide.querySelector(".table-scroll");
          return {
            headerBackground: getComputedStyle(header).backgroundColor,
            bodyBackground: getComputedStyle(body).backgroundColor,
            headerWeight: Number(getComputedStyle(header).fontWeight),
            rule: getComputedStyle(body).borderRightStyle,
            centred: getComputedStyle(centred).textAlign,
            boxShadow: getComputedStyle(root.querySelector(".table-toolbar")).boxShadow,
            toolbarBottom: toolbar.bottom,
            frameTop: first.getBoundingClientRect().top,
            toolbarLeft: toolbar.left,
            frameLeft: first.getBoundingClientRect().left,
            wideScrolls: scroller.scrollWidth > scroller.clientWidth,
            wideInside: wide.getBoundingClientRect().right <= root.querySelector(".editor-surface").getBoundingClientRect().right + 1,
            moreEnd: wide.dataset.moreEnd ?? null,
            styled: root.querySelector(".ProseMirror").outerHTML.match(/<(?:table|tr|td|th)[^>]*\sstyle=/) !== null,
          };
        });
        assert.notEqual(look.headerBackground, look.bodyBackground, "the header row is tinted");
        assert.ok(look.headerWeight >= 600, "the header is bold");
        assert.equal(look.rule, "solid", "cells are ruled");
        assert.equal(look.centred, "center", "a centred column is centred");
        assert.equal(look.boxShadow, "none", "no shadow");
        assert.ok(Math.abs(look.toolbarBottom - look.frameTop) <= 2, `the toolbar docks to the table's top edge (${look.toolbarBottom} vs ${look.frameTop})`);
        assert.ok(Math.abs(look.toolbarLeft - look.frameLeft) <= 2, "the toolbar starts at the table's left edge");
        assert.ok(look.wideScrolls && look.wideInside, "the wide table scrolls inside its frame");
        assert.equal(look.moreEnd, "true", "the wide table shows there is more to its right");
        assert.equal(look.styled, false, "no inline style in the body");
        shots.push(await screenshot(h, view, `${engine}-${theme}-table-toolbar`));
        // Scrolled part way: both edges show more.
        await h.rawFrame(view).evaluate(() => {
          const root = document.getElementById("cloudless-package-host").shadowRoot;
          const wide = root.querySelectorAll(".ProseMirror .table-frame")[1];
          wide.scrollIntoView({ block: "center" });
          const scroller = wide.querySelector(".table-scroll");
          scroller.scrollLeft = Math.round((scroller.scrollWidth - scroller.clientWidth) / 2);
        });
        await h.waitFor(() => h.rawFrame(view).evaluate(() => {
          const wide = document.getElementById("cloudless-package-host").shadowRoot.querySelectorAll(".ProseMirror .table-frame")[1];
          return wide.dataset.moreStart === "true" && wide.dataset.moreEnd === "true";
        }), `${view} shows more on both sides`);
        await cell(h, view, 1, 6, 1).click();
        shots.push(await screenshot(h, view, `${engine}-${theme}-wide-table`));
        if (theme === "light") {
          await h.editor(view).locator(":scope > p").last().click();
          await h.frame(view).locator('.editor-toolbar [aria-label="Insert table"]').click();
          await h.frame(view).locator(".table-picker").getByRole("button", { name: "4 by 3 table", exact: true }).hover();
          shots.push(await screenshot(h, view, `${engine}-${theme}-insert-picker`));
          await press(h, "Escape");
          await h.frame(view).locator(".table-picker").waitFor({ state: "hidden" });
        }
      }
      return shots.filter(Boolean).join(", ") || "rendering checked (set FRAME_SCENARIOS_SCREENSHOTS to keep screenshots)";
    },
  },
  {
    name: "comment on selection",
    async run(h) {
      await h.addView("A1", "A");
      await h.editor("A1").click();
      await type(h, "Alpha bravo charlie");
      await h.settle();
      await caret(h, "A1", 0, "start");
      await press(h, "ArrowRight", 6);
      await selectForward(h, 5);
      await h.frame("A1").locator(".editor-comment").click();
      const draft = h.frame("A1").locator(".comment-quote--draft .comment-quote-excerpt");
      await draft.waitFor({ state: "visible" });
      assert.equal(await draft.innerText(), "bravo");
      await type(h, "Nice word");
      await h.frame("A1").locator(".comment-compose button[type=submit]").click();
      await h.waitFor(async () => h.workspace.comments.length === 1, "the Comment");
      assert.equal(h.workspace.comments[0].quote, "bravo");
      assert.equal(h.workspace.comments[0].markdown, "Nice word");
      await h.frame("A1").locator(".comment .comment-quote").first().waitFor({ state: "visible" });
      assert.equal(await h.frame("A1").locator(".comment .comment-quote").first().innerText(), "bravo");
      // A long selection is quoted up to 2 KiB.
      h.workspace.installation("A").revise(`Alpha bravo charlie\n\n${"é".repeat(3000)}\n`);
      await h.converge(["A1"]);
      await h.editor("A1").click();
      await press(h, `${MOD}+a`);
      await sleep(SELECTION_SETTLE_MS);
      await h.frame("A1").locator(".comment-input").click();
      await type(h, "All of it");
      await h.frame("A1").locator(".comment-compose button[type=submit]").click();
      await h.waitFor(async () => h.workspace.comments.length === 2, "the second Comment");
      const quote = h.workspace.comments[1].quote;
      assert.ok(Buffer.byteLength(quote) <= 2048 && Buffer.byteLength(quote) > 2000, `quote of ${Buffer.byteLength(quote)} bytes`);
      assert.ok(quote.startsWith("Alpha bravo charlie\né"), quote.slice(0, 40));
      return `quotes "bravo" and ${Buffer.byteLength(quote)} bytes of a long selection`;
    },
  },
  {
    name: "a remount returns to the open Document and its scroll position",
    async run(h) {
      await h.addView("A1", "A");
      h.workspace.installation("A").revise(`${paragraphsMarkdown(80, 400)}\n`);
      await h.converge(["A1"]);
      const scroll = (view, top) => h.rawFrame(view).evaluate((value) => {
        const surface = document.getElementById("cloudless-package-host").shadowRoot.querySelector(".editor-surface");
        if (value !== null) surface.scrollTop = value;
        return { top: surface.scrollTop, max: surface.scrollHeight - surface.clientHeight };
      }, top ?? null);
      const { max } = await scroll("A1");
      assert.ok(max > 1000, `the body scrolls (${max} px)`);
      const { top: saved } = await scroll("A1", Math.round(max / 2));
      // Saved on scroll, debounced, with no unmount hook to rely on.
      await h.waitFor(async () => h.workspace.installation("A").place.scrollTop === saved, "the saved scroll position", 2_000);
      assert.equal(h.workspace.installation("A").place.documentId, DOCUMENT);
      await h.page.evaluate((view) => window.__removeView(view), "A1");
      h.views.delete("A1");
      await h.addView("A2", "A");
      await h.waitFor(async () => Math.abs((await scroll("A2")).top - saved) <= 1, "the restored scroll position", 5_000);
      const current = await h.rawFrame("A2").evaluate(() => document.getElementById("cloudless-package-host").shadowRoot
        .querySelector('.document-title[aria-current="true"]')?.textContent ?? null);
      assert.equal(current, "Scenario document");
      return `restored ${saved} of ${max} px`;
    },
  },
  {
    name: "no console errors in an editing session",
    async run(h) {
      await h.addView("A1", "A");
      await h.addView("A2", "A");
      await h.addView("B1", "B");
      h.workspace.installation("A").revise(ALL_NODES);
      await h.converge(["A1", "A2", "B1"]);
      await h.editor("B1").click();
      await press(h, DOCUMENT_END);
      await type(h, "More text **bold** done");
      await press(h, `${MOD}+z`);
      await h.converge(["A1", "A2", "B1"]);
      // run.mjs fails any scenario that leaves console errors, policy reports or frame errors.
      return `console ${h.console.length}, policy reports ${h.csp.length}, frame errors ${h.errors.length}`;
    },
  },
];
