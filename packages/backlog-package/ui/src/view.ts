import type { View } from "./controller";
import type { BacklogController } from "./controller";
import { BoardView } from "./board";
import { KIT, button, icon } from "./dom";
import { FilterRow } from "./filters";
import { ListView } from "./list-view";
import { TicketView } from "./ticket-view";
import type { BacklogViewPart } from "./list-view";

const AVAILABILITY_LABEL = {
  current: "Up to date",
  catching_up: "Catching up",
  offline: "Offline",
  waiting_for_history_access: "Waiting for history access",
} as const;

type ViewFactory = (host: HTMLElement, controller: BacklogController, follow: (href: string) => void) => BacklogViewPart;

/** The views built so far. Each owns its SDK Panel layout, with Panel IDs unique across views. */
const VIEW_PARTS: Partial<Record<View, ViewFactory>> = {
  board: (host, controller, follow) => new BoardView(host, controller, follow),
  ticket: (host, controller, follow) => new TicketView(host, controller, follow),
  list: (host, controller, follow) => new ListView(host, controller, follow),
};

/** The views a Person can choose. */
export const AVAILABLE_VIEWS: ReadonlySet<View> = new Set(Object.keys(VIEW_PARTS) as View[]);

/**
 * The view on screen for the chosen one. A view not built yet shows as the List, while the choice
 * itself is still remembered as it is.
 */
export function shownView(view: View): View {
  return AVAILABLE_VIEWS.has(view) ? view : "list";
}

/**
 * The Backlog page: the header, the notices (warnings, errors and the Undo notification), the
 * filter row, and the current view below them. Switching views disposes the old view and builds
 * the next from the remembered layout.
 */
export class BacklogView {
  private readonly page: HTMLElement;
  private readonly status: HTMLElement;
  private readonly warnings: HTMLElement;
  private readonly error: HTMLElement;
  private readonly undoNotice: HTMLElement;
  private readonly undoText: HTMLElement;
  private readonly filterRow: FilterRow;
  private readonly shell: HTMLElement;
  private readonly controller: BacklogController;
  private readonly follow: (href: string) => void;
  private current: { view: View; part: BacklogViewPart } | null = null;

  constructor(root: ShadowRoot | HTMLElement, controller: BacklogController, title: string, follow: (href: string) => void = () => undefined) {
    this.controller = controller;
    this.follow = follow;
    this.page = document.createElement("div");
    this.page.className = "cloudless-page backlog-page";

    const header = document.createElement("header");
    header.className = "cloudless-page-header";
    const heading = document.createElement("h1");
    heading.className = "cloudless-page-title";
    heading.textContent = title;
    this.status = document.createElement("p");
    this.status.className = "availability";
    this.status.setAttribute("role", "status");
    header.append(heading, this.status);

    this.warnings = document.createElement("div");
    this.warnings.className = "backlog-warnings";
    this.error = document.createElement("p");
    this.error.className = KIT.noticeDanger;
    this.error.setAttribute("role", "alert");
    this.error.hidden = true;

    // The latest immediate change, with Undo and a close X (never "Dismiss").
    this.undoNotice = document.createElement("div");
    this.undoNotice.className = `${KIT.notice} backlog-undo`;
    this.undoNotice.setAttribute("role", "status");
    this.undoNotice.hidden = true;
    this.undoText = document.createElement("span");
    this.undoText.className = "backlog-undo-text";
    const close = icon("x", "Close", () => controller.closeUndo());
    close.classList.add("backlog-undo-close");
    this.undoNotice.append(this.undoText, button("Undo", `${KIT.secondary} backlog-undo-action`, () => void controller.undo()), close);

    this.filterRow = new FilterRow(controller, {
      shownView: () => shownView(this.controller.state.view),
      available: AVAILABLE_VIEWS,
    });

    this.shell = document.createElement("div");
    this.shell.className = "backlog-shell";

    this.page.append(header, this.warnings, this.error, this.undoNotice, this.filterRow.element, this.shell);
    root.append(this.page);
  }

  render(): void {
    const { snapshot, error, undo, view } = this.controller.state;
    this.status.textContent = AVAILABILITY_LABEL[snapshot.availability];
    this.warnings.replaceChildren(...snapshot.warnings.map((text) => {
      const notice = document.createElement("p");
      notice.className = KIT.notice;
      notice.textContent = text;
      return notice;
    }));
    this.error.hidden = error === null;
    this.error.textContent = error ?? "";
    this.undoNotice.hidden = undo === null;
    this.undoText.textContent = undo?.text ?? "";
    this.filterRow.render();
    const shown = shownView(view);
    let current = this.current;
    if (current?.view !== shown) {
      current?.part.dispose();
      current = { view: shown, part: VIEW_PARTS[shown]!(this.shell, this.controller, this.follow) };
      this.current = current;
    }
    current.part.render();
  }

  dispose(): void {
    this.current?.part.dispose();
    this.current = null;
    this.filterRow.dispose();
    this.page.remove();
  }
}
