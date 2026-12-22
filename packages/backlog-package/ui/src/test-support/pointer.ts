/**
 * Synthetic pointer drags for happy-dom. happy-dom has no layout, so the element under the pointer
 * is set on the root node's `elementFromPoint`, the seam `drag.ts` hit-tests through.
 */

/** Makes `root.elementFromPoint` answer `element` wherever the pointer is. */
export function pointAt(root: ShadowRoot | Document, element: Element | null): void {
  Object.defineProperty(root, "elementFromPoint", { configurable: true, value: () => element });
}

export function pointer(target: Element, type: string, x: number, y: number, init: PointerEventInit = {}): PointerEvent {
  const event = new PointerEvent(type, {
    bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true, button: 0, clientX: x, clientY: y, ...init,
  });
  target.dispatchEvent(event);
  return event;
}

/**
 * Presses `card`, moves past the threshold onto `onto`, and releases there, then sends the click a
 * browser sends after the pointerup.
 */
export function dragCard(card: HTMLElement, onto: Element | null): void {
  const root = card.getRootNode() as ShadowRoot | Document;
  pointAt(root, onto);
  pointer(card, "pointerdown", 10, 10);
  pointer(card, "pointermove", 20, 30);
  pointer(card, "pointermove", 40, 60);
  pointer(card, "pointerup", 40, 60);
  card.click();
}

export function key(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, composed: true, ...init });
  target.dispatchEvent(event);
  return event;
}
