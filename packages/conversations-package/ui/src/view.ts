import {
  INLINE_COPY_HOST_CLASS, boundedLinkLabel, createCopySuccessIndicator, createInlineCopyLink, createPanelLayout,
  type CopyLinkResult, type CurrentResource, type PanelLayout, type PanelLayoutState,
} from "@cloudless/package-ui-sdk";
import { authorLabel, renderMarkdownInto, shortenedIdentity } from "./markdown";
import type { ConversationsController, ControllerState } from "./controller";

const KIT_CLASS = {
  control: "cloudless-control",
  primary: "cloudless-control cloudless-control--primary",
  secondary: "cloudless-control cloudless-control--secondary",
  field: "cloudless-field",
  input: "cloudless-input",
  notice: "cloudless-notice",
  noticeDanger: "cloudless-notice cloudless-notice--danger",
} as const;

/** The Channels panel's id in the remembered layout, and its widths in CSS pixels. */
export const CHANNELS_PANEL = { id: "channels", defaultWidth: 240, minWidth: 160, maxWidth: 480 } as const;
/** The Channel details panel's id in the remembered layout, and its widths in CSS pixels. */
export const DETAILS_PANEL = { id: "details", defaultWidth: 260, minWidth: 200, maxWidth: 480 } as const;

/** The class names of one information control: its wrapper, button and tooltip. */
type InfoHintClasses = { wrapper: string; button: string; tooltip: string };

/**
 * An information control with a tooltip. Hover, focus and click show the tooltip and Escape
 * dismisses it. The Agent attribution and the composer's Message hint share it.
 */
function infoHint(classes: InfoHintClasses, label: string, text: string, tooltipId: string): HTMLElement {
  const wrapper = document.createElement("span");
  wrapper.className = classes.wrapper;
  const info = document.createElement("button");
  info.type = "button";
  info.className = classes.button;
  info.setAttribute("aria-label", label);
  info.setAttribute("aria-describedby", tooltipId);
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  const circle = document.createElementNS(icon.namespaceURI, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "9");
  const detail = document.createElementNS(icon.namespaceURI, "path");
  detail.setAttribute("d", "M12 11v6m0-10h.01");
  icon.append(circle, detail);
  info.append(icon);
  const tooltip = document.createElement("span");
  tooltip.id = tooltipId;
  tooltip.className = classes.tooltip;
  tooltip.setAttribute("role", "tooltip");
  tooltip.textContent = text;
  tooltip.hidden = true;
  let hovered = false;
  let focused = false;
  let dismissed = false;
  const update = (): void => { tooltip.hidden = dismissed || !(hovered || focused); };
  wrapper.addEventListener("mouseenter", () => { hovered = true; dismissed = false; update(); });
  wrapper.addEventListener("mouseleave", () => { hovered = false; update(); });
  info.addEventListener("focus", () => { focused = true; dismissed = false; update(); });
  info.addEventListener("blur", () => { focused = false; update(); });
  info.addEventListener("click", () => { dismissed = false; tooltip.hidden = false; });
  info.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { dismissed = true; update(); event.stopPropagation(); }
  });
  wrapper.append(info, tooltip);
  return wrapper;
}

function agentAttribution(description: string, tooltipId: string): HTMLElement {
  return infoHint(
    { wrapper: "message-agent-attribution", button: "message-agent-info", tooltip: "message-agent-tooltip" },
    "About this Agent", description, tooltipId,
  );
}

/** The composer hint's tooltip id; it is also the Message textarea's description. */
const COMPOSER_HINT_ID = "message-composer-hint";
const COMPOSER_HINT = "Enter sends; Shift+Enter adds a line. Supports Markdown.";

/**
 * Builds the Conversations DOM once and updates regions in-place.
 * The composer (textarea + send button) is created during construction and
 * never replaced; only its disabled state, placeholder, and value are patched.
 */
