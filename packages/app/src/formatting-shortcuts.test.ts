import { closeHistory } from "@tiptap/pm/history";
import { Editor } from "@tiptap/core";
import { afterEach, expect, test, vi } from "vitest";
import { createEditorExtensions } from "./editor-extensions";

let editor: Editor;
afterEach(() => {
  editor.destroy();
  vi.restoreAllMocks();
});

function setup(content = "<p>Draft</p>") {
  editor = new Editor({ extensions: createEditorExtensions(""), content });
  editor.commands.selectAll();
}

function press(key: string, options: KeyboardEventInit = { ctrlKey: true }) {
  const event = new KeyboardEvent("keydown", {
    key,
    ...options,
    bubbles: true,
    cancelable: true,
  });
  editor.view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}

test.each([
  "\\",
  " ",
])("Ctrl+%s clears only presentation marks in one undo step", (key) => {
  setup(
    '<p><a href="https://example.org"><strong><em>Draft</em></strong></a></p>',
  );
  editor.commands.setCommentRef({ commentIds: ["c1"] });
  editor.commands.setMark("criticChange", { kind: "addition", changeId: "s1" });
  const before = editor.state.doc;
  editor.view.dispatch(closeHistory(editor.state.tr));
  press(key);
  expect(editor.isActive("bold")).toBe(false);
  expect(editor.isActive("italic")).toBe(false);
  expect(editor.isActive("link")).toBe(true);
  expect(editor.getAttributes("commentRef").commentIds).toEqual(["c1"]);
  expect(editor.isActive("criticChange", { changeId: "s1" })).toBe(true);
  editor.commands.undo();
  expect(editor.state.doc.eq(before)).toBe(true);
});

test("Alt+Shift+5 toggles strike on a PC keyboard", () => {
  setup();
  const options = { altKey: true, shiftKey: true, keyCode: 53, code: "Digit5" };
  press("%", options);
  expect(editor.isActive("strike")).toBe(true);
  press("%", options);
  expect(editor.isActive("strike")).toBe(false);
});

test("applying the same heading twice keeps its level until normal text is requested", () => {
  setup();
  editor.commands.setTextSelection(2);
  const modifiers = { ctrlKey: true, altKey: true };
  press("2", modifiers);
  press("2", modifiers);
  expect(editor.isActive("heading", { level: 2 })).toBe(true);
  press("0", modifiers);
  expect(editor.isActive("paragraph")).toBe(true);
});

test("Ctrl+brackets indent and outdent a list item", () => {
  setup("<ul><li>One</li><li>Two</li></ul>");
  editor.commands.setTextSelection(10);
  const initial = editor.state.doc;
  press("]");
  expect(editor.state.doc.firstChild?.childCount).toBe(1);
  press("[");
  expect(editor.state.doc.eq(initial)).toBe(true);
});

test("Command+Shift+X strikes text on a Mac keyboard", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  setup();
  press("X", { metaKey: true, shiftKey: true, keyCode: 88, code: "KeyX" });
  expect(editor.isActive("strike")).toBe(true);
});
