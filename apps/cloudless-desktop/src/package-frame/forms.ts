/**
 * Form events in a Package UI Frame.
 *
 * The frame's sandbox forbids submitting forms. WebKit still fires `submit` before it refuses,
 * but Chromium, and so WebView2 on Windows, refuses first: the button does nothing and the
 * Package hears nothing. The frame therefore fires `submit` itself, in every engine, and nothing
 * is ever submitted. Enter in a field presses the form's submit button, so it arrives here too.
 *
 * A Package that handles the press itself calls `preventDefault()` on the click, and keeps it.
 */
export function deliverFormEvents(frame: Window & typeof globalThis): void {
  const delivering = new WeakSet<HTMLFormElement>();

  const deliver = (form: HTMLFormElement, submitter: HTMLElement | null): void => {
    if (!form.isConnected || delivering.has(form)) return;
    const skipsValidation = form.noValidate
      || (submitter !== null && "formNoValidate" in submitter && submitter.formNoValidate === true);
    delivering.add(form);
    try {
      if (!skipsValidation && !form.reportValidity()) return;
      form.dispatchEvent(new frame.SubmitEvent("submit", { bubbles: true, cancelable: true, submitter }));
    } finally {
      delivering.delete(form);
    }
  };

  frame.addEventListener("click", (event) => {
    if (event.defaultPrevented) return;
    // The path reaches into the Package's open shadow root, where `target` does not.
    const button = event.composedPath().find((node): node is HTMLButtonElement | HTMLInputElement =>
      (node instanceof frame.HTMLButtonElement && node.type === "submit")
      || (node instanceof frame.HTMLInputElement && (node.type === "submit" || node.type === "image")));
    if (!button?.form || button.disabled) return;
    event.preventDefault();
    deliver(button.form, button);
  });

  frame.HTMLFormElement.prototype.requestSubmit = function (submitter) {
    deliver(this, submitter ?? null);
  };
}
