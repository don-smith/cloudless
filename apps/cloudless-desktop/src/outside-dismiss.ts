/**
 * Closes a Shell popup (a toolbar menu or the update popover) when the person moves on: a pointer
 * press or focus anywhere outside it, or the Shell window losing focus. A click inside a Package
 * frame never reaches the Shell document; the only sign of it is the window's `blur` as focus
 * moves into the frame. Escape and focus return stay with each popup.
 *
 * `inside` names the targets that belong to the popup, such as its own toggle button, whose click
 * handler opens and closes it. `close` runs only while `isOpen()`.
 */
export function dismissOnOutside(
  document: Document,
  inside: (target: Node) => boolean,
  isOpen: () => boolean,
  close: () => void,
): () => void {
  const view = document.defaultView;
  const outside = (event: Event): void => {
    if (isOpen() && event.target instanceof Node && !inside(event.target)) close();
  };
  // An element's `blur` does not bubble, so this bubbling listener hears only the window's own.
  const blur = (): void => { if (isOpen()) close(); };
  document.addEventListener("pointerdown", outside);
  document.addEventListener("focusin", outside);
  view?.addEventListener("blur", blur);
  return () => {
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("focusin", outside);
    view?.removeEventListener("blur", blur);
  };
}
