/**
 * Small DOM helpers the Backlog's views share: kit class names, buttons, icons, status icons, the
 * one-field inline form, and rebuilding a list without losing its scroll position or focus.
 */
import type { Status } from "./contract.generated";

export const KIT = {
  primary: "cloudless-control cloudless-control--primary",
  secondary: "cloudless-control cloudless-control--secondary",
  field: "cloudless-field",
  input: "cloudless-input",
  notice: "cloudless-notice",
} as const;

const SVG = "http://www.w3.org/2000/svg";

export function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = label;
  element.addEventListener("click", onClick);
  return element;
}

const ICON_PATHS = {
  plus: "M12 5v14 M5 12h14", x: "M5 5l14 14 M19 5L5 19",
  pencil: "M4 20h4L19 9l-4-4L4 16z M13.5 6.5l4 4",
  archive: "M3 5h18v4H3z M5 9v10h14V9 M10 13h4",
  restore: "M3 12a9 9 0 1 0 3-6.7 M3 4v5h5",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  eyeOff: "M3 3l18 18 M10.5 5.2A11 11 0 0 1 12 5c6.5 0 10 7 10 7a16 16 0 0 1-3.1 4.1 M6.1 6.1C3.4 8 2 12 2 12s3.5 7 10 7c1.5 0 2.9-.4 4.1-1",
  link: "M10 7H7a5 5 0 0 0 0 10h3 M14 7h3a5 5 0 0 1 0 10h-3 M8 12h8",
  unlink: "M8 7H7a5 5 0 0 0 0 10h1 M16 7h1a5 5 0 0 1 0 10h-1 M11 8.5L9.5 4 M13 15.5l1.5 4.5",
  collapse: "M11 17l-5-5 5-5 M18 17l-5-5 5-5",
} as const;

export type IconName = keyof typeof ICON_PATHS;

export function svgIcon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", ICON_PATHS[name]);
  svg.append(path);
  return svg;
}

/**
 * An icon-only button named by `label`. Its one tooltip is the platform's, from `title`, as on the
 * Shell's own icon buttons; a second, drawn tooltip would show beside it.
 */
export function icon(name: IconName, label: string, onClick: () => void): HTMLButtonElement {
  const control = button("", "backlog-icon", onClick);
  control.setAttribute("aria-label", label);
  control.title = label;
  control.append(svgIcon(name));
  return control;
}

/** Changes an icon button's icon and name, and its tooltip when that says more than the name. */
export function updateIcon(control: HTMLButtonElement, name: IconName, label: string, title = label): void {
  control.setAttribute("aria-label", label);
  control.title = title;
  control.querySelector("path")?.setAttribute("d", ICON_PATHS[name]);
}

/** What each status icon draws inside its circle. */
const STATUS_MARK: Readonly<Record<Status, string | null>> = {
  not_ready: null, ready: null, in_progress: "M12 4a8 8 0 0 1 0 16z", done: "M8.5 12.5l2.5 2.5 4.5-5", cancelled: "M9.5 9.5l5 5 M14.5 9.5l-5 5",
};

/**
 * A status icon: a dashed circle for Not ready, a circle for Ready, a half-filled circle for In
 * progress, a check for Done and a cross for Cancelled. Decorative: the status is always named in
 * text beside it or in an accessible name, and the icon adds no text.
 */
export function statusIcon(status: Status): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("status-icon", `status-${status.replaceAll("_", "-")}`);
  svg.dataset.status = status;
  const circle = document.createElementNS(SVG, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "8");
  svg.append(circle);
  const mark = STATUS_MARK[status];
  if (mark !== null) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", mark);
    svg.append(path);
  }
  return svg;
}

/** A one-field form built once; a view only patches its disabled state. */
export function inlineForm(options: {
  label: string;
  placeholder: string;
  submitLabel: string;
  maxLength: number;
  className: string;
  onSubmit: (value: string) => Promise<boolean>;
  currentDraft?: () => number;
}): { form: HTMLFormElement; input: HTMLInputElement; submit: HTMLButtonElement } {
  const form = document.createElement("form");
  form.className = `${options.className} ${KIT.field}`;
  const input = document.createElement("input");
  input.className = KIT.input;
  input.type = "text";
  input.required = true;
  // HTML maxLength counts UTF-16 units, while the published limit counts characters.
  input.maxLength = options.maxLength * 2;
  let inputRevision = 0;
  input.addEventListener("input", () => { inputRevision++; input.setCustomValidity(""); });
  input.placeholder = options.placeholder;
  input.setAttribute("aria-label", options.label);
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = KIT.primary;
  submit.textContent = options.submitLabel;
  form.append(input, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) return;
    if ([...value].length > options.maxLength) {
      input.setCustomValidity(`${options.label} must be at most ${options.maxLength} characters.`);
      input.reportValidity();
      return;
    }
    const revision = inputRevision;
    const draft = options.currentDraft?.();
    void options.onSubmit(value).then((ok) => {
      if (ok && revision === inputRevision && draft === options.currentDraft?.()) input.value = "";
    });
  });
  return { form, input, submit };
}

/**
 * Scrolls a Ticket's card or row just into view, if it is shown: not one the filters leave out
 * (`null`), nor one in a collapsed column or Panel. The focus stays where it is.
 */
export function scrollToTicket(element: HTMLElement | null): void {
  if (element !== null && element.closest("[hidden]") === null) element.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** Rebuilds a list, keeping where it was scrolled to and the focus (by its `data-focus-key`). */
export function rebuildKeepingPlace(list: HTMLElement, rebuild: () => void): void {
  const root = list.getRootNode() as ShadowRoot | Document;
  const focused = root.activeElement;
  const inList = focused !== null && list.contains(focused);
  const focusKey = inList ? (focused as HTMLElement).dataset.focusKey : undefined;
  const selection = inList && focused instanceof HTMLInputElement
    ? { start: focused.selectionStart, end: focused.selectionEnd } : null;
  const { scrollTop } = list;
  rebuild();
  if (inList) {
    const next = focused instanceof HTMLElement && list.contains(focused) ? focused
      : [...list.querySelectorAll<HTMLElement>("[data-focus-key]")].find((control) => control.dataset.focusKey === focusKey);
    next?.focus({ preventScroll: true });
    if (next === focused && selection && focused instanceof HTMLInputElement
      && selection.start !== null && selection.end !== null) {
      focused.setSelectionRange(selection.start, selection.end);
    }
  }
  list.scrollTop = scrollTop;
}
