import { Extension, getSchema } from "@tiptap/core";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { criticMarkdownToEditorState } from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import {
  createReferenceComparison,
  referenceChangeIds,
  referenceChanges,
  referenceDecorations,
  revertReferenceChange,
  revisedPendingIds,
} from "./revision-reference";

const schema = getSchema([
  ...createEditorExtensions(""),
  Extension.create({
    name: "savedReviewDecisions",
    addGlobalAttributes: () => [
      {
        types: ["doc"],
        attributes: { kept: { default: [], rendered: false } },
      },
    ],
  }),
]);
const doc = (markdown: string) =>
  schema.nodeFromJSON(criticMarkdownToEditorState(markdown).doc);
const state = (markdown: string) => EditorState.create({ doc: doc(markdown) });

describe("reference review in the editable document", () => {
  it.each([
    "new",
    "old",
  ] as const)("renders both complete sides of a whole-block replacement on the %s file", (baseSide) => {
    const oldText =
      "The original implementation gathers all of the project files in a single pass, compares their full contents, and prepares one combined response before returning it to the caller. This final sentence must remain visible in red.";
    const newText =
      "The refactored implementation separates file discovery from content comparison, builds each result independently, and combines the completed results before returning them to the caller. This final sentence must remain visible in green.";
    const before = doc(oldText);
    const after = doc(`- ${newText}`);
    const [reference, current] =
      baseSide === "new" ? [before, after] : [after, before];
    const changes = referenceChanges(reference, current, baseSide);
    expect(
      changes.some(({ structural, from, to }) => structural && from < to),
    ).toBe(true);

    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({ doc: current }),
      decorations: ({ doc }) => referenceDecorations(doc, changes),
    });
    try {
      const renderedText = (kinds: string[]) =>
        Array.from(
          view.dom.querySelectorAll(
            kinds
              .map((kind) => `[data-critic-change-kind="${kind}"]`)
              .join(","),
          ),
          (element) => element.textContent,
        ).join("");
      expect(renderedText(["deletion", "substitution-old"])).toContain(oldText);
      expect(renderedText(["addition", "substitution-new"])).toContain(newText);
      const paragraphs = view.dom.querySelectorAll("p"); // selector-check-ignore: actual paragraph structure is under test.
      const oldParagraph = Array.from(paragraphs).find(
        (element) => element.textContent === oldText,
      );
      const listItems = view.dom.querySelectorAll("ul li"); // selector-check-ignore: actual list structure is under test.
      const newListItem = Array.from(listItems).find(
        (element) => element.textContent === newText,
      );
      expect(
        oldParagraph?.closest('[data-critic-change-kind="substitution-old"]'),
      ).toBeTruthy();
      expect(
        newListItem?.closest('[data-critic-change-kind="substitution-new"]'),
      ).toBeTruthy();
      expect(
        view.dom.querySelector('[contenteditable="false"]')?.textContent, // selector-check-ignore: opposite content must be noneditable.
      ).toContain(baseSide === "new" ? oldText : newText);
      expect(view.state.doc.textContent).toBe(
        baseSide === "new" ? newText : oldText,
      );
    } finally {
      view.destroy();
    }
  });

  it("keeps the same before and after words and changes one passage on the old file", () => {
    const old = state("Use red.\n\nUse small.");
    const next = doc("Use blue.\n\nUse large.");
    const [reverse] = referenceChanges(next, old.doc, "old");
    const [forward] = referenceChanges(old.doc, next);
    expect(reverse.pairId).toBe(forward.pairId);
    expect([reverse.item.oldText, reverse.item.newText]).toEqual([
      "red",
      "blue",
    ]);
    expect(revertReferenceChange(old, reverse)?.doc.textContent).toBe(
      "Use blue.Use small.",
    );
  });
  it("compares source links when the input files are in different folders", () => {
    const create = (markdown: string, root: string) =>
      schema.nodeFromJSON(
        criticMarkdownToEditorState(markdown, {
          resolveFileUrl: (file) => `${root}${file}`,
        }).doc,
      );
    const markdown = "Read [the notes](notes.md).\n\n![Overview](overview.png)";
    const reference = create(markdown, "/reference/");
    const current = create(markdown, "/current/");
    expect(referenceChanges(reference, current)).toEqual([]);
    expect(
      referenceChanges(
        reference,
        create(markdown.replace("notes.md", "other.md"), "/current/"),
      ),
    ).toHaveLength(1);
  });

  it("does not review the empty editor line after a final non-paragraph block", () => {
    const reference = doc("# A heading");
    const end = reference.content.size;
    const current = EditorState.create({ doc: reference }).tr.insert(
      end,
      schema.nodes.paragraph.create(),
    ).doc;
    expect(referenceChanges(reference, current)).toEqual([]);
  });

  it("cannot revert a change through a still-pending suggestion", () => {
    const reference = doc("The older wording stays.");
    const current = state("The new{++ly++}er wording stays.");
    const [change] = referenceChanges(reference, current.doc);
    expect(change.item.newText).toBe("newer");
    expect(change.overlapsSuggestion).toBe(true);
    expect(revertReferenceChange(current, change)).toBeNull();
  });

  it("will not revert a stale change over newer text at the same position", () => {
    const reference = doc("Use red.");
    const initial = state("Use tan.");
    const compare = createReferenceComparison(reference);
    const [stale] = compare(initial.doc);
    const edited = initial.apply(
      initial.tr.insertText("ivy", stale.from, stale.to),
    );
    const [fresh] = compare(edited.doc);

    expect([fresh.from, fresh.to]).toEqual([stale.from, stale.to]);
    expect(revertReferenceChange(edited, stale)).toBeNull();
    expect(revertReferenceChange(edited, fresh)?.doc.eq(reference)).toBe(true);
  });

  it("reverts one changed phrase without touching unchanged wording or other changes", () => {
    const reference = doc("The first orange is sweet. The last peach is ripe.");
    const current = state("The first lime is sweet. The last pear is ripe.");
    const changes = referenceChanges(reference, current.doc);
    expect(changes.map(({ item }) => [item.oldText, item.newText])).toEqual([
      ["orange", "lime"],
      ["peach", "pear"],
    ]);
    const next = revertReferenceChange(current, changes[0]);
    expect(next?.doc.textContent).toBe(
      "The first orange is sweet. The last pear is ripe.",
    );
  });

  it("preserves review identity when unrelated text is moved or typed", () => {
    const reference = doc(
      "Introduction stays put.\n\nWe write old guidance here.",
    );
    const original = doc(
      "Introduction stays put.\n\nWe write new guidance here.",
    );
    const unrelated = doc(
      "Added a note.\n\nIntroduction stays put.\n\nWe write new guidance here today.",
    );
    const rewritten = doc(
      "Introduction stays put.\n\nWe write revised guidance here.",
    );
    const [kept] = referenceChanges(reference, original);
    expect(
      referenceChanges(reference, unrelated).map(({ item }) => item.changeId),
    ).toContain(kept.item.changeId);
    expect(
      referenceChanges(reference, rewritten).map(({ item }) => item.changeId),
    ).not.toContain(kept.item.changeId);
  });

  it("keeps saved reference IDs while pending suggestions move editable positions", () => {
    const reference = doc("Use red.");
    const initial = doc("Use blue.");
    const withSuggestion = state("{++Please ++}{#s1}Use blue.");
    const warm = createReferenceComparison(reference);
    const [first] = warm(initial);
    // A saved Keep from the original comparison engine must still apply.
    expect(first.item.changeId).toBe("reference-5-8-3o3cwh1a9lxq");
    const [shifted] = warm(withSuggestion.doc);
    expect(shifted.item.changeId).toBe(first.item.changeId);
    expect(shifted.from).toBe(first.from + "Please ".length);
    expect(shifted.overlapsSuggestion).toBe(false);
    expect(
      revertReferenceChange(withSuggestion, shifted)?.doc.textContent,
    ).toBe("Please Use red.");
  });

  it("keeps warm comparison decisions and restore ranges correct as blocks become exact matches", () => {
    const reference = doc(
      "# Rules\n\nUse red pens.\n\nUse red pens.\n\n- Keep a spare red pen.",
    );
    const initial = state(
      "# Rules\n\nUse new pens.\n\nUse red pens.\n\n- Keep a spare blue pen.",
    );
    const warm = createReferenceComparison(reference);
    const first = warm(initial.doc);
    const edit = (value: typeof initial, text: string) => {
      const position = value.doc.child(0).nodeSize + "Use ".length + 1;
      return value.apply(value.tr.insertText(text, position, position + 3));
    };
    const changed = edit(initial, "tan");
    const exact = edit(changed, "red");
    for (const current of [changed, exact, initial]) {
      const changes = warm(current.doc);
      expect(changes).toEqual(referenceChanges(reference, current.doc));
      const blue = changes.find((change) => change.item.newText === "blue");
      expect(blue?.item.changeId).toBe(first.at(-1)?.item.changeId);
      expect(
        blue && revertReferenceChange(current, blue)?.doc.textContent,
      ).toContain("Keep a spare red pen.");
    }
  });

  it("restores a deleted list item at the original position without changing its neighbors", () => {
    const reference = doc("- Keep first\n- Remove middle\n- Keep last");
    const current = state("- Keep first\n- Keep last");
    const [change] = referenceChanges(reference, current.doc);
    expect(change.item.oldText).toBe("Remove middle");
    expect(change.item.kind).toBe("deletion");
    const next = revertReferenceChange(current, change);
    expect(next?.doc.eq(reference)).toBe(true);
  });

  it("restores the prior formatting of a phrase", () => {
    const reference = doc("Keep the **bold** name in the sentence.");
    const current = state("Keep the *bold* name in the sentence.");
    const [change] = referenceChanges(reference, current.doc);
    expect(change.item.oldText).toContain("bold");
    expect(revertReferenceChange(current, change)?.doc.eq(reference)).toBe(
      true,
    );
  });

  it("ignores unkept suggestions and preserves suggestions adjacent to a reverted difference", () => {
    const reference = doc("Use old wording and keep this suffix.");
    const current = state(
      "Use new{++er++} wording and {--keep--} this suffix.",
    );
    const changes = referenceChanges(reference, current.doc);
    expect(changes.map(({ item }) => [item.oldText, item.newText])).toEqual([
      ["old", "new"],
    ]);
    const next = revertReferenceChange(current, changes[0]);
    expect(next?.doc.textContent).toBe(
      "Use older wording and keep this suffix.",
    );
    const pending = (value: typeof reference) => {
      const marks = [];
      value.descendants((node) => {
        for (const mark of node.marks) {
          if (mark.type.name === "criticChange")
            marks.push([node.text, mark.attrs]);
        }
      });
      return marks;
    };
    expect(next && pending(next.doc)).toEqual(pending(current.doc));
  });
});