export class ConversationsView {
  private linkCleanups: (() => void)[] = [];
  private readonly root: ShadowRoot | HTMLElement;
  private readonly controller: ConversationsController;
  private readonly rail: HTMLElement;
  private readonly layout: PanelLayout;
  /** The controller layout the panels last showed; a different one (the remembered one) is applied. */
  private shownLayout: PanelLayoutState | null = null;
  /** The layout as last reported, to tell which panel a change opened. */
  private panelState: PanelLayoutState;
  private readonly details: HTMLElement;
  private renderedDetails: unknown[] = [];
  private readonly panel: HTMLElement;
  private readonly headerSlot: HTMLElement;
  private readonly status: HTMLElement;
  private readonly channelList: HTMLUListElement;
  private readonly createButton: HTMLButtonElement;
  private readonly createArea: HTMLElement;
  private readonly history: HTMLElement;
  private readonly historyStatus: HTMLElement;
  private readonly retryButton: HTMLButtonElement;
  private readonly feedRetryButton: HTMLButtonElement;
  private readonly pendingRetryButton: HTMLButtonElement;
  private readonly composer: HTMLFormElement;
  private readonly textarea: HTMLTextAreaElement;
  private readonly sendButton: HTMLButtonElement;
  private inputRevision = 0;
  /** The controller draft version the textarea last showed. */
  private shownDraftVersion = -1;
  private renderedChannelId: string | null = null;
  private renderedMessages: ControllerState["messages"] | null = null;
  private renderedPrincipals: ControllerState["principals"] | null = null;
  private renderedOldestId: string | null = null;
  private fillTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private observedWidth: number | null = null;
  private readonly observedRowHeights = new WeakMap<Element, number>();
  private readingAnchor: { id: string; offset: number; atBottom: boolean } | null = null;
  private disposed = false;
  private tooltipSequence = 0;
  private renderedJump: ControllerState["jump"] = null;
  private scrolledJump: number | null = null;
  private highlightedJump: number | null = null;
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly olderButton: HTMLButtonElement;
  private readonly newerButton: HTMLButtonElement;
  private readonly latestButton: HTMLButtonElement;
  /** Each Message's copy button shows success once the Shell confirms its copy. */
  private readonly copySuccess = createCopySuccessIndicator();

