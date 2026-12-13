import { Extension, getSchema } from "@tiptap/core";
import { history, redo, undo } from "@tiptap/pm/history";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { createEditorExtensions } from "./editor-extensions";
import {
  copyReviewState,
  createReviewStatePlugin,
  reviewDocumentJSON,
  reviewState,
  setReviewState,
} from "./revision-review-state";

const attributes = Extension.create({
  name: "testReviewAttributes",
  addGlobalAttributes: () => [
    {
      types: ["doc"],
      attributes: {
        kept: { default: [], rendered: false },
        reviewed: { default: [], rendered: false },
        materializedReferences: { default: [], rendered: false },
        sourceMetadata: { default: null, rendered: false },
      },
    },
  ],
});
const schema = getSchema([...createEditorExtensions(""), attributes]);
const doc = () =>
  schema.nodeFromJSON({
    type: "doc",
    attrs: {
      sourceMetadata: {
        markdown: "First.\n\nLast.",
        frontmatter: null,
        endmatter: null,
      },
    },
    content: [
      { type: "paragraph", content: [{ type: "text", text: "First." }] },
      { type: "paragraph", content: [{ type: "text", text: "Last." }] },
    ],
  });

describe("review state without document redraws", () => {
  it("preserves untouched DOM while typing and recording review decisions", () => {
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({
        doc: doc(),
        plugins: [createReviewStatePlugin()],
      }),
    });
    try {
      const first = view.dom.firstChild;
      for (const letter of "words") {
        const tr = view.state.tr.insertText(
          letter,
          view.state.doc.content.size - 1,
        );
        setReviewState(tr, "kept", ["changed-passage"]);
        view.updateState(view.state.apply(tr));
        expect(view.dom.firstChild).toBe(first);
        expect(reviewState(view.state.doc).kept).toEqual(["changed-passage"]);
      }
      expect(view.state.doc.textContent).toBe("First.Last.words");
    } finally {
      view.destroy();
    }
  });

  it("restores text and associated decisions together through Undo and Redo", () => {
    let state = EditorState.create({
      doc: doc(),
      plugins: [createReviewStatePlugin(), history()],
    });
    const original = state.doc;
    state = state.apply(
      setReviewState(state.tr.insertText(" changed", 7), "kept", ["typing"]),
    );
    const next = state.doc;
    const dispatch = (tr: import("@tiptap/pm/state").Transaction) => {
      state = state.apply(tr);
    };
    expect(undo(state, dispatch)).toBe(true);
    expect(state.doc.textContent).toBe(original.textContent);
    expect(reviewState(state.doc).kept).toEqual([]);
    expect(redo(state, dispatch)).toBe(true);
    expect(state.doc.textContent).toBe(next.textContent);
    expect(reviewState(state.doc).kept).toEqual(["typing"]);
    expect(reviewState(original).kept).toEqual([]);
  });

  it("retains current metadata through intermediate content steps and exported snapshots", () => {
    let state = EditorState.create({
      doc: doc(),
      plugins: [createReviewStatePlugin()],
    });
    const tr = setReviewState(state.tr, "kept", ["first"]);
    tr.insertText(" x", 7);
    expect(reviewState(tr.doc).kept).toEqual(["first"]);
    setReviewState(tr, "materializedReferences", ["proposal"]);
    state = state.apply(tr);
    const exported = schema.nodeFromJSON(reviewDocumentJSON(state.doc));
    expect(reviewState(exported).kept).toEqual(["first"]);
    expect(reviewState(exported).materializedReferences).toEqual(["proposal"]);
    const copied = copyReviewState(
      state.doc,
      state.doc.type.create(state.doc.attrs, state.doc.content),
    );
    expect(reviewState(copied).kept).toEqual(["first"]);
    expect(copied.sameMarkup(state.doc)).toBe(true);
  });

  it("keeps detached legacy states readable and preserves explicit legacy attribute updates", () => {
    let state = EditorState.create({ doc: doc() });
    state = state.apply(setReviewState(state.tr, "kept", ["legacy"]));
    expect(reviewState(state.doc).kept).toEqual(["legacy"]);
    expect(state.doc.attrs.kept).toEqual(["legacy"]);
  });
});
