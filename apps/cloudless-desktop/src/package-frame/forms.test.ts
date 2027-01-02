// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { deliverFormEvents } from "./forms";

// A Package UI lives in an open shadow root, so the tests do too.
let root: ShadowRoot;
let submitted: ReturnType<typeof vi.fn<(event: SubmitEvent) => void>>;
const form = () => root.querySelector("form")!;
// happy-dom gives an element its own window's classes, which the prototype here does not reach.
const requestSubmit = () => { HTMLFormElement.prototype.requestSubmit.call(form()); };
const press = () => root.querySelector<HTMLButtonElement>("button")!.click();

beforeAll(() => { deliverFormEvents(window as unknown as Window & typeof globalThis); });
beforeEach(() => {
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  root = host.attachShadow({ mode: "open" });
  root.innerHTML = '<form><input required value="text"><button><span>Send</span></button></form>';
  submitted = vi.fn((event: SubmitEvent) => { event.preventDefault(); });
  form().addEventListener("submit", submitted);
});

it("delivers one submit event, with its submitter, for a press on the button or its content", () => {
  press();
  expect(submitted).toHaveBeenCalledTimes(1);
  expect(submitted.mock.calls[0]![0].submitter).toBe(root.querySelector("button"));
  root.querySelector("span")!.click();
  expect(submitted).toHaveBeenCalledTimes(2);
});

it("delivers one submit event for requestSubmit", () => {
  requestSubmit();
  expect(submitted).toHaveBeenCalledTimes(1);
});

it("delivers nothing while a field is invalid, unless the form or button skips validation", () => {
  root.querySelector("input")!.value = "";
  press();
  requestSubmit();
  expect(submitted).not.toHaveBeenCalled();
  root.querySelector("button")!.formNoValidate = true;
  press();
  expect(submitted).toHaveBeenCalledTimes(1);
});

it("leaves a press alone that the Package handled, or that no submit button received", () => {
  const button = root.querySelector("button")!;
  const handled = vi.fn((event: Event) => { event.preventDefault(); });
  button.addEventListener("click", handled);
  press();
  expect(handled).toHaveBeenCalledTimes(1);
  button.removeEventListener("click", handled);
  button.type = "button";
  press();
  button.type = "submit";
  button.disabled = true;
  press();
  expect(submitted).not.toHaveBeenCalled();
});

it("does not deliver again from inside a submit listener", () => {
  form().addEventListener("submit", () => { requestSubmit(); });
  press();
  expect(submitted).toHaveBeenCalledTimes(1);
});