  constructor(
    root: ShadowRoot | HTMLElement,
    controller: ConversationsController,
    title: string,
    private readonly follow: (href: string) => void = () => undefined,
    private readonly copyMessage: (resource: CurrentResource) => Promise<CopyLinkResult | undefined> | void = () => undefined,
  ) {
    this.root = root;
    this.controller = controller;

    // --- page header ---
    const page = document.createElement("div");
    page.className = "cloudless-page conversations-page";
    const pageHeader = document.createElement("header");
    pageHeader.className = "cloudless-page-header";
    const pageTitle = document.createElement("h1");
    pageTitle.className = "cloudless-page-title";
    pageTitle.textContent = title;
    this.status = document.createElement("p");
    this.status.className = "availability";
    this.status.setAttribute("role", "status");
    pageHeader.append(pageTitle, this.status);

    // --- shell ---
    const shell = document.createElement("div");
    shell.className = "conversations-shell";

    // --- channel rail (the Channels panel's body; its title and "+" sit in the panel header) ---
    this.rail = document.createElement("div");
    this.rail.className = "channel-rail";
    this.createArea = document.createElement("div");
    this.createArea.className = "channel-create";
    this.createButton = document.createElement("button");
    this.createButton.type = "button";
    this.createButton.className = KIT_CLASS.secondary;
    this.createButton.textContent = "+";
    this.createButton.setAttribute("aria-label", "Create Channel");
    this.createButton.setAttribute("aria-expanded", "false");
    this.createButton.addEventListener("click", () => this.controller.toggleCreate());
    this.channelList = document.createElement("ul");
    this.channelList.className = "channel-list";
    this.channelList.setAttribute("aria-label", "Conversation channels");
    this.rail.append(this.createArea, this.channelList);

    // --- Channel details (the right panel's body) ---
    this.details = document.createElement("div");
    this.details.className = "channel-details";

    // --- conversation panel ---
    this.panel = document.createElement("section");
    this.panel.className = "conversation-panel";

    // --- header slot (replaced on every render) ---
    this.headerSlot = document.createElement("div");
    this.panel.append(this.headerSlot);

    // --- message history ---
    this.history = document.createElement("ul");
    this.history.className = "message-history";
    this.history.setAttribute("aria-label", "Messages");
    this.panel.append(this.history);
    this.history.addEventListener("scroll", this.onHistoryScroll);

    this.historyStatus = document.createElement("div");
    this.historyStatus.className = "history-status";
    this.historyStatus.setAttribute("aria-live", "polite");
    this.retryButton = document.createElement("button");
    this.retryButton.type = "button";
    this.retryButton.className = `${KIT_CLASS.secondary} retry-older`;
    this.retryButton.textContent = "Retry older history";
    this.retryButton.addEventListener("click", () => { void controller.retryOlder(); });
    this.feedRetryButton = document.createElement("button");
    this.feedRetryButton.type = "button";
    this.feedRetryButton.className = `${KIT_CLASS.secondary} retry-changes`;
    this.feedRetryButton.textContent = "Retry history updates";
    this.feedRetryButton.addEventListener("click", () => { void controller.retryFeed(); });
    this.pendingRetryButton = document.createElement("button");
    this.pendingRetryButton.type = "button";
    this.pendingRetryButton.className = `${KIT_CLASS.secondary} retry-pending`;
    this.pendingRetryButton.textContent = "Retry unavailable history";
    this.pendingRetryButton.addEventListener("click", () => { void controller.retryPending(); });
    this.panel.append(this.historyStatus, this.retryButton, this.feedRetryButton, this.pendingRetryButton);

    const windowControls = document.createElement("div");
    windowControls.className = "history-window-controls";
    const button = (label: string, action: () => void): HTMLButtonElement => {
      const element = document.createElement("button");
      element.type = "button"; element.className = KIT_CLASS.secondary; element.textContent = label;
      element.addEventListener("click", action); windowControls.append(element); return element;
    };
    this.olderButton = button("Load older messages", () => { void controller.loadOlder(); });
    this.newerButton = button("Load newer messages", () => {
      if (controller.state.newerError) void controller.retryNewer(); else void controller.loadNewer();
    });
    this.latestButton = button("Jump to latest", () => { void controller.jumpToLatest(); });
    this.panel.append(windowControls);

    // --- composer (built once, never replaced) ---
    this.composer = document.createElement("form");
    this.composer.className = `composer ${KIT_CLASS.field}`;

    // The label row holds the information control outside the <label>, which would otherwise label it.
    const labelRow = document.createElement("div");
    labelRow.className = "composer-label-row";
    const label = document.createElement("label");
    label.htmlFor = "message-markdown";
    label.textContent = "Message";
    labelRow.append(label, infoHint(
      { wrapper: "composer-hint", button: "composer-hint-info", tooltip: "composer-hint-tooltip" },
      "About sending messages", COMPOSER_HINT, COMPOSER_HINT_ID,
    ));
    this.composer.append(labelRow);

    this.textarea = document.createElement("textarea");
    this.textarea.id = "message-markdown";
    this.textarea.name = "markdown";
    this.textarea.className = KIT_CLASS.input;
    this.textarea.required = true;
    this.textarea.maxLength = 32768;
    this.textarea.placeholder = "Write a message…";
    this.textarea.addEventListener("input", () => {
      ++this.inputRevision;
      controller.editDraft(this.textarea.value);
    });
    this.textarea.setAttribute("aria-describedby", COMPOSER_HINT_ID);
    // Enter sends and Shift+Enter keeps the textarea's new line. Enter that confirms an IME
    // composition (keyCode 229 in browsers that report it so) never sends. Enter with nothing
    // to send does nothing; submitting would show the browser's "fill out this field" bubble.
    this.textarea.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (this.sendButton.disabled || this.textarea.value.trim() === "") return;
      this.composer.requestSubmit();
    });
    this.composer.append(this.textarea);

    this.sendButton = document.createElement("button");
    this.sendButton.type = "submit";
    this.sendButton.className = KIT_CLASS.primary;
    this.sendButton.textContent = "Send";
    this.composer.append(this.sendButton);

    this.composer.addEventListener("submit", (event) => {
      event.preventDefault();
      const markdown = this.textarea.value;
      const channelId = controller.state.selectedChannelId;
      const revision = this.inputRevision;
      void controller.postMessage(markdown).then((acknowledged) => {
        if (this.disposed || !acknowledged || controller.state.selectedChannelId !== channelId
          || this.inputRevision !== revision || this.textarea.value !== markdown) return;
        this.textarea.value = "";
        controller.clearDraft();
      });
    });

    this.panel.append(this.composer);
    page.append(pageHeader, shell);
    this.layout = createPanelLayout({
      root: shell,
      left: [{ ...CHANNELS_PANEL, title: "Channels", content: this.rail, actions: [this.createButton] }],
      main: this.panel,
      right: [{ ...DETAILS_PANEL, title: "Channel details", content: this.details, defaultCollapsed: true }],
      onChange: (state) => this.layoutChanged(state),
    });
    this.panelState = this.layout.state();
    root.replaceChildren(page);
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(entries => {
        if (this.disposed) return;
        let reflowed = false;
        for (const entry of entries) {
          // The container changes width; a row can also change height at the same width
          // when a font finishes loading or its content reflows.
          const target = entry.target ?? this.history;
          if (target === this.history) {
            const width = entry.contentRect.width;
            if (this.observedWidth !== null && width !== this.observedWidth) reflowed = true;
            this.observedWidth = width;
          } else if (target instanceof HTMLElement && target.classList.contains("message")
            && this.history.contains(target)) {
            const height = entry.contentRect.height;
            const previous = this.observedRowHeights.get(target);
            if (previous !== undefined && height !== previous) reflowed = true;
            this.observedRowHeights.set(target, height);
          }
        }
        if (reflowed) this.restoreReadingAnchor();
        this.captureReadingAnchor();
      });
      this.resizeObserver.observe(this.history);
    }
  }

  // ------------------------------------------------------------------
  // render
  // ------------------------------------------------------------------

  /** Update every region except the composer. */
  render(): void {
    if (this.disposed) return;
    const state = this.controller.state;

    // Resolve selected channel metadata.
    const selected = state.selectedChannelId
      ? (state.channels.find((c) => c.id === state.selectedChannelId) ?? null)
      : null;

    // --- panels ---
    this.renderLayout();
    this.renderRail(state);
    this.renderDetails(state, selected);
    const labels = {
      waiting_for_history_access: "Waiting for history access",
      offline: "Sync unavailable",
      catching_up: "Checking for updates",
      current: "Up to date here",
    } as const;
    this.status.textContent = labels[state.availability];
    if (state.availability === "current") {
      this.status.setAttribute("aria-description", "Local known state; not a peer delivery receipt.");
    } else {
      this.status.removeAttribute("aria-description");
    }

    // --- header region ---
    this.renderHeader(state, selected);

    // --- warning / confirmation region ---
    this.renderWarnings(state);

    // --- history ---
    this.renderHistory(state);
    this.scheduleShortHistoryFill();
    this.olderButton.hidden = !state.jump || !state.jump.older;
    this.olderButton.disabled = state.loadingOlder || state.loadingNewer || state.olderError;
    this.newerButton.hidden = !state.jump || (!state.jump.newer && !state.newerError);
    this.newerButton.disabled = state.loadingNewer || state.loadingOlder;
    this.newerButton.textContent = state.newerError ? "Retry newer history" : "Load newer messages";
    this.latestButton.hidden = !state.jump;
    this.latestButton.disabled = state.loading;

    // --- paging feedback ---
    this.retryButton.hidden = !state.olderError;
    this.retryButton.disabled = state.loadingOlder || state.retryingHead;
    this.feedRetryButton.hidden = !state.feedError;
    this.pendingRetryButton.hidden = state.pendingHistory === 0;
    this.pendingRetryButton.textContent = state.resolveError
      ? "Retry failed history access" : "Retry unavailable history";
    this.retryButton.textContent = !state.hasMore && state.messages.length === 0
      ? "Retry Channel history" : "Retry older history";
    this.historyStatus.textContent = state.loadingOlder
      ? "Loading older messages…"
      : state.retryingHead ? "Retrying Channel history…"
      : state.loading && state.selectedChannelId
        ? "Loading Channel history…"
      : state.feedError ? "History updates paused. Retry to resume."
      : state.resolveError ? "History access retry failed. Try again."
      : state.pendingHistory > 0 ? `${state.pendingHistory} Messages awaiting history access`
      : state.unavailableHistory > 0 ? `${state.unavailableHistory} Messages could not be opened`
      : "";

    // --- composer (patch only; never recreate) ---
    this.patchComposer(state);

    // --- panel aria ---
    this.panel.setAttribute(
      "aria-label",
      selected ? `#${selected.slug} conversation` : "Conversation",
    );
  }

  // ------------------------------------------------------------------
  // lifecycle
  // ------------------------------------------------------------------

  dispose(): void {
    for (const cleanup of this.linkCleanups) cleanup();
    this.linkCleanups = [];
    this.disposed = true;
    this.copySuccess.dispose();
    this.layout.dispose();
    this.history.removeEventListener("scroll", this.onHistoryScroll);
    this.resizeObserver?.disconnect();
    if (this.fillTimer !== null) clearTimeout(this.fillTimer);
    if (this.highlightTimer !== null) clearTimeout(this.highlightTimer);
    this.root.replaceChildren();
  }

  /** Shows the remembered layout once it arrives, unless the person changed the layout first. */
  private renderLayout(): void {
    const layout = this.controller.rememberedLayout;
    if (layout === this.shownLayout) return;
    this.shownLayout = layout;
    this.layout.restore(layout);
    this.panelState = this.layout.state();
  }

  /**
   * Remembers a layout the person changed. In a narrow frame the panels overlay the Messages from
   * both sides, so opening one closes the other.
   */
  private layoutChanged(state: PanelLayoutState): void {
    const previous = this.panelState;
    this.panelState = state;
    if (this.layout.isOverlay()) {
      const opened = [CHANNELS_PANEL.id, DETAILS_PANEL.id]
        .find((id) => state[id]?.collapsed === false && previous[id]?.collapsed === true);
      const other = opened === CHANNELS_PANEL.id ? DETAILS_PANEL.id : opened === DETAILS_PANEL.id ? CHANNELS_PANEL.id : null;
      // Collapsing the other panel reports the layout again, with only one panel open.
      if (other !== null && state[other]?.collapsed === false) {
        this.layout.setCollapsed(other, true);
        return;
      }
    }
    this.shownLayout = state;
    this.controller.setLayout(state);
  }

  /** The selected Channel's name and the Workspace's People and Agents who can read it. */
  private renderDetails(state: ControllerState, selected: { id: string; slug: string } | null): void {
    const inputs = [selected?.id, selected?.slug, state.principals];
    if (inputs.length === this.renderedDetails.length && inputs.every((value, index) => value === this.renderedDetails[index])) return;
    this.renderedDetails = inputs;
    if (selected === null) {
      const empty = document.createElement("p");
      empty.className = "channel-details-empty";
      empty.textContent = "Select a Channel to see its details.";
      this.details.replaceChildren(empty);
      return;
    }
    const name = document.createElement("p");
    name.className = "channel-details-name";
    name.textContent = `#${selected.slug}`;
    const membersHeading = document.createElement("h3");
    membersHeading.className = "channel-details-heading";
    membersHeading.textContent = "Members";
    const hint = document.createElement("p");
    hint.className = "channel-details-hint";
    hint.textContent = "Every Workspace member can read and post in this Channel.";
    const members = document.createElement("ul");
    members.className = "channel-details-members";
    members.setAttribute("aria-label", "Channel members");
    const principals = state.principals.available ? state.principals.principals : [];
    for (const principal of [...principals].sort((a, b) => (a.name ?? a.identity).localeCompare(b.name ?? b.identity))) {
      const item = document.createElement("li");
      item.textContent = principal.name || shortenedIdentity(principal.identity);
      item.title = principal.identity;
      if (principal.kind === "agent") {
        const kind = document.createElement("span");
        kind.className = "channel-details-kind";
        kind.textContent = "Agent";
        item.append(" ", kind);
      }
      members.append(item);
    }
    if (principals.length === 0) {
      const waiting = document.createElement("li");
      waiting.className = "channel-details-empty";
      waiting.textContent = state.principals.available ? "No members listed." : "Members are not available yet.";
      members.append(waiting);
    }
    this.details.replaceChildren(name, membersHeading, hint, members);
  }

  private scheduleShortHistoryFill(): void {
    if (this.fillTimer !== null || this.disposed) return;
    this.fillTimer = setTimeout(() => {
      this.fillTimer = null;
      const state = this.controller.state;
      if (!this.disposed && !state.jump && state.hasMore && !state.loading && !state.loadingOlder
        && !state.olderError && this.history.clientHeight > 0
        && this.history.scrollHeight <= this.history.clientHeight) {
        void this.controller.loadOlder();
      }
    }, 0);
  }

  private readonly onHistoryScroll = (): void => {
    this.captureReadingAnchor();
    const state = this.controller.state;
    if (!this.disposed && this.renderedChannelId === state.selectedChannelId
      && !state.loading && !state.loadingOlder && !state.olderError && state.hasMore
      && this.history.scrollTop <= 80) {
      void this.controller.loadOlder();
    }
  };

  private captureReadingAnchor(): void {
    const viewportTop = this.history.getBoundingClientRect().top;
    const first = [...this.history.querySelectorAll<HTMLElement>(".message")].find(row => {
      const rect = row.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > viewportTop;
    });
    if (!first?.dataset.messageId) { this.readingAnchor = null; return; }
    this.readingAnchor = { id: first.dataset.messageId,
      offset: first.getBoundingClientRect().top - viewportTop,
      atBottom: this.history.scrollHeight - this.history.scrollTop - this.history.clientHeight < 40 };
  }

  private restoreReadingAnchor(): void {
    const anchor = this.readingAnchor;
    if (!anchor) return;
    if (anchor.atBottom && !this.controller.state.jump) {
      this.history.scrollTop = this.history.scrollHeight;
      return;
    }
    const row = [...this.history.querySelectorAll<HTMLElement>(".message")]
      .find(candidate => candidate.dataset.messageId === anchor.id);
    if (row) this.history.scrollTop += row.getBoundingClientRect().top
      - this.history.getBoundingClientRect().top - anchor.offset;
  }

  // ------------------------------------------------------------------
  // region renderers
  // ------------------------------------------------------------------

  private renderRail(state: ControllerState): void {
    const activeElement = this.root instanceof ShadowRoot
      ? this.root.activeElement
      : document.activeElement;
    const focusedChannel = this.channelList.contains(activeElement)
      ? (activeElement as HTMLElement).dataset.channelId
      : undefined;
    this.channelList.replaceChildren();
    for (const channel of state.channels) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "channel-button";
      button.dataset.channelId = channel.id;
      button.setAttribute("aria-pressed", String(channel.id === state.selectedChannelId));
      if (channel.id === state.selectedChannelId) button.setAttribute("aria-current", "page");
      button.textContent = `#${channel.slug}`;
      button.addEventListener("click", () => {
        void this.controller.selectChannel(channel.id);
      });
      item.append(button);
      this.channelList.append(item);
      if (channel.id === focusedChannel) button.focus();
    }

    this.createButton.setAttribute("aria-expanded", String(state.creating));
    if (state.creating && !this.createArea.querySelector("form")) {
      const form = document.createElement("form");
      form.className = `channel-create-form ${KIT_CLASS.field}`;
      const input = document.createElement("input");
      input.id = "new-channel-slug";
      input.name = "slug";
      input.className = KIT_CLASS.input;
      input.required = true;
      input.maxLength = 48;
      input.pattern = "[a-z0-9-]+";
      input.placeholder = "channel-name";
      input.setAttribute("aria-label", "New Channel name");
      const submit = document.createElement("button");
      submit.type = "submit";
      submit.className = KIT_CLASS.primary;
      submit.textContent = "Create";
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void this.controller.createChannel(input.value);
      });
      form.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          this.controller.toggleCreate();
          this.createButton.focus();
        }
      });
      form.append(input, submit);
      this.createArea.append(form);
      queueMicrotask(() => { if (form.isConnected) input.focus(); });
    } else if (!state.creating) {
      this.createArea.querySelector("form")?.remove();
    }
  }

  private renderHeader(
    state: ControllerState,
    selected: {
      id: string;
      slug: string;
      canHide: boolean;
    } | null,
  ): void {
    const focusedHide = selected?.id === this.renderedChannelId
      && this.headerSlot.querySelector("button") === (this.root instanceof ShadowRoot
        ? this.root.activeElement : document.activeElement);
    this.headerSlot.replaceChildren();
    const header = document.createElement("header");
    header.className = "conversation-header";

    const heading = document.createElement("h2");
    heading.textContent = selected ? `#${selected.slug}` : "Conversations";
    header.append(heading);

    if (selected && selected.canHide && !state.confirmingHide) {
      const hideBtn = document.createElement("button");
      hideBtn.type = "button";
      hideBtn.className = `${KIT_CLASS.secondary} cloudless-danger`;
      hideBtn.textContent = "Hide Channel…";
      hideBtn.addEventListener("click", () => {
        this.controller.showConfirmHide();
      });
      header.append(hideBtn);
    }

    this.headerSlot.append(header);
    if (focusedHide) header.querySelector("button")?.focus({ preventScroll: true });
  }

  /** Renders warnings and the hide-confirmation dialog above the history. */
  private renderWarnings(state: ControllerState): void {
    const dialog = this.panel.querySelector(".hide-confirmation");
    const focusedDialogButton = dialog?.contains(document.activeElement)
      ? (document.activeElement as HTMLButtonElement).textContent
      : this.root instanceof ShadowRoot && dialog?.contains(this.root.activeElement)
        ? (this.root.activeElement as HTMLButtonElement).textContent
        : null;
    // Remove any existing warning / confirmation injected by a prior render.
    for (const el of this.panel.querySelectorAll(
      ".warning,.hide-confirmation",
    )) {
      el.remove();
    }

    // Hide confirmation dialog (place above history).
    if (state.confirmingHide) {
      const div = document.createElement("div");
      div.className = `${KIT_CLASS.noticeDanger} hide-confirmation`;
      div.setAttribute("role", "alertdialog");
      div.setAttribute("aria-label", "Confirm permanent Channel hide");

      const text = document.createElement("p");
      text.textContent =
        "Hiding this Channel is permanent. There is no restore path.";

      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = `${KIT_CLASS.secondary} cloudless-danger`;
      confirmBtn.textContent = "Permanently Hide";
      confirmBtn.addEventListener("click", () => {
        void this.controller.hideChannel();
      });

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = KIT_CLASS.secondary;
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        this.controller.cancelConfirm();
        this.headerSlot.querySelector<HTMLButtonElement>("button")?.focus();
      });

      div.append(text, confirmBtn, cancelBtn);
      this.panel.insertBefore(div, this.history);
      if (focusedDialogButton === "Cancel") cancelBtn.focus();
      else if (!dialog || focusedDialogButton) confirmBtn.focus();
    }

    // Warning message.
    if (state.warning) {
      const el = document.createElement("p");
      el.className = `${KIT_CLASS.noticeDanger} warning`;
      el.setAttribute("role", "alert");
      el.textContent = state.warning;
      this.panel.insertBefore(el, this.history);
    } else if (!state.confirmingHide && state.warnings[0]) {
      const el = document.createElement("p");
      el.className = `${KIT_CLASS.noticeDanger} warning`;
      el.setAttribute("role", "alert");
      el.textContent = state.warnings[0];
      this.panel.insertBefore(el, this.history);
    }
  }

  private renderHistory(state: ControllerState): void {
    if (this.renderedChannelId === state.selectedChannelId && this.renderedMessages === state.messages
      && this.renderedPrincipals === state.principals && this.renderedJump === state.jump) return;
    this.renderedJump = state.jump;
    if (this.highlightedJump !== null && state.jump?.sequence !== this.highlightedJump) {
      if (this.highlightTimer !== null) clearTimeout(this.highlightTimer);
      this.highlightedJump = null;
    }
    this.renderedMessages = state.messages;
    this.renderedPrincipals = state.principals;
    // Messages read oldest at the top, newest at the bottom, and a Channel opens at the newest
    // one (TEAM.SYS.CONV-R08). Once a Member scrolls up, their position is kept.
    const openedChannel = state.selectedChannelId !== this.renderedChannelId;
    this.renderedChannelId = state.selectedChannelId;
    const previousTop = this.history.scrollTop;
    const previousHeight = this.history.scrollHeight;
    const previousRows = [...this.history.querySelectorAll<HTMLElement>(".message")];
    const focusedElement = this.root instanceof ShadowRoot ? this.root.activeElement : document.activeElement;
    const focusedAuthorId = !openedChannel && focusedElement instanceof HTMLElement
      && focusedElement.classList.contains("message-author")
      ? focusedElement.closest<HTMLElement>(".message")?.dataset.messageId : undefined;
    const focusedCopyId = !openedChannel && focusedElement instanceof HTMLElement
      && focusedElement.classList.contains("message-copy-link")
      ? focusedElement.closest<HTMLElement>(".message")?.dataset.messageId : undefined;
    const focusedAgentInfoId = !openedChannel && focusedElement instanceof HTMLElement
      && focusedElement.classList.contains("message-agent-info")
      ? focusedElement.closest<HTMLElement>(".message")?.dataset.messageId : undefined;
    const focusedLinkRow = !openedChannel && focusedElement instanceof HTMLAnchorElement
      && this.history.contains(focusedElement)
      ? focusedElement.closest<HTMLElement>(".message") : null;
    const focusedLinkId = focusedLinkRow?.dataset.messageId;
    const focusedLinkIndex = focusedLinkRow
      ? [...focusedLinkRow.querySelectorAll<HTMLAnchorElement>(".message-markdown a")].indexOf(focusedElement as HTMLAnchorElement)
      : -1;
    const viewportTop = this.history.getBoundingClientRect().top;
    const visibleIndex = previousRows.findIndex(row => {
      const rect = row.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > viewportTop;
    });
    const displayMessages = [...state.messages];
    const jump = state.jump;
    if (jump && jump.position && (jump.status === "pending" || jump.status === "unavailable")) {
      displayMessages.push({ id: jump.targetId, position: jump.position, author: "", markdown: "", isLocal: false });
      displayMessages.sort((a, b) => a.position < b.position ? -1 : a.position > b.position ? 1 : 0);
    }
    const nextIds = new Set(displayMessages.map(message => message.id));
    const survives = (row: HTMLElement): boolean =>
      row.dataset.messageId !== undefined && nextIds.has(row.dataset.messageId);
    const visibleSuccessor = visibleIndex < 0 ? null : previousRows.slice(visibleIndex)
      .find(row => survives(row) && row.getBoundingClientRect().top < viewportTop + this.history.clientHeight);
    const anchor = visibleSuccessor
      ?? (visibleIndex < 0 ? null : [...previousRows.slice(0, visibleIndex)].reverse().find(survives))
      ?? (visibleIndex < 0 ? null : previousRows.slice(visibleIndex).find(survives));
    const anchorTop = anchor?.getBoundingClientRect().top;
    const prepended = !openedChannel && this.renderedOldestId !== null
      && state.messages[0]?.id !== this.renderedOldestId
      && state.messages.some((message) => message.id === this.renderedOldestId);
    this.renderedOldestId = state.messages[0]?.id ?? null;
    const wasAtBottom =
      previousHeight - previousTop - this.history.clientHeight < 40;
    const newTailId = state.messages.at(-1)?.id;
    const tailAdvanced = newTailId !== undefined
      && !previousRows.some(row => row.dataset.messageId === newTailId);

    for (const row of previousRows) this.resizeObserver?.unobserve(row);
    for (const cleanup of this.linkCleanups) cleanup();
    this.linkCleanups = [];
    this.history.replaceChildren();
    const principals = new Map(state.principals.principals.flatMap(principal =>
      (principal.authorKeys ?? [principal.identity]).map(key => [key, principal] as const)));
    const counts = new Map<string, number>();
    for (const principal of state.principals.principals) {
      if (principal.name) counts.set(principal.name, (counts.get(principal.name) ?? 0) + 1);
    }
    let previousLocal = false;
    for (const message of displayMessages) {
      const row = document.createElement("li");
      row.className = `message ${INLINE_COPY_HOST_CLASS}`;
      row.dataset.messageId = message.id;
      if (jump?.targetId === message.id && this.highlightedJump === jump.sequence) row.classList.add("message--link-target");
      if (jump?.targetId === message.id && (jump.status === "pending" || jump.status === "unavailable")) {
        row.textContent = jump.status === "pending" ? "Message awaiting history access" : "Message could not be opened";
        row.setAttribute("role", "status");
        this.history.append(row); this.resizeObserver?.observe(row);
        continue;
      }
      if (message.isLocal) row.classList.add("message--local");
      if (message.isLocal && previousLocal) row.classList.add("message--local-continuation");
      previousLocal = message.isLocal;

      const author = document.createElement("button");
      author.type = "button";
      author.className = "message-author";
      const principal = principals.get(message.author);
      const name = principal?.name;
      author.textContent = authorLabel(principal?.identity ?? message.author, undefined, message.isLocal,
        name, name !== null && name !== undefined && (counts.get(name) ?? 0) > 1);
      author.title = message.author;
      author.setAttribute(
        "aria-label",
        `Show full Public Identity ${message.author}`,
      );
      author.addEventListener("click", () => {
        author.textContent = message.author;
      });

      const authorLine = document.createElement("div");
      authorLine.className = "message-author-line";
      authorLine.append(author);
      // The author's label as shown when the copy is asked for, which a click on the author changes.
      const copy = createInlineCopyLink({
        label: "Copy message link",
        indicator: this.copySuccess,
        key: message.id,
        copy: () => {
          const channel = this.controller.state.channels.find(row => row.id === this.controller.state.selectedChannelId);
          if (!channel || this.disposed) return { ok: false };
          return this.copyMessage({ target: { segments: ["channels", channel.id, "messages", message.id] },
            label: boundedLinkLabel(`Message by ${author.textContent} in #${channel.slug}`) });
        },
        // A render since the click replaced the row; confirm on the button now shown for it.
        current: () => this.disposed ? null : [...this.history.querySelectorAll<HTMLElement>(".message")]
          .find(row => row.dataset.messageId === message.id)?.querySelector(".message-copy-link") ?? null,
      });
      copy.classList.add("message-copy-link");
      authorLine.append(copy);
      if (!message.isLocal && principal?.kind === "agent") {
        const steward = state.principals.principals.find(candidate =>
          candidate.kind === "person" && candidate.principalId === principal.stewardPrincipalId);
        const description = `Agent · stewarded by ${steward?.name || shortenedIdentity(steward?.identity ?? principal.stewardPrincipalId ?? message.author)}`;
        authorLine.append(agentAttribution(description, `agent-attribution-${this.tooltipSequence++}`));
      }
      row.append(authorLine);

      const body = document.createElement("div");
      body.className = "message-markdown";
      this.linkCleanups.push(renderMarkdownInto(body, message.markdown, this.follow));

      row.append(body);
      this.history.append(row);
      this.resizeObserver?.observe(row);
      if (message.id === focusedAuthorId) author.focus({ preventScroll: true });
      if (message.id === focusedCopyId) copy.focus({ preventScroll: true });
      if (message.id === focusedAgentInfoId) {
        row.querySelector<HTMLButtonElement>(".message-agent-info")?.focus({ preventScroll: true });
      }
      if (message.id === focusedLinkId && focusedLinkIndex >= 0) {
        row.querySelectorAll<HTMLAnchorElement>(".message-markdown a")[focusedLinkIndex]
          ?.focus({ preventScroll: true });
      }
    }

    if (!state.jump && (openedChannel || (wasAtBottom && tailAdvanced))) {
      this.history.scrollTop = this.history.scrollHeight;
    } else if (anchor && anchorTop !== undefined) {
      const replacement = [...this.history.querySelectorAll<HTMLElement>(".message")]
        .find(row => row.dataset.messageId === anchor.dataset.messageId);
      this.history.scrollTop = replacement
        ? previousTop + replacement.getBoundingClientRect().top - anchorTop
        : previousTop;
    } else {
      // Geometry is unavailable in some test environments; preserve the old prepend fallback.
      this.history.scrollTop = previousTop + (prepended ? this.history.scrollHeight - previousHeight : 0);
    }
    if (jump && this.scrolledJump !== jump.sequence) {
      const target = [...this.history.querySelectorAll<HTMLElement>(".message")].find(row => row.dataset.messageId === jump.targetId);
      if (target) {
        this.scrolledJump = jump.sequence; this.highlightedJump = jump.sequence;
        target.scrollIntoView({ block: "center" });
        target.classList.add("message--link-target");
        this.highlightTimer = setTimeout(() => {
          this.highlightedJump = null;
          this.history.querySelector(".message--link-target")?.classList.remove("message--link-target");
          this.highlightTimer = null;
        }, 2000);
      }
    }
    this.captureReadingAnchor();
  }

  private patchComposer(state: ControllerState): void {
    // A Channel switch or a remembered draft replaces the text; the Member's typing never does.
    if (this.shownDraftVersion !== this.controller.draftVersion) {
      this.shownDraftVersion = this.controller.draftVersion;
      if (this.textarea.value !== this.controller.draft) {
        this.textarea.value = this.controller.draft;
        ++this.inputRevision;
      }
    }
    // Sending is local-first: a Message is committed and synchronized later,
    // so only a Package that cannot read its own history yet may not send.
    const canSend =
      state.channels.some(channel => channel.id === state.selectedChannelId) &&
      !state.loading &&
      !state.posting &&
      state.availability !== "waiting_for_history_access";
    this.sendButton.disabled = !canSend;
    this.textarea.placeholder = state.selectedChannelId
      ? "Write a message…"
      : "Select a Channel to write a message.";
  }
}