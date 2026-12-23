/**
 * Moving cards by pointer drag and by keyboard pick up and drop (TEAM.SYS.BACKLOG-R08). Both end in
 * the view's `move`, which calls the controller's `moveCard`, so both offer Undo.
 *
 * Pointer drag uses pointer events only, never HTML5 drag-and-drop:
 * - it starts once a pressed pointer moves past `DRAG_THRESHOLD_PX`, so a click still selects;
 * - it captures the pointer, shows a floating preview and highlights the target under it;
 * - Escape, `pointercancel` and a lost pointer capture cancel it, and so does `dispose`;
 * - no text is selected from the press on a card until the drag ends (cards are also
 *   `user-select: none` in the styles).
 *
 * Keyboard pick up and drop: Space on a focused card picks it up, ←/→ move it between status
 * columns, ↑/↓ between lanes, Space drops it, and Escape or the focus leaving the card cancels. A
 * polite live region announces each step. Keys with Alt, Ctrl, Meta or Shift are left alone: the
 * Shell owns Alt+←/→.
 *
 * A closed target (a lane no card can move into) takes only cards already in its lane: the pointer
 * does not highlight it and the arrows skip it.
 *
 * Packages mount in a ShadowRoot, so the target under the pointer comes from the root node's
 * `elementFromPoint` (a test may set its own on the ShadowRoot).
 */
import type { MoveTarget } from "./controller";

/** How far, in CSS pixels, a pressed pointer moves before a drag starts. */
export const DRAG_THRESHOLD_PX = 4;

/** Where a card can be dropped: a Board cell or collapsed strip, or a Ticket-view column Panel or its strip. */
export type DropTarget = Readonly<{
  /** Equal for the same place; a drop on the card's own target does nothing. */
  key: string;
  /** The element highlighted while the target is chosen. */
  element: HTMLElement;
  /** How the live region names the target, such as "In progress · Alice". */
  label: string;
  move: MoveTarget;
  /** Whether only cards already in this target's lane may be dropped here. */
  closed?: boolean;
}>;

/** Whether a card that is now at `origin` may be dropped on `target`. */
function accepts(target: DropTarget, origin: DropTarget | null): boolean {
  if (target.closed !== true) return true;
  const lane = target.move.lane;
  const from = origin?.move.lane;
  return lane !== undefined && from !== undefined && lane.kind === from.kind && lane.value === from.value;
}

/** What a view gives the mover. */
export type MoveSurface = Readonly<{
  /** The element the mover listens on: every card and target is inside it. */
  root: HTMLElement;
  /** The target an element under the pointer belongs to, if any. */
  targetAt(element: Element): DropTarget | null;
  /** The target a card is in now. */
  targetOf(card: HTMLElement): DropTarget | null;
  /** The keyboard's targets: rows (lanes) of columns (statuses), in screen order. */
  grid(): readonly (readonly DropTarget[])[];
  /** The card showing a Ticket, if it is shown. */
  card(ticketId: string): HTMLElement | null;
  /** Moves a Ticket to `target`; resolves `true` when it was saved. */
  move(ticketId: string, target: DropTarget, by: "pointer" | "keyboard"): Promise<boolean>;
}>;

type Press = { pointerId: number; card: HTMLElement; ticketId: string; x: number; y: number };

type Drag = Press & {
  origin: DropTarget | null;
  preview: HTMLElement;
  offsetX: number;
  offsetY: number;
  target: DropTarget | null;
};

type Pick = { ticketId: string; ref: string; origin: DropTarget; target: DropTarget };

const ARROWS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [0, -1],
  ArrowRight: [0, 1],
  ArrowUp: [-1, 0],
  ArrowDown: [1, 0],
};

function cardOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(".backlog-card[data-ticket-id]") : null;
}

function modified(event: KeyboardEvent | PointerEvent): boolean {
  return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
}

