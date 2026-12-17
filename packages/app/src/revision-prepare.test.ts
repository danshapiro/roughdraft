import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getSchema } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { expect, test } from "vitest";
import { criticMarkdownToEditorState } from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import {
  cleanRevisionSourceMarkdown,
  editableMarkdownOptions,
} from "./revision-markdown";
import { prepareRevisionDraft } from "./revision-prepare";
import type { RevisionDraft } from "./revision-session";
import { RevisionSource } from "./revision-source";

const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
test("detached preparation projects the complete annotated candidate without reflecting it into newer editor input", () => {
  const fixture = readFileSync(
    resolve(process.cwd(), "../../docs/spec/fixtures/editing-review.md"),
    "utf8",
  );
  const parsed = criticMarkdownToEditorState(fixture, editableMarkdownOptions);
  const original = schema.nodeFromJSON(parsed.doc);
  const live = EditorState.create({
    doc: original,
    selection: TextSelection.create(original, 2),
  });
  const tr = live.tr.insertText("Buffered newer typing ", 2);
  tr.setSelection(TextSelection.create(tr.doc, 5));
  const newer = live.apply(tr);
  const candidate: RevisionDraft = {
    markdown: fixture.replace("planting schedule", "candidate schedule"),
    decisions: {},
    reviewComments: [...parsed.comments.values()].map((comment) => ({
      ...comment,
      changeId: "document",
    })),
    reviewed: [],
  };
  const before = structuredClone(candidate);
  const liveDoc = newer.doc;
  const selection = newer.selection.toJSON();
  const prepared = prepareRevisionDraft(candidate, newer);
  expect(prepared?.markdown).toBe(candidate.markdown);
  expect(prepared?.cleanMarkdown).toBe(
    cleanRevisionSourceMarkdown(candidate.markdown),
  );
  expect(prepared?.cleanMarkdown).toContain("candidate schedule");
  expect(prepared?.cleanMarkdown).not.toContain("Buffered newer typing");
  expect(prepared?.reviewComments).toEqual(candidate.reviewComments);
  expect(candidate).toEqual(before);
  expect(newer.doc).toBe(liveDoc);
  expect(newer.selection.toJSON()).toEqual(selection);
});

test("detached preparation recomputes the candidate projection and retains metadata and source link bytes", () => {
  const markdown =
    '---\r\ntitle: Exact\r\n---\r\n\r\nAn {~~old~>new~~}{#s1} [image guide](./linked%20document.md).\r\n\r\n---\r\nsuggestions:\r\n  s1:\r\n    by: AI\r\n    at: "2026-11-26T12:00:00.000Z"\r\n';
  const parsed = criticMarkdownToEditorState(markdown, editableMarkdownOptions);
  const state = EditorState.create({ doc: schema.nodeFromJSON(parsed.doc) });
  const prepared = prepareRevisionDraft(
    {
      markdown,
      cleanMarkdown: "Incorrect earlier projection",
      decisions: {},
      reviewComments: [],
    },
    state,
  );
  expect(prepared?.cleanMarkdown).toBe(cleanRevisionSourceMarkdown(markdown));
  expect(prepared?.cleanMarkdown).toContain("title: Exact");
  expect(prepared?.cleanMarkdown).toContain(
    "[image guide](./linked%20document.md)",
  );
  expect(prepared?.cleanMarkdown).not.toContain("{~~");
});

test("disk-only preparation derives code-comment metadata from its immutable source", () => {
  const markdown =
    '# Comment Review\n\nThis paragraph has {==target text==}{>>Needs detail<<}{#c1}.\n\n```js\n{==  const value = 1;\n\n==}{>><<}{#c3}\n```\n\n---\ncomments:\n  c1:\n    by: user\n    at: "2026-04-23T18:00:00.000Z"\n  c3:\n    by: user\n    at: "2026-04-23T18:00:00.000Z"\n    codeAnchorEncoding: backslash\n    body: Keep the blank line.\n';
  const state = EditorState.create({ schema });
  const candidate: RevisionDraft = {
    markdown,
    decisions: {},
    reviewComments: [],
  };
  const before = structuredClone(candidate);
  const prepared = prepareRevisionDraft(candidate, state, {
    useSourceComments: true,
  });
  expect(prepared?.cleanMarkdown).toBe(cleanRevisionSourceMarkdown(markdown));
  expect(prepared?.cleanMarkdown).toContain("  const value = 1;\n\n");
  expect(prepared?.cleanMarkdown).not.toContain("Keep the blank line.");
  expect(prepared?.reviewComments).toEqual([]);
  expect(candidate).toEqual(before);
  expect(state.doc.textContent).toBe("");
});

test("detached preparation preserves cleanBaseline block-separator spelling during simultaneous merges", () => {
  const localMarkdown =
    "# Heading\n![Diagram](diagram.png)\n\nFirst edited paragraph.\n\nSecond paragraph.\n";
  const localClean =
    "# Heading\n\n![Diagram](diagram.png)\n\nFirst edited paragraph.\n\nSecond paragraph.\n";
  const mergedMarkdown =
    "# Heading\n![Diagram](diagram.png)\n\nFirst edited paragraph.\n\nSecond paragraph updated by agent.\n";
  const parsed = criticMarkdownToEditorState(
    localMarkdown,
    editableMarkdownOptions,
  );
  const state = EditorState.create({ doc: schema.nodeFromJSON(parsed.doc) });

  const prepared = prepareRevisionDraft(
    {
      markdown: mergedMarkdown,
      decisions: {},
      reviewComments: [],
    },
    state,
    {
      beforeReflection: true,
      cleanBaseline: { markdown: localMarkdown, cleanMarkdown: localClean },
    },
  );

  expect(prepared?.cleanMarkdown).toBe(
    "# Heading\n\n![Diagram](diagram.png)\n\nFirst edited paragraph.\n\nSecond paragraph updated by agent.\n",
  );
});
