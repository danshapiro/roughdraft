import { getSchema } from "@tiptap/core";
import { expect, test } from "vitest";
import {
  criticMarkdownToEditorState,
  editorStateToCriticMarkdown,
} from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import {
  projectAcceptedDocument,
  suggestionPositions,
} from "./revision-projection";
import { applySuggestionDecisions } from "./review-decisions";
import { EditorState } from "@tiptap/pm/state";

const schema = getSchema(createEditorExtensions(""));
const parse = (source: string) =>
  schema.nodeFromJSON(criticMarkdownToEditorState(source).doc);
const resolve = (source: ReturnType<typeof parse>, accept: boolean) => {
  const state = EditorState.create({ doc: source });
  const tr = state.tr;
  applySuggestionDecisions(
    tr,
    suggestionPositions(source).keys(),
    accept ? "accept" : "reject",
  );
  return tr.doc.textContent;
};

test.each([
  "word{++ ++}{#s1}word.",
  "word{-- --}{#s1}word.",
  "Text{++ with pending spaces ++}{#s1}end.",
  "Text{-- with pending spaces --}{#s1}end.",
  "Text{~~ old wording ~> revised wording ~~}{#s1}end.",
])("pending whitespace remains inside its proposal through Markdown persistence: %s", (source) => {
  const original = parse(source);
  const serialized = editorStateToCriticMarkdown(original.toJSON(), new Map());
  const reopened = parse(serialized);
  expect(projectAcceptedDocument(reopened).doc.textContent).toBe(
    projectAcceptedDocument(original).doc.textContent,
  );
  expect(resolve(reopened, true)).toBe(resolve(original, true));
  expect(resolve(reopened, false)).toBe(resolve(original, false));
});
