import { getSchema } from "@tiptap/core";
import { closeHistory, history, redo, undo } from "@tiptap/pm/history";
import { EditorState } from "@tiptap/pm/state";
import { expect, test } from "vitest";
import { criticMarkdownToEditorState } from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import { applySuggestionDecisions } from "./review-decisions";
import { RevisionDecisionSpelling } from "./revision-decision-spelling";
import { RevisionSource } from "./revision-source";

test("a fresh decision tracker preserves exact source restored by real history Undo and Redo", () => {
  const prefix = "# Exact source\n\n";
  const proposal =
    "{~~\nOld paragraph.\n\n## Old heading\n\n* Old item.\n~>\nNew paragraph.\n\n## New heading\n\n* New item.\n~~}{#s24}";
  const source = `${prefix}${proposal}\n\n__Untouched bold__.\n`;
  const chosen = "New paragraph.\n\n## New heading\n\n* New item.";
  const accepted = `${prefix}${chosen}\n\n__Untouched bold__.\n`;
  const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
  const parsed = criticMarkdownToEditorState(source);
  let state = EditorState.create({
    doc: schema.nodeFromJSON({
      ...parsed.doc,
      attrs: {
        ...parsed.doc.attrs,
        sourceMetadata: {
          markdown: source,
          sourceSpelling: source,
          frontmatter: null,
          endmatter: null,
        },
      },
    }),
    plugins: [history()],
  });
  let markdown = source;
  const existingClean =
    "# Exact source\nOld paragraph.\n## Old heading\n- Old item.\n\n**Untouched bold**.\n";
  const spelling = new RevisionDecisionSpelling();
  const ids = ["s24"];
  const privateIds = new Set<string>();
  for (const id of ids) {
    const prepared = spelling.begin(
      markdown,
      state,
      [id],
      "accept",
      parsed.comments,
      privateIds,
      existingClean,
    );
    if (!prepared)
      throw new Error(`Could not prepare the real source decision ${id}`);
    state = state.apply(
      closeHistory(
        state.tr.setDocAttribute("sourceMetadata", {
          ...state.doc.attrs.sourceMetadata,
          markdown,
          sourceSpelling: markdown,
          decisionCleanSpelling: prepared.before.cleanMarkdown,
        }),
      ).setMeta("addToHistory", false),
    );
    const transaction = state.tr;
    expect(applySuggestionDecisions(transaction, [id], "accept")).toBe(true);
    const completed = spelling.complete(
      prepared,
      transaction.doc,
      state,
      parsed.comments,
      privateIds,
    );
    if (!completed)
      throw new Error(`Could not prove the real source decision ${id}`);
    markdown = completed.markdown;
    state = state.apply(
      closeHistory(
        transaction.setDocAttribute("sourceMetadata", {
          ...state.doc.attrs.sourceMetadata,
          markdown,
          sourceSpelling: markdown,
          decisionCleanSpelling: completed.cleanMarkdown,
        }),
      ),
    );
  }
  expect(markdown).toBe(accepted);
  for (const _id of ids)
    expect(
      undo(state, (transaction) => {
        state = state.apply(transaction);
      }),
    ).toBe(true);
  const restored = new RevisionDecisionSpelling().restore(
    state.doc.attrs.sourceMetadata.sourceSpelling,
    state,
    parsed.comments,
    privateIds,
    state.doc.attrs.sourceMetadata.decisionCleanSpelling,
  );
  expect(restored?.markdown).toBe(source);
  expect(restored?.cleanMarkdown).toBe(existingClean);
  for (const _id of ids)
    expect(
      redo(state, (transaction) => {
        state = state.apply(transaction);
      }),
    ).toBe(true);
  const reapplied = new RevisionDecisionSpelling().restore(
    state.doc.attrs.sourceMetadata.sourceSpelling,
    state,
    parsed.comments,
    privateIds,
    state.doc.attrs.sourceMetadata.decisionCleanSpelling,
  );
  expect(reapplied?.markdown).toBe(accepted);
  expect(reapplied?.cleanMarkdown).toBe(accepted);
});

