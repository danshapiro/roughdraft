import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createEditorExtensions } from "./editor-extensions";

let editor: Editor;

beforeEach(() => {
  const rows = ["ABC", "DEF", "GHI"].map(
    (row) =>
      `<tr>${[...row].map((label) => `<td>${label}</td>`).join("")}</tr>`,
  );
  editor = new Editor({
    extensions: createEditorExtensions(""),
    content: `<p>Before</p><table>${rows.join("")}</table><p>Between</p><table><tr><td>Second</td></tr></table><p>After</p>`,
    editorProps: { handleScrollToSelection: () => true },
  });
});
afterEach(() => {
  editor.destroy();
  vi.restoreAllMocks();
});

function select(text: string) {
  editor.state.doc.descendants((node, pos) => {
    if (node.text === text) editor.commands.setTextSelection(pos);
  });
}
function press(key: string, mac = false) {
  const event = new KeyboardEvent("keydown", {
    code: `Key${key}`,
    key,
    ctrlKey: true,
    shiftKey: true,
    altKey: !mac,
    metaKey: mac,
    bubbles: true,
    cancelable: true,
  });
  editor.view.dom.dispatchEvent(event);
  return event.defaultPrevented;
}
test.each([
  ["S", "A"],
  ["D", "I"],
  ["I", "B"],
  ["K", "H"],
  ["B", "F"],
  ["V", "D"],
  ["J", "D"],
  ["L", "F"],
  ["M", "H"],
  ["G", "B"],
  ["E", "Between"],
])("Ctrl+Alt+Shift T then %s moves from the middle cell to %s", (key, target) => {
  select("E");
  const before = editor.state.doc;
  expect(press("T")).toBe(true);
  expect(press(key)).toBe(true);
  expect(editor.state.selection.$from.parent.textContent).toBe(target);
  if (["D", "K", "L"].includes(key))
    expect(editor.state.selection.$from.parentOffset).toBe(target.length);
  expect(editor.state.doc.eq(before)).toBe(true);
});

test("Mac Ctrl+Command+Shift N/P then T skip the current table", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  select("E");
  for (const [key, target] of [
    ["N", "Second"],
    ["P", "A"],
  ]) {
    expect(press(key, true)).toBe(true);
    expect(press("T", true)).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe(target);
  }
});

test("table navigation stops at edges and cancels when modifiers are released", () => {
  select("A");
  expect(press("T")).toBe(true);
  press("V");
  expect(editor.state.selection.$from.parent.textContent).toBe("A");
  expect(press("T")).toBe(true);
  editor.view.dom.dispatchEvent(
    new KeyboardEvent("keyup", { key: "Shift", bubbles: true }),
  );
  expect(press("B")).toBe(false);
  expect(editor.state.selection.$from.parent.textContent).toBe("A");
});

test.each([
  ["I", "Two"],
  ["O", "One Two"],
])("E then %s selects the item or current list without adjacent text", (key, expected) => {
  editor.commands.setContent(
    "<p>Before</p><ul><li>One</li><li>Two</li></ul><p>After</p>",
  );
  select("Two");
  expect(press("E")).toBe(true);
  expect(press(key)).toBe(true);
  const {
    doc,
    selection: { from, to },
  } = editor.state;
  expect(doc.textBetween(from, to, " ")).toBe(expected);
});
