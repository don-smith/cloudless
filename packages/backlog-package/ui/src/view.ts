import type { View } from "./controller";
import type { BacklogController } from "./controller";
import { BoardView } from "./board";
import { KIT } from "./dom";
import { FilterRow } from "./filters";
import { ListView } from "./list-view";
import { HeaderNotice } from "./notice";
import { TicketView } from "./ticket-view";

const AVAILABILITY_LABEL = {
  current: "Up to date",
  catching_up: "Catching up",
  offline: "Offline",
  waiting_for_history_access: "Waiting for history access",
} as const;

/** One Backlog View (Board, Ticket or List), mounted into the page below the filter row. */
export type BacklogView = {
  render(): void;
  dispose(): void;
};

type ViewFactory = (host: HTMLElement, controller: BacklogController, follow: (href: string) => void) => BacklogView;

/** Every Backlog View. Each owns its SDK Panel layout, with Panel IDs unique across views. */
const VIEW_FACTORIES: Readonly<Record<View, ViewFactory>> = {
  board: (host, controller, follow) => new BoardView(host, controller, follow),
  ticket: (host, controller, follow) => new TicketView(host, controller, follow),
  list: (host, controller, follow) => new ListView(host, controller, follow),
};

/**
 * The Backlog page: the header with its notice (the latest change with Undo, or an error), the
 * Workspace warnings, the filter row, and the current view below them. Switching views disposes
 * the old view and builds the next from the remembered layout.
 */
export class BacklogPage {
  private readonly page: HTMLElement;
  private readonly status: HTMLElement;
  private readonly warnings: HTMLElement;
  private readonly notice: HeaderNotice;
  private readonly filterRow: FilterRow;
  private readonly shell: HTMLElement;
  private readonly controller: BacklogController;
  private readonly follow: (href: string) => void;
  private current: { kind: View; view: BacklogView } | null = null;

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
    this.notice = new HeaderNotice(controller);
    header.append(heading, this.notice.element, this.status);

    this.warnings = document.createElement("div");
    this.warnings.className = "backlog-warnings";

    this.filterRow = new FilterRow(controller);

    this.shell = document.createElement("div");
    this.shell.className = "backlog-shell";

    this.page.append(header, this.warnings, this.filterRow.element, this.shell);
    root.append(this.page);
  }

  render(): void {
    const { snapshot, view } = this.controller.state;
    this.status.textContent = AVAILABILITY_LABEL[snapshot.availability];
    this.warnings.replaceChildren(...snapshot.warnings.map((text) => {
      const notice = document.createElement("p");
      notice.className = KIT.notice;
      notice.textContent = text;
      return notice;
    }));
    this.notice.render();
    this.filterRow.render();
    let current = this.current;
    if (current?.kind !== view) {
      current?.view.dispose();
      current = { kind: view, view: VIEW_FACTORIES[view](this.shell, this.controller, this.follow) };
      this.current = current;
    }
    current.view.render();
  }

  dispose(): void {
    this.notice.dispose();
    this.current?.view.dispose();
    this.current = null;
    this.filterRow.dispose();
    this.page.remove();
  }
}
