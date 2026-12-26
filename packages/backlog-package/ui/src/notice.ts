/**
 * The notice in the Backlog header, centred between the title and the availability, and one line
 * high, so showing or hiding it never moves the page (TEAM.SYS.BACKLOG-R05):
 * - the latest immediate change, with a link-style Undo. It hides itself after
 *   `NOTICE_HIDE_MS`; while the pointer is over it or the focus is inside it the time stops, and
 *   the full time starts again when both have left;
 * - an error, which stays until it is closed with its X (or something else clears it). For a change
 *   only part of which was saved, it offers Undo for the part that was, and that Undo stays until
 *   it is closed or undone, even once something else clears the error.
 */
import type { BacklogController, UndoNotice } from "./controller";
import { button, icon } from "./dom";

/** How long, in milliseconds, the notice of a change stays when nobody is pointing at it or in it. */
export const NOTICE_HIDE_MS = 8000;

export class HeaderNotice {
  readonly element: HTMLElement;
  private readonly controller: BacklogController;
  private readonly error: HTMLElement;
  private readonly undo: HTMLElement;
  private readonly undoText: HTMLElement;
  private readonly close: HTMLButtonElement;
  /** The change notice the hide timer runs for, or `null` when no change notice shows. */
  private timed: UndoNotice | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hovered = false;
  private focused = false;

  constructor(controller: BacklogController) {
    this.controller = controller;
    this.element = document.createElement("div");
    this.element.className = "backlog-notice";

    this.error = document.createElement("p");
    this.error.className = "backlog-error";
    this.error.setAttribute("role", "alert");
    this.error.hidden = true;

    this.undo = document.createElement("p");
    this.undo.className = "backlog-undo";
    this.undo.setAttribute("role", "status");
    this.undo.hidden = true;
    this.undoText = document.createElement("span");
    this.undoText.className = "backlog-undo-text";
    this.undo.append(this.undoText, button("Undo", "backlog-link backlog-undo-action", () => void controller.undo()));

    // Errors close with an X, never "Dismiss".
    this.close = icon("x", "Close", () => controller.closeNotice());
    this.close.classList.add("backlog-notice-close");
    this.close.hidden = true;

    this.element.append(this.error, this.undo, this.close);
    this.element.addEventListener("pointerenter", () => {
      this.hovered = true;
      this.stopTimer();
    });
    this.element.addEventListener("pointerleave", () => {
      this.hovered = false;
      this.startTimer();
    });
    this.element.addEventListener("focusin", () => {
      this.focused = true;
      this.stopTimer();
    });
    this.element.addEventListener("focusout", (event) => {
      if (event.relatedTarget instanceof Node && this.element.contains(event.relatedTarget)) return;
      this.focused = false;
      this.startTimer();
    });
  }

  render(): void {
    const { error, undo } = this.controller.state;
    const failed = error !== null;
    this.error.hidden = !failed;
    this.error.textContent = error ?? "";
    // One line in the header; the full text shows on hover.
    this.error.title = error ?? "";
    // A partial save's Undo never hides itself, so it closes with the X like an error.
    const lasting = failed || undo?.partial === true;
    this.close.hidden = !lasting;
    // An error about anything else has already ended the Undo, so with an error it is the partial
    // save's own.
    this.undo.hidden = undo === null;
    this.undoText.hidden = failed;
    this.undoText.textContent = undo?.text ?? "";
    this.undoText.title = undo?.text ?? "";

    const change = lasting ? null : undo;
    if (change === null) {
      this.timed = null;
      this.stopTimer();
    } else if (change !== this.timed) {
      this.timed = change;
      const root = this.element.getRootNode() as Document | ShadowRoot;
      this.focused = root.activeElement instanceof Node && this.element.contains(root.activeElement);
      this.stopTimer();
      this.startTimer();
    }
  }

  dispose(): void {
    this.stopTimer();
    this.timed = null;
  }

  /** Starts the full hide time for the change notice shown, unless it is pointed at or focused. */
  private startTimer(): void {
    this.stopTimer();
    if (this.timed === null || this.hovered || this.focused) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.timed = null;
      this.controller.closeUndo();
    }, NOTICE_HIDE_MS);
  }

  private stopTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
