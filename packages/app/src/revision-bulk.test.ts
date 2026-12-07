import { Extension, getSchema } from "@tiptap/core";
import { history, undo } from "@tiptap/pm/history";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { criticMarkdownToEditorState } from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import { decideSelectedReviewChanges } from "./revision-bulk";
import { reopenReviewedChange, reviewedChanges } from "./revision-history";
import { referenceChanges } from "./revision-reference";
import { createReviewStatePlugin, reviewState } from "./revision-review-state";

const schema = getSchema([
  ...createEditorExtensions(""),
  Extension.create({
    name: "bulkSelectionTestAttrs",
    addGlobalAttributes: () => [
      {
        types: ["doc"],
        attributes: {
          kept: { default: [] },
          materializedReferences: { default: [] },
          reviewed: { default: [] },
        },
      },
    ],
    addProseMirrorPlugins: () => [createReviewStatePlugin()],
  }),
]);

const doc = (markdown: string) =>
  schema.nodeFromJSON(criticMarkdownToEditorState(markdown).doc);

describe("decideSelectedReviewChanges", () => {
  it("accepts and rejects a selected subset of reference changes while leaving unselected changes pending (base=new)", () => {
    const before = doc(
      "First old wording.\n\nSecond old phrase.\n\nThird old line.",
    );
    const after = doc(
      "First new wording.\n\nSecond new phrase.\n\nThird new line.",
    );
    const refs = referenceChanges(before, after, "new");
    const [firstRef, secondRef, thirdRef] = refs;
    expect(refs).toHaveLength(3);
    if (!firstRef || !secondRef || !thirdRef) {
      throw new Error("Expected 3 reference changes");
    }

    const state = EditorState.create({ doc: after });
    const selected = new Set([firstRef.item.changeId, thirdRef.item.changeId]);

    const acceptedTr = decideSelectedReviewChanges(
      state,
      before,
      "new",
      "accept",
      selected,
      true,
      refs,
    );
    const acceptedState = state.apply(acceptedTr);
    expect(acceptedState.doc.textContent).toBe(
      "First new wording.Second new phrase.Third new line.",
    );
    expect(new Set(reviewState(acceptedState.doc).kept)).toEqual(
      new Set([firstRef.item.changeId, thirdRef.item.changeId]),
    );
    const remainingAfterAccept = referenceChanges(
      before,
      acceptedState.doc,
      "new",
    ).filter(
      (change) =>
        !(reviewState(acceptedState.doc).kept ?? []).includes(
          change.item.changeId,
        ),
    );
    expect(remainingAfterAccept).toHaveLength(1);
    expect(remainingAfterAccept[0]?.item.changeId).toBe(
      secondRef.item.changeId,
    );
    expect(reviewedChanges(acceptedState.doc)).toHaveLength(2);

    const rejectedTr = decideSelectedReviewChanges(
      state,
      before,
      "new",
      "reject",
      selected,
      true,
      refs,
    );
    const rejectedState = state.apply(rejectedTr);
    expect(rejectedState.doc.textContent).toBe(
      "First old wording.Second new phrase.Third old line.",
    );
    const remainingAfterReject = referenceChanges(
      before,
      rejectedState.doc,
      "new",
    );
    expect(remainingAfterReject).toHaveLength(1);
    expect(remainingAfterReject[0]?.item.oldText).toBe("old");
    expect(remainingAfterReject[0]?.item.newText).toBe("new");

    // History entries can reopen the reverted first change cleanly.
    const historyEntries = reviewedChanges(rejectedState.doc);
    expect(historyEntries).toHaveLength(2);
    const firstEntry = historyEntries[0];
    if (!firstEntry) throw new Error("Expected first history entry");
    const reopenTr = reopenReviewedChange(rejectedState, firstEntry.id);
    expect(reopenTr).not.toBeNull();
    if (!reopenTr) throw new Error("Expected reopen transaction");
    expect(rejectedState.apply(reopenTr).doc.textContent).toBe(
      "First new wording.Second new phrase.Third old line.",
    );
  });

  it("supports base=old reference subsets", () => {
    const before = doc("Alpha old.\n\nBeta old.\n\nGamma old.");
    const after = doc("Alpha new.\n\nBeta new.\n\nGamma new.");
    const refs = referenceChanges(after, before, "old");
    const [firstRef, secondRef] = refs;
    expect(refs).toHaveLength(3);
    if (!firstRef || !secondRef) {
      throw new Error("Expected 3 reference changes");
    }

    const state = EditorState.create({ doc: before });
    const selected = new Set([firstRef.item.changeId, secondRef.item.changeId]);

    const acceptedState = state.apply(
      decideSelectedReviewChanges(
        state,
        after,
        "old",
        "accept",
        selected,
        true,
        refs,
      ),
    );
    expect(acceptedState.doc.textContent).toBe("Alpha new.Beta new.Gamma old.");
    expect(referenceChanges(after, acceptedState.doc, "old")).toHaveLength(1);
  });

  it("decides mixed native suggestions and reference changes atomically and undoes in one step", () => {
    const fullBefore = doc(
      "Alpha old.\n\nMiddle steady drop line.\n\nOmega old.",
    );
    const fullAfter = doc(
      "Alpha new.\n\nMiddle {++extra ++}{#s1}steady {--drop --}{#s2}line.\n\nOmega new.",
    );
    const fullRefs = referenceChanges(fullBefore, fullAfter, "new");
    const [firstFullRef] = fullRefs;
    expect(fullRefs).toHaveLength(2);
    if (!firstFullRef) throw new Error("Expected 2 reference changes");

    const fullState = EditorState.create({
      doc: fullAfter,
      plugins: [history(), createReviewStatePlugin()],
    });

    const selected = new Set([firstFullRef.item.changeId, "s1"]);
    const rejectTr = decideSelectedReviewChanges(
      fullState,
      fullBefore,
      "new",
      "reject",
      selected,
      true,
      fullRefs,
    );
    const rejected = fullState.apply(rejectTr);
    expect(rejected.doc.textContent).toBe(
      "Alpha old.Middle steady drop line.Omega new.",
    );
    // s2 and fullRefs[1] remain pending.
    let remainingS2 = false;
    rejected.doc.descendants((node) => {
      if (node.marks.some((mark) => mark.attrs.changeId === "s2")) {
        remainingS2 = true;
      }
    });
    expect(remainingS2).toBe(true);
    expect(referenceChanges(fullBefore, rejected.doc, "new")).toHaveLength(1);

    // Single undo restores both Alpha new and s1.
    let undoneState = rejected;
    expect(
      undo(rejected, (tr) => {
        undoneState = rejected.apply(tr);
      }),
    ).toBe(true);
    expect(undoneState.doc.content.eq(fullAfter.content)).toBe(true);
    expect(reviewedChanges(undoneState.doc)).toEqual([]);
  });
});
