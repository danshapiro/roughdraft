import { getSchema } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { criticMarkdownToEditorState } from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import {
  collectSelectedReviewChangeIds,
  findChangeIdFromElement,
  resolveContextMenuChangeIds,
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

  it("applies the expected precedence in resolveContextMenuChangeIds", () => {
    const pendingIds = new Set(["c1", "c2", "c3"]);

    // 1. Right-click a change outside the current selection -> targets just that clicked change.
    expect(
      resolveContextMenuChangeIds({
        clickedChangeId: "c3",
        selectedChangeIds: ["c1", "c2"],
        caretChangeIds: [],
        pendingIds,
      }),
    ).toEqual(["c3"]);

    // 2. Right-click inside a multi-change selection (on one of them or plain text between them) -> all selected.
    expect(
      resolveContextMenuChangeIds({
        clickedChangeId: "c1",
        selectedChangeIds: ["c1", "c2"],
        caretChangeIds: [],
        pendingIds,
      }),
    ).toEqual(["c1", "c2"]);
    expect(
      resolveContextMenuChangeIds({
        clickedChangeId: null,
        selectedChangeIds: ["c1", "c2"],
        caretChangeIds: [],
        pendingIds,
      }),
    ).toEqual(["c1", "c2"]);

    // 3. Right-click directly on a non-editable widget with collapsed/empty selection -> clicked change.
    expect(
      resolveContextMenuChangeIds({
        clickedChangeId: "c2",
        selectedChangeIds: [],
        caretChangeIds: [],
        pendingIds,
      }),
    ).toEqual(["c2"]);

    // 4. Fallback to caret change IDs, filtering out non-pending IDs.
    expect(
      resolveContextMenuChangeIds({
        clickedChangeId: "decided-already",
        selectedChangeIds: ["decided-already"],
        caretChangeIds: ["c2", "decided-already"],
        pendingIds,
      }),
    ).toEqual(["c2"]);
  });
});