describe("direct edits near pending comparison passages", () => {
  function pendingAfter(reference: string, tr: Transaction) {
    const original = doc(reference);
    const previous = referenceChanges(original, tr.before);
    const changes = referenceChanges(original, tr.doc);
    const pending = revisedPendingIds(previous, changes, []);
    return changes
      .flatMap((change) => change.parts ?? [change])
      .filter(({ item }) => pending.has(item.changeId))
      .map(({ item }) => [item.oldText, item.newText]);
  }

  it("respects a saved decision from a comparison that combined the proposal with its neighbor", () => {
    const fixed = doc("Start.\n\nEnd.");
    const original = doc("Start.\n\nProposed paragraph.\n\nEnd.");
    const current = state("Start.\n\nProposed paragraph.\n\nFinish.");
    const [legacy] = referenceChanges(fixed, current.doc);
    const kept = current.tr.setDocAttribute("kept", [legacy.item.changeId]).doc;
    const changes = createReferenceComparison(fixed, "new", original)(kept);
    expect(changes.map((change) => change.item.changeId)).toEqual([
      legacy.item.changeId,
    ]);
  });

  it.each([
    "new",
    "old",
  ] as const)("marks the revised proposal when its word now matches its neighbor on the %s side", (base) => {
    const fixed = doc("They had enough.");
    const proposed = doc("They almost had enough.");
    const current = state("They had had enough.");
    const [insertion] = createReferenceComparison(
      fixed,
      base,
      proposed,
    )(current.doc);
    expect(insertion.from).toBe(6);
    expect(revertReferenceChange(current, insertion)?.doc.textContent).toBe(
      fixed.textContent,
    );
  });

  it("keeps the proposed deletion pending when the preceding space goes with the replacement", () => {
    const current = state("Start blue end.");
    expect(pendingAfter("Start red end.", current.tr.delete(6, 11))).toEqual([
      ["red", ""],
    ]);
  });

  it("keeps the proposed deletion pending after removing the spare space in a second edit", () => {
    const initial = state("Start blue end.");
    const current = initial.apply(initial.tr.delete(7, 11));
    expect(pendingAfter("Start red end.", current.tr.delete(6, 7))).toEqual([
      ["red", ""],
    ]);
  });

  it("keeps the original paragraph reviewable after clearing its replacement and joining the empty paragraph", () => {
    const initial = state(
      "First.\n\nCompletely different words here.\n\nLast.",
    );
    const from = initial.doc.child(0).nodeSize;
    const current = initial.apply(
      initial.tr.delete(from + 1, from + 1 + initial.doc.child(1).content.size),
    );
    expect(
      pendingAfter(
        "First.\n\nOld paragraph.\n\nLast.",
        current.tr.delete(from - 1, from + 1),
      ),
    ).toEqual([["Old paragraph.", ""]]);
  });

  it("keeps a deletion reviewable when the next word is rewritten", () => {
    const current = state("Use markers.");
    expect(
      pendingAfter("Use red markers.", current.tr.insertText("pens", 5, 12)),
    ).toEqual([["red markers", "pens"]]);
  });

  const paint = "Choose red or tan paint for the outside of the building.";

  it("keeps edits to the connecting word inside a pending group in review", () => {
    const current = state(
      "Choose sky or sea paint for the outside of the building.",
    );
    expect(pendingAfter(paint, current.tr.insertText("and", 12, 14))).toEqual([
      ["red", "sky"],
      ["or", "and"],
      ["tan", "sea"],
    ]);
  });

  it("keeps a separate paste after a pending insertion out of review", () => {
    const current = state("Start blue end.");
    expect(
      pendingAfter("Start end.", current.tr.insertText("end, then ", 12)),
    ).toEqual([["", "blue"]]);
  });

  it("keeps only the original pending word in review when a nearby edit creates a group", () => {
    const current = state(
      "Choose sky or tan paint for the outside of the building.",
    );
    expect(pendingAfter(paint, current.tr.insertText("sea", 15, 18))).toEqual([
      ["red", "sky"],
    ]);
  });

  function simulateEditAndRevert(
    fixedMarkdown: string,
    proposedMarkdown: string,
    editedMarkdown: string,
    base: "new" | "old" = "new",
  ) {
    const fixed = doc(fixedMarkdown);
    const proposed = doc(proposedMarkdown);
    const edited = doc(editedMarkdown);
    const compare = createReferenceComparison(fixed, base, proposed);
    const oldChanges = compare(proposed);
    const oldIds = new Set(oldChanges.flatMap(referenceChangeIds));
    const afterChanges = compare(edited);
    const revised = revisedPendingIds(oldChanges, afterChanges, []);
    const autoKept = new Set<string>();
    for (const change of afterChanges) {
      for (const id of referenceChangeIds(change)) {
        if (!oldIds.has(id) && !revised.has(id)) autoKept.add(id);
      }
    }
    const editedWithKept = EditorState.create({
      doc: edited,
    }).tr.setDocAttribute("kept", [...autoKept]).doc;
    const reopened = createReferenceComparison(
      fixed,
      base,
      proposed,
    )(editedWithKept);
    const pending = reopened.filter(
      (change) => !autoKept.has(change.item.changeId),
    );
    expect(pending).toHaveLength(1);
    const reverted = revertReferenceChange(
      EditorState.create({ doc: editedWithKept }),
      pending[0],
    );
    const afterRevert = reverted
      ? createReferenceComparison(
          fixed,
          base,
          proposed,
        )(reverted.doc).filter((change) => !autoKept.has(change.item.changeId))
      : undefined;
    return { pending, autoKept, reverted, afterRevert };
  }

  it.each([
    "new",
    "old",
  ] as const)("does not duplicate an adjacent bolded word when reverting an insertion on the %s side", (base) => {
    const { pending, reverted, afterRevert } = simulateEditAndRevert(
      "We have enough.",
      "We almost have enough.",
      "We almost **have** enough.",
      base,
    );
    expect(pending[0].item[base === "new" ? "newText" : "oldText"]).toBe(
      "almost",
    );
    expect(reverted?.doc.content.eq(doc("We **have** enough.").content)).toBe(
      true,
    );
    expect(afterRevert).toEqual([]);
  });

  it("does not duplicate an adjacent replaced word when reverting an insertion", () => {
    const { reverted, afterRevert } = simulateEditAndRevert(
      "We have enough.",
      "We almost have enough.",
      "We almost had enough.",
    );
    expect(reverted?.doc.textContent).toBe("We had enough.");
    expect(afterRevert).toEqual([]);
  });

  it("does not duplicate a preceding edited word when reverting an insertion", () => {
    const { reverted, afterRevert } = simulateEditAndRevert(
      "We have enough.",
      "We almost have enough.",
      "They almost have enough.",
    );
    expect(reverted?.doc.textContent).toBe("They have enough.");
    expect(afterRevert).toEqual([]);
  });

  it("keeps bolding adjacent to a deletion independent when reverting the deletion", () => {
    const { reverted, afterRevert } = simulateEditAndRevert(
      "We almost have enough.",
      "We have enough.",
      "We **have** enough.",
    );
    expect(
      reverted?.doc.content.eq(doc("We almost **have** enough.").content),
    ).toBe(true);
    expect(afterRevert).toEqual([]);
  });

  it("keeps bolding before a deletion independent when reverting the deletion", () => {
    const { reverted, afterRevert } = simulateEditAndRevert(
      "We have almost.",
      "We have.",
      "We **have**.",
    );
    expect(reverted?.doc.content.eq(doc("We **have** almost.").content)).toBe(
      true,
    );
    expect(afterRevert).toEqual([]);
  });

  it("keeps independent edits on both sides of a deletion separate when reverting the deletion", () => {
    const { reverted, afterRevert } = simulateEditAndRevert(
      "We almost have enough.",
      "We have enough.",
      "They **have** enough.",
    );
    expect(
      reverted?.doc.content.eq(doc("They almost **have** enough.").content),
    ).toBe(true);
    expect(afterRevert).toEqual([]);
  });

  it("keeps edits to the proposed word itself pending instead of auto-keeping", () => {
    const fixed = doc("We have enough.");
    const proposed = doc("We almost have enough.");
    const edited = doc("We nearly have enough.");
    const compare = createReferenceComparison(fixed, "new", proposed);
    const oldChanges = compare(proposed);
    const afterChanges = compare(edited);
    const revised = revisedPendingIds(oldChanges, afterChanges, []);
    expect(revised.has(afterChanges[0].item.changeId)).toBe(true);
    const reverted = revertReferenceChange(
      EditorState.create({ doc: edited }),
      afterChanges[0],
    );
    expect(reverted?.doc.textContent).toBe("We have enough.");
  });

  it("preserves independent block formatting on a neighboring paragraph when reverting a proposed paragraph", () => {
    const { reverted, afterRevert } = simulateEditAndRevert(
      "Start.\n\nEnd.",
      "Start.\n\nProposed paragraph.\n\nEnd.",
      "Start.\n\nProposed paragraph.\n\n# End.",
    );
    expect(reverted?.doc.content.eq(doc("Start.\n\n# End.").content)).toBe(
      true,
    );
    expect(afterRevert).toEqual([]);
  });

  it("preserves independent block formatting even when another sibling paragraph is added", () => {
    const { reverted, afterRevert } = simulateEditAndRevert(
      "Start.\n\nEnd.",
      "Start.\n\nProposed paragraph.\n\nEnd.",
      "Start.\n\nProposed paragraph.\n\n# End.\n\nExtra.",
    );
    expect(
      reverted?.doc.content.eq(doc("Start.\n\n# End.\n\nExtra.").content),
    ).toBe(true);
    expect(afterRevert).toEqual([]);
  });

  it("preserves a heading-level reformat even when another sibling paragraph is added", () => {
    const { reverted, afterRevert } = simulateEditAndRevert(
      "Start.\n\n## End.",
      "Start.\n\nProposed paragraph.\n\n## End.",
      "Start.\n\nProposed paragraph.\n\n# End.\n\nExtra.",
    );
    expect(
      reverted?.doc.content.eq(doc("Start.\n\n# End.\n\nExtra.").content),
    ).toBe(true);
    expect(afterRevert).toEqual([]);
  });

  it("keeps a revised insertion independent from a subsequent edit to the following word", () => {
    const fixed = doc("Start end.");
    const proposed = doc("Start ABC end.");
    const compare = createReferenceComparison(fixed, "new", proposed);
    const initial = compare(proposed);
    const step1Doc = doc("Start AX end.");
    const step1Changes = compare(step1Doc);
    const kept1 = new Set<string>();
    const revised1 = revisedPendingIds(initial, step1Changes, []);
    const initialIds = new Set(initial.flatMap(referenceChangeIds));
    for (const change of step1Changes) {
      for (const id of referenceChangeIds(change)) {
        if (!initialIds.has(id) && !revised1.has(id)) kept1.add(id);
      }
    }
    const step2Doc = doc("Start AX finish.");
    const step2Changes = compare(step2Doc);
    const step1Ids = new Set(step1Changes.flatMap(referenceChangeIds));
    const revised2 = revisedPendingIds(step1Changes, step2Changes, [...kept1]);
    const kept2 = new Set(kept1);
    for (const change of step2Changes) {
      for (const id of referenceChangeIds(change)) {
        if (!step1Ids.has(id) && !revised2.has(id)) kept2.add(id);
      }
    }
    const reopened = EditorState.create({
      doc: step2Doc,
    }).tr.setDocAttribute("kept", [...kept2]).doc;
    const reopenedChanges = createReferenceComparison(
      fixed,
      "new",
      proposed,
    )(reopened);
    const pending = reopenedChanges.filter(
      (change) => !kept2.has(change.item.changeId),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0].item.newText).toBe("AX");
    const reverted = revertReferenceChange(
      EditorState.create({ doc: reopened }),
      pending[0],
    );
    expect(reverted?.doc.textContent).toBe("Start finish.");
    const afterRevert = reverted
      ? createReferenceComparison(
          fixed,
          "new",
          proposed,
        )(reverted.doc).filter((change) => !kept2.has(change.item.changeId))
      : undefined;
    expect(afterRevert).toEqual([]);
  });

  it("keeps a revised insertion independent from a subsequent edit to the preceding word", () => {
    const fixed = doc("Start end.");
    const proposed = doc("Start ABC end.");
    const compare = createReferenceComparison(fixed, "new", proposed);
    const initial = compare(proposed);
    const step1Doc = doc("Start AX end.");
    const step1Changes = compare(step1Doc);
    const kept1 = new Set<string>();
    const revised1 = revisedPendingIds(initial, step1Changes, []);
    const initialIds = new Set(initial.flatMap(referenceChangeIds));
    for (const change of step1Changes) {
      for (const id of referenceChangeIds(change)) {
        if (!initialIds.has(id) && !revised1.has(id)) kept1.add(id);
      }
    }
    const step2Doc = doc("Begin AX end.");
    const step2Changes = compare(step2Doc);
    const step1Ids = new Set(step1Changes.flatMap(referenceChangeIds));
    const revised2 = revisedPendingIds(step1Changes, step2Changes, [...kept1]);
    const kept2 = new Set(kept1);
    for (const change of step2Changes) {
      for (const id of referenceChangeIds(change)) {
        if (!step1Ids.has(id) && !revised2.has(id)) kept2.add(id);
      }
    }
    const reopened = EditorState.create({
      doc: step2Doc,
    }).tr.setDocAttribute("kept", [...kept2]).doc;
    const reopenedChanges = createReferenceComparison(
      fixed,
      "new",
      proposed,
    )(reopened);
    const pending = reopenedChanges.filter(
      (change) => !kept2.has(change.item.changeId),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0].item.newText).toBe("AX");
    const reverted = revertReferenceChange(
      EditorState.create({ doc: reopened }),
      pending[0],
    );
    expect(reverted?.doc.textContent).toBe("Begin end.");
    const afterRevert = reverted
      ? createReferenceComparison(
          fixed,
          "new",
          proposed,
        )(reverted.doc).filter((change) => !kept2.has(change.item.changeId))
      : undefined;
    expect(afterRevert).toEqual([]);
  });
});