test("restored decision source cannot replace changed document metadata", () => {
  const source =
    "---\ncustom: original\n---\n\n# Metadata\n\n{++Proposed.++}{#s24}\n";
  const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
  const parsed = criticMarkdownToEditorState(source);
  let state = EditorState.create({
    doc: schema.nodeFromJSON({
      ...parsed.doc,
      attrs: {
        ...parsed.doc.attrs,
        sourceMetadata: {
          markdown: source,
          sourceSpelling: source,
          frontmatter: parsed.frontmatter,
          endmatter: parsed.endmatter,
        },
      },
    }),
  });
  const spelling = new RevisionDecisionSpelling();
  expect(
    spelling.begin(
      source,
      state,
      ["s24"],
      "accept",
      parsed.comments,
      new Set(),
    ),
  ).not.toBeNull();
  let at = -1;
  state.doc.descendants((node, position) => {
    if (node.isText && node.text?.includes("custom: original"))
      at = position + node.text.indexOf("original");
  });
  expect(at).toBeGreaterThan(0);
  state = state.apply(
    state.tr.insertText("changed", at, at + "original".length),
  );
  expect(
    spelling.restore(source, state, parsed.comments, new Set()),
  ).toBeNull();
});

test.each([
  "cached",
  "fresh",
] as const)("%s decision restoration preserves the current represented comment body and author", (cache) => {
  const source =
    '# Comment history\n\nKeep {++new++}{#s24} text.\n\nA {==source anchor==}{>>Earlier feedback<<}{id="c1" by="AI" at="2026-11-19T05:13:01.272Z"}.\n';
  const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
  const parsed = criticMarkdownToEditorState(source);
  let state = EditorState.create({
    doc: schema.nodeFromJSON({
      ...parsed.doc,
      attrs: {
        ...parsed.doc.attrs,
        sourceMetadata: {
          markdown: source,
          sourceSpelling: source,
          frontmatter: parsed.frontmatter,
          endmatter: parsed.endmatter,
        },
      },
    }),
  });
  const spelling = new RevisionDecisionSpelling();
  const prepared = spelling.begin(
    source,
    state,
    ["s24"],
    "accept",
    parsed.comments,
    new Set(),
  );
  if (!prepared)
    throw new Error("The real native decision could not be prepared");
  const transaction = state.tr;
  expect(applySuggestionDecisions(transaction, ["s24"], "accept")).toBe(true);
  const completed = spelling.complete(
    prepared,
    transaction.doc,
    state,
    parsed.comments,
    new Set(),
  );
  if (!completed)
    throw new Error("The real native decision could not be completed");
  state = state.apply(transaction);
  const original = parsed.comments.get("c1");
  if (!original) throw new Error("The source comment was not parsed");
  const current = new Map(parsed.comments);
  current.set("c1", {
    ...original,
    content: "Latest feedback",
    authorType: "user",
    authorId: "Dan Review",
  });
  const restored = (
    cache === "cached" ? spelling : new RevisionDecisionSpelling()
  ).restore(completed.markdown, state, current, new Set());
  const expected = source
    .replace("{++new++}{#s24}", "new")
    .replace("Earlier feedback", "Latest feedback")
    .replace('by="AI"', 'by="Dan Review"');
  expect(restored?.markdown).toBe(expected);
  const represented = criticMarkdownToEditorState(
    restored?.markdown ?? "",
  ).comments.get("c1");
  expect(represented).toEqual(
    expect.objectContaining({
      content: "Latest feedback",
      authorType: "user",
      authorId: "Dan Review",
    }),
  );
});

test.each([
  "",
  "\n",
  "\r\n",
  "\r\n\r\n\r\n",
])("removing the last review metadata preserves the saved file ending %j", (ending) => {
  const source =
    "First {++new ++}{#s1}word.\r\n\r\nLast line.\r\n\r\n---\r\nsuggestions:\r\n  s1:\r\n    by: AI\r\n    at: 2026-11-19T05:13:01.272Z\r\n";
  const clean = `First word.\r\n\r\nLast line.${ending}`;
  const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
  const parsed = criticMarkdownToEditorState(source);
  const state = EditorState.create({ doc: schema.nodeFromJSON(parsed.doc) });
  const prepared = new RevisionDecisionSpelling().begin(
    source,
    state,
    ["s1"],
    "accept",
    parsed.comments,
    new Set(),
    clean,
  );
  expect(prepared?.after.markdown).toBe(
    clean.replace("First word.", "First new word."),
  );
  expect(prepared?.after.cleanMarkdown).toBe(prepared?.after.markdown);
});