export class CardMover {
  private readonly surface: MoveSurface;
  private readonly live: HTMLElement;
  private press: Press | null = null;
  private drag: Drag | null = null;
  private picked: Pick | null = null;
  /** A drag just ended: the click that follows its pointerup must not select. */
  private swallowClick = false;
  private swallowTimer: ReturnType<typeof setTimeout> | null = null;
  private highlighted: HTMLElement | null = null;
  private disposed = false;

  constructor(surface: MoveSurface) {
    this.surface = surface;
    this.live = document.createElement("div");
    this.live.className = "backlog-live";
    this.live.setAttribute("role", "status");
    this.live.setAttribute("aria-live", "polite");
    surface.root.append(this.live);
    surface.root.addEventListener("pointerdown", this.onPointerDown);
    surface.root.addEventListener("pointermove", this.onPointerMove);
    surface.root.addEventListener("pointerup", this.onPointerUp);
    surface.root.addEventListener("pointercancel", this.onPointerCancel);
    surface.root.addEventListener("click", this.onClick, true);
    surface.root.addEventListener("selectstart", this.onSelectStart);
    // Escape on a picked-up card must reach the mover before a Panel's own Escape collapses it.
    surface.root.addEventListener("keydown", this.onPickEscape, true);
    surface.root.addEventListener("keydown", this.onKeyDown);
    surface.root.addEventListener("focusout", this.onFocusOut);
  }

  /**
   * Call after the view renders: puts the picked-up and dragging state back on a card the render
   * replaced, and cancels a keyboard move whose card is gone.
   */
  refresh(): void {
    if (this.drag !== null) this.surface.card(this.drag.ticketId)?.classList.add("is-dragging");
    const picked = this.picked;
    if (picked === null) return;
    const card = this.surface.card(picked.ticketId);
    if (card === null) {
      this.cancelPick("Cancelled.");
      return;
    }
    card.classList.add("is-picked-up");
    const target = this.find(picked.target.key) ?? this.find(picked.origin.key);
    if (target === null) {
      this.cancelPick("Cancelled.");
      return;
    }
    picked.target = target;
    this.highlight(target.element);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.endDrag();
    this.cancelPick(null);
    this.press = null;
    if (this.swallowTimer !== null) clearTimeout(this.swallowTimer);
    const { root } = this.surface;
    root.removeEventListener("pointerdown", this.onPointerDown);
    root.removeEventListener("pointermove", this.onPointerMove);
    root.removeEventListener("pointerup", this.onPointerUp);
    root.removeEventListener("pointercancel", this.onPointerCancel);
    root.removeEventListener("click", this.onClick, true);
    root.removeEventListener("selectstart", this.onSelectStart);
    root.removeEventListener("keydown", this.onPickEscape, true);
    root.removeEventListener("keydown", this.onKeyDown);
    root.removeEventListener("focusout", this.onFocusOut);
    this.live.remove();
  }

  private announce(text: string): void {
    this.live.textContent = text;
  }

  private find(key: string): DropTarget | null {
    for (const row of this.surface.grid()) {
      for (const target of row) if (target.key === key) return target;
    }
    return null;
  }

  private highlight(element: HTMLElement | null): void {
    if (this.highlighted === element) return;
    this.highlighted?.classList.remove("is-drop-target");
    this.highlighted = element;
    element?.classList.add("is-drop-target");
  }

