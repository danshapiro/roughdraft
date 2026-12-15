import { getSchema, type Editor } from "@tiptap/core";
import { EditorState, NodeSelection, TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { criticMarkdownToEditorState } from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import {
  collectSelectedReviewChangeIds,
  currentBrowserTextSelection,
  findChangeIdFromElement,
  syncBrowserTextSelection,
} from "./review-selection";
import { referenceChanges, referenceDecorations } from "./revision-reference";

const schema = getSchema(createEditorExtensions(""));

function doc(markdown: string) {
  return schema.nodeFromJSON(criticMarkdownToEditorState(markdown).doc);
}

function findTextRange(state: EditorState, target: string) {
  let found: { from: number; to: number } | null = null;
  state.doc.descendants((node, pos) => {
    if (found || !node.isText || !node.text) return;
    const index = node.text.indexOf(target);
    if (index >= 0) {
      found = { from: pos + index, to: pos + index + target.length };
    }
  });
  if (!found) {
    // Fallback across text nodes inside the doc textContent mapping.
    let offset = 0;
    const positions: number[] = [];
    let fullText = "";
    state.doc.descendants((node, pos) => {
      if (!node.isText || !node.text) return;
      for (let i = 0; i < node.text.length; i += 1) {
        positions.push(pos + i);
      }
      fullText += node.text;
      offset += node.text.length;
    });
    void offset;
    const idx = fullText.indexOf(target);
    if (idx < 0) throw new Error(`Missing text: ${target}`);
    const fromPos = positions[idx];
    const toPos = positions[idx + target.length - 1];
    if (fromPos === undefined || toPos === undefined) {
      throw new Error(`Invalid positions for: ${target}`);
    }
    return {
      from: fromPos,
      to: toPos + 1,
    };
  }
  return found;
}

describe("review-selection", () => {
  it("collects inline criticChange marks across a non-empty selection and collapsed caret", () => {
    const state = EditorState.create({
      doc: doc(
        "Alpha {++added one++}{#s1} middle {~~old two~>new two~~}{#s2} omega {--removed three--}{#s3}.",
      ),
    });

    const spanTwo = findTextRange(state, "added one middle old two");
    expect(
      collectSelectedReviewChangeIds({
        doc: state.doc,
        selection: { from: spanTwo.from, to: spanTwo.to, empty: false },
      }),
    ).toEqual(["s1", "s2"]);

    const allThree = findTextRange(state, "added one middle old two");
    const endThree = findTextRange(state, "removed three");
    expect(
      collectSelectedReviewChangeIds({
        doc: state.doc,
        selection: { from: allThree.from, to: endThree.to, empty: false },
      }),
    ).toEqual(["s1", "s2", "s3"]);

    const insideS2 = findTextRange(state, "new two");
    expect(
      collectSelectedReviewChangeIds({
        doc: state.doc,
        selection: {
          from: insideS2.from + 1,
          to: insideS2.from + 1,
          empty: true,
        },
      }),
    ).toEqual(["s2"]);

    const plainMiddle = findTextRange(state, "middle");
    expect(
      collectSelectedReviewChangeIds({
        doc: state.doc,
        selection: {
          from: plainMiddle.from + 2,
          to: plainMiddle.from + 2,
          empty: true,
        },
      }),
    ).toEqual([]);
  });

  it("collects criticChangeBlock ids when selection is inside or spans a block suggestion", () => {
    const blockDoc = schema.nodeFromJSON({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Intro" }] },
        {
          type: "criticChangeBlock",
          attrs: {
            change: {
              kind: "addition",
              changeId: "block-1",
              authorType: "user",
              authorId: "user",
              createdAt: "2026-12-07T00:00:00.000Z",
            },
          },
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "Whole block suggestion" }],
            },
          ],
        },
      ],
    });
    const state = EditorState.create({ doc: blockDoc });
    const inside = findTextRange(state, "block");
    expect(
      collectSelectedReviewChangeIds({
        doc: state.doc,
        selection: { from: inside.from, to: inside.to, empty: false },
      }),
    ).toEqual(["block-1"]);
    expect(
      collectSelectedReviewChangeIds({
        doc: state.doc,
        selection: { from: inside.from + 1, to: inside.from + 1, empty: true },
      }),
    ).toEqual(["block-1"]);
  });

  it("collects reference changes including pure deletions and filters by pendingIds/orderedIds", () => {
    const before = doc("Start kept one. Second deleted phrase. Third old.");
    const after = doc("Start kept added. Second . Third new.");
    const refs = referenceChanges(before, after, "new");
    expect(refs.length).toBe(3);

    const state = EditorState.create({ doc: after });
    const allRange = findTextRange(state, "added. Second . Third new");
    const collected = collectSelectedReviewChangeIds({
      doc: state.doc,
      selection: { from: allRange.from, to: allRange.to, empty: false },
      referenceChanges: refs,
      orderedIds: refs.map((item) => item.item.changeId).reverse(),
    });
    expect(collected).toEqual(refs.map((item) => item.item.changeId).reverse());

    const [firstRef, , thirdRef] = refs;
    if (!firstRef || !thirdRef) throw new Error("Expected 3 reference changes");
    const pending = new Set([firstRef.item.changeId, thirdRef.item.changeId]);
    expect(
      collectSelectedReviewChangeIds({
        doc: state.doc,
        selection: { from: allRange.from, to: allRange.to, empty: false },
        referenceChanges: refs,
        pendingIds: pending,
      }),
    ).toEqual([firstRef.item.changeId, thirdRef.item.changeId]);
  });

  it("detects DOM deletion widgets via DOM range intersection and clicked element lookup", () => {
    const before = doc("Keep alpha removed beta.");
    const after = doc("Keep alpha beta.");
    const refs = referenceChanges(before, after, "new");
    const [onlyRef] = refs;
    expect(refs).toHaveLength(1);
    if (!onlyRef) throw new Error("Expected 1 reference change");
    expect(onlyRef.from).toBe(onlyRef.to);

    const host = document.createElement("div");
    document.body.append(host);
    const view = new EditorView(host, {
      state: EditorState.create({ doc: after }),
      decorations: ({ doc: current }) => referenceDecorations(current, refs),
    });
    try {
      const widget = view.dom.querySelector<HTMLElement>(
        `[data-critic-change-id="${onlyRef.item.changeId}"]`,
      );
      expect(widget).not.toBeNull();
      expect(
        findChangeIdFromElement(widget?.firstChild ?? null, view.dom),
      ).toBe(onlyRef.item.changeId);

      // Select across "alpha " through "beta" in the DOM so it spans the deletion widget.
      const range = document.createRange();
      const firstText = view.dom.firstElementChild?.firstChild;
      const lastText = view.dom.firstElementChild?.lastChild;
      expect(firstText?.nodeType).toBe(Node.TEXT_NODE);
      expect(lastText?.nodeType).toBe(Node.TEXT_NODE);
      if (!firstText || !lastText) {
        throw new Error("Expected surrounding DOM text nodes");
      }
      range.setStart(firstText, 5);
      range.setEnd(lastText, 4);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);

      const pmRange = TextSelection.create(view.state.doc, 6, 15);
      expect(
        collectSelectedReviewChangeIds({
          doc: view.state.doc,
          selection: { from: pmRange.from, to: pmRange.to, empty: false },
          referenceChanges: refs,
          domSelection: selection,
          editorDom: view.dom,
        }),
      ).toEqual([onlyRef.item.changeId]);

      // Selecting strictly after the widget must NOT pick up the deletion widget.
      const afterRange = document.createRange();
      afterRange.setStart(lastText, 1);
      afterRange.setEnd(lastText, 5);
      selection?.removeAllRanges();
      selection?.addRange(afterRange);
      expect(
        collectSelectedReviewChangeIds({
          doc: view.state.doc,
          selection: { from: onlyRef.from, to: onlyRef.from + 4, empty: false },
          referenceChanges: refs,
          domSelection: selection,
          editorDom: view.dom,
        }),
      ).toEqual([]);
    } finally {
      window.getSelection()?.removeAllRanges();
      view.destroy();
      host.remove();
    }
  });

  it("resolves a collapsed browser caret inside an empty paragraph element while ignoring widgets and NodeSelections", () => {
    const emptyMiddleDoc = schema.nodeFromJSON({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "First" }] },
        { type: "paragraph" },
        { type: "horizontalRule" },
        { type: "paragraph", content: [{ type: "text", text: "Last" }] },
      ],
    });
    const host = document.createElement("div");
    document.body.append(host);
    const widget = document.createElement("span");
    widget.setAttribute("contenteditable", "false");
    widget.textContent = "Removed";
    const view = new EditorView(host, {
      state: EditorState.create({ doc: emptyMiddleDoc }),
    });
    view.hasFocus = () => true;
    const editor = {
      view,
      get state() {
        return view.state;
      },
      isDestroyed: false,
      isEditable: true,
    } as unknown as Editor;

    try {
      const firstRange = findTextRange(view.state, "First");
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, firstRange.from, firstRange.to),
        ),
      );
      const paragraphs = [...view.dom.children].filter(
        (node) => node.tagName === "P",
      );
      const emptyParagraph = paragraphs[1];
      if (!emptyParagraph) throw new Error("Expected empty paragraph element");

      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.collapse(emptyParagraph, 0);

      const resolved = currentBrowserTextSelection(editor);
      expect(resolved).not.toBeNull();
      // First paragraph is 1 ("<p>") + 5 ("First") + 1 ("</p>") = 7; inside second <p> is 8.
      expect(resolved?.from).toBe(8);
      expect(resolved?.empty).toBe(true);
      expect(syncBrowserTextSelection(editor)).toBe(true);
      expect(view.state.selection.from).toBe(8);
      expect(syncBrowserTextSelection(editor)).toBe(false);

      // Ignore DOM selections inside non-editable reference widgets.
      view.dom.append(widget);
      const widgetText = widget.firstChild;
      if (!widgetText) throw new Error("Expected widget text");
      selection?.removeAllRanges();
      selection?.collapse(widgetText, 2);
      expect(currentBrowserTextSelection(editor)).toBeNull();
      widget.remove();

      // Preserve existing NodeSelection (e.g. clicking an image or horizontalRule).
      const hrPos =
        view.state.doc.child(0).nodeSize + view.state.doc.child(1).nodeSize;
      view.dispatch(
        view.state.tr.setSelection(NodeSelection.create(view.state.doc, hrPos)),
      );
      const lastParagraph = paragraphs[2];
      const lastText = lastParagraph?.firstChild;
      if (!lastText) throw new Error("Expected last paragraph text");
      selection?.removeAllRanges();
      selection?.collapse(lastText, 1);
      expect(currentBrowserTextSelection(editor)).toBeNull();

      // Reject non-textblock atom element ranges.
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, firstRange.from, firstRange.to),
        ),
      );
      const hrDom = [...view.dom.children].find(
        (node) => node.tagName === "HR",
      );
      if (!hrDom?.parentElement) throw new Error("Expected hr element");
      const hrIndex = [...hrDom.parentElement.childNodes].indexOf(hrDom);
      const atomRange = document.createRange();
      atomRange.setStart(hrDom.parentElement, hrIndex);
      atomRange.setEnd(hrDom.parentElement, hrIndex + 1);
      selection?.removeAllRanges();
      selection?.addRange(atomRange);
      expect(currentBrowserTextSelection(editor)).toBeNull();
    } finally {
      window.getSelection()?.removeAllRanges();
      widget.remove();
      view.destroy();
      host.remove();
    }
  });
});