  // Pointer drag.

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (this.picked !== null) this.cancelPick("Cancelled.");
    this.swallowClick = false;
    if (this.drag === null) this.press = null;
    if (this.drag !== null || event.button !== 0 || !event.isPrimary || modified(event)) return;
    const card = cardOf(event.target);
    const ticketId = card?.dataset.ticketId;
    if (card == null || ticketId === undefined) return;
    this.press = { pointerId: event.pointerId, card, ticketId, x: event.clientX, y: event.clientY };
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (drag !== null) {
      if (event.pointerId !== drag.pointerId) return;
      event.preventDefault();
      this.place(drag, event.clientX, event.clientY);
      return;
    }
    const press = this.press;
    if (press === null || event.pointerId !== press.pointerId) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= DRAG_THRESHOLD_PX) return;
    event.preventDefault();
    this.startDrag(press, event.clientX, event.clientY);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    const drag = this.drag;
    if (drag === null) {
      if (this.press?.pointerId === event.pointerId) this.press = null;
      return;
    }
    if (event.pointerId !== drag.pointerId) return;
    this.place(drag, event.clientX, event.clientY);
    const target = drag.target;
    this.endDrag();
    // The click that follows this pointerup belongs to the drag, not to a selection.
    this.swallowClick = true;
    this.swallowTimer = setTimeout(() => {
      this.swallowClick = false;
      this.swallowTimer = null;
    }, 0);
    if (target !== null && target.key !== drag.origin?.key) void this.surface.move(drag.ticketId, target, "pointer");
  };

  /** A press on a card that may become a drag, or a drag, selects no text. */
  private readonly onSelectStart = (event: Event): void => {
    if (this.press !== null || this.drag !== null) event.preventDefault();
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    if (this.press?.pointerId === event.pointerId) this.press = null;
    if (this.drag?.pointerId === event.pointerId) this.endDrag();
  };

  private readonly onClick = (event: MouseEvent): void => {
    if (!this.swallowClick) return;
    this.swallowClick = false;
    event.preventDefault();
    event.stopPropagation();
  };

  /** A capture lost before the pointerup (the card was re-rendered, say) ends the drag with no move. */
  private readonly onLostCapture = (event: PointerEvent): void => {
    if (this.drag?.pointerId === event.pointerId) this.endDrag();
  };

  /** Escape anywhere cancels a drag; the Panel's own Escape does not also run. */
  private readonly onDragKey = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || this.drag === null) return;
    event.preventDefault();
    event.stopPropagation();
    this.endDrag();
  };

  private startDrag(press: Press, x: number, y: number): void {
    this.press = null;
    const { card } = press;
    const box = card.getBoundingClientRect();
    const preview = card.cloneNode(true) as HTMLElement;
    preview.classList.add("backlog-drag-preview");
    preview.classList.remove("is-dragging", "is-picked-up");
    preview.removeAttribute("tabindex");
    preview.removeAttribute("role");
    preview.removeAttribute("data-ticket-id");
    preview.setAttribute("aria-hidden", "true");
    if (box.width > 0) preview.style.width = `${box.width}px`;
    this.surface.root.append(preview);
    const drag: Drag = {
      ...press, origin: this.surface.targetOf(card), preview,
      offsetX: press.x - box.left, offsetY: press.y - box.top, target: null,
    };
    this.drag = drag;
    card.classList.add("is-dragging");
    this.surface.root.classList.add("is-moving-card");
    try {
      card.setPointerCapture(press.pointerId);
    } catch {
      // A pointer that is no longer active cannot be captured; the drag still follows the root.
    }
    card.ownerDocument.addEventListener("keydown", this.onDragKey, true);
    // A card removed while captured loses the capture at the document, outside the root.
    card.ownerDocument.addEventListener("lostpointercapture", this.onLostCapture, true);
    this.place(drag, x, y);
  }

  /** Moves the preview to the pointer and highlights the target under it. */
  private place(drag: Drag, x: number, y: number): void {
    drag.preview.style.transform = `translate(${x - drag.offsetX}px, ${y - drag.offsetY}px)`;
    const root = this.surface.root.getRootNode() as Document | ShadowRoot;
    const under = typeof root.elementFromPoint === "function" ? root.elementFromPoint(x, y) : null;
    const target = under === null || drag.preview.contains(under) ? null : this.surface.targetAt(under);
    drag.target = target !== null && accepts(target, drag.origin) ? target : null;
    this.highlight(drag.target?.element ?? null);
  }

  private endDrag(): void {
    const drag = this.drag;
    if (drag === null) return;
    this.drag = null;
    drag.preview.remove();
    drag.card.classList.remove("is-dragging");
    this.surface.card(drag.ticketId)?.classList.remove("is-dragging");
    this.surface.root.classList.remove("is-moving-card");
    drag.card.ownerDocument.removeEventListener("keydown", this.onDragKey, true);
    drag.card.ownerDocument.removeEventListener("lostpointercapture", this.onLostCapture, true);
    try {
      if (drag.card.hasPointerCapture?.(drag.pointerId)) drag.card.releasePointerCapture(drag.pointerId);
    } catch {
      // Already released.
    }
    this.highlight(null);
  }

  // Keyboard pick up and drop.

  /** Escape while a card is picked up cancels the pick and nothing else, in the capture phase. */
  private readonly onPickEscape = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || this.picked === null || modified(event)) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancelPick("Cancelled.");
  };

  /** The focus leaving the picked-up card cancels the pick. */
  private readonly onFocusOut = (event: FocusEvent): void => {
    const picked = this.picked;
    if (picked === null || cardOf(event.relatedTarget)?.dataset.ticketId === picked.ticketId) return;
    this.cancelPick("Cancelled.");
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const picked = this.picked;
    const card = cardOf(event.target);
    if (modified(event) || card === null || event.target !== card || this.drag !== null) return;
    if (picked === null) {
      if (event.key !== " ") return;
      event.preventDefault();
      this.pickUp(card);
      return;
    }
    if (event.key === "Tab") {
      this.cancelPick("Cancelled.");
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      this.dropPick(picked);
      return;
    }
    const step = ARROWS[event.key];
    if (step === undefined) {
      // Enter and other keys do nothing while a card is picked up.
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    event.preventDefault();
    this.step(picked, step);
  };

  private pickUp(card: HTMLElement): void {
    const ticketId = card.dataset.ticketId!;
    const origin = this.surface.targetOf(card);
    if (origin === null) return;
    const ref = card.querySelector(".card-ref")?.textContent ?? "";
    this.picked = { ticketId, ref, origin, target: origin };
    card.classList.add("is-picked-up");
    this.highlight(origin.element);
    this.announce(`Picked up ${ref}. ${origin.label}. Use the arrow keys to move it, Space to drop it, Escape to cancel.`);
  }

  private step(picked: Pick, [rows, columns]: readonly [number, number]): void {
    const grid = this.surface.grid();
    const row = grid.findIndex((targets) => targets.some((target) => target.key === picked.target.key));
    if (row < 0) return;
    const column = grid[row]!.findIndex((target) => target.key === picked.target.key) + columns;
    if (column < 0) return;
    // Up and down pass over lanes the card cannot move into.
    let next: DropTarget | undefined;
    for (let at = row + rows; ; at += rows) {
      const nextRow = grid[at];
      if (nextRow === undefined) return;
      next = nextRow[Math.min(column, nextRow.length - 1)];
      if (next === undefined || accepts(next, picked.origin) || rows === 0) break;
    }
    if (next === undefined || next.key === picked.target.key || !accepts(next, picked.origin)) return;
    picked.target = next;
    this.highlight(next.element);
    this.announce(next.key === picked.origin.key ? `${next.label}, where it is now.` : next.label);
  }

  private dropPick(picked: Pick): void {
    const target = picked.target;
    this.cancelPick(null);
    if (target.key === picked.origin.key) {
      this.announce("Cancelled.");
      return;
    }
    this.announce(`Moved to ${target.label}.`);
    void this.surface.move(picked.ticketId, target, "keyboard");
  }

  private cancelPick(announcement: string | null): void {
    const picked = this.picked;
    if (picked === null) return;
    this.picked = null;
    for (const card of this.surface.root.querySelectorAll(".backlog-card.is-picked-up")) card.classList.remove("is-picked-up");
    this.highlight(null);
    if (announcement !== null) this.announce(announcement);
  }
}
