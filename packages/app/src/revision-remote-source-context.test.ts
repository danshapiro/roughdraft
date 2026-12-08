import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getSchema } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { expect, test, vi } from "vitest";
import { criticMarkdownToEditorState } from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import { editableMarkdownOptions } from "./revision-markdown";
import { parseRemoteRevision } from "./revision-remote-source";
import { RevisionSource, sameSourceContent } from "./revision-source";

function collectChangeIds(doc: ProseMirrorNode): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  doc.descendants((node) => {
    const blockId =
      node.type.name === "criticChangeBlock"
        ? node.attrs.change?.changeId
        : undefined;
    if (typeof blockId === "string" && !seen.has(blockId)) {
      seen.add(blockId);
      ids.push(blockId);
    }
    for (const mark of node.marks) {
      if (mark.type.name !== "criticChange") continue;
      const changeId = mark.attrs.changeId;
      if (typeof changeId === "string" && !seen.has(changeId)) {
        seen.add(changeId);
        ids.push(changeId);
      }
    }
  });
  return ids;
}

test("large unchanged sections retain the complete review and global Markdown context", () => {
  const fixture = readFileSync(
    resolve(process.cwd(), "../../docs/spec/fixtures/editing-review.md"),
    "utf8",
  );
  const footer = fixture.lastIndexOf("\n---\n");
  const paragraphs = Array.from(
    { length: 750 },
    (_, index) =>
      `Unchanged section ${index}. Global comments, proposals, links and endnotes must keep their meaning while these ordinary paragraphs are parsed.`,
  ).join("\n\n");
  const markdown = `${fixture.slice(0, footer)}\n\n${paragraphs}\n${fixture.slice(footer)}`;
  const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
  const expected = criticMarkdownToEditorState(
    markdown,
    editableMarkdownOptions,
  );
  const state = EditorState.create({ schema });
  const began = performance.now();
  const actual = parseRemoteRevision(markdown, state);
  console.info(
    JSON.stringify({
      severity: "info",
      event: "large-review-first-parse",
      bytes: markdown.length,
      durationMs: performance.now() - began,
    }),
  );
  expect(sameSourceContent(actual.doc, schema.nodeFromJSON(expected.doc))).toBe(
    true,
  );
  expect(actual.frontmatter).toBe(expected.frontmatter);
  expect(actual.endmatter).toBe(expected.endmatter);
  expect(actual.comments).toEqual(expected.comments);
}, 15_000);

test.each([
  '# Context\n\n---\n\nUnchanged before.\n\nA {++proposal++}{#s1}.\n\nUnchanged after.\n\n---\nsuggestions:\n  s1:\n    by: AI\n    at: "2026-11-22T12:00:00.000Z"\n',
  'Unchanged before.\n\nAn {==anchor==}{>>A comment<<}{#c1}.\n\nUnchanged after.\n\n---\ncomments:\n  c1:\n    by: user\n    at: "2026-11-22T12:00:00.000Z"\n',
])("review metadata stays outside ordinary blocks and thematic breaks", (markdown) => {
  const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
  const expected = criticMarkdownToEditorState(
    markdown,
    editableMarkdownOptions,
  );
  const actual = parseRemoteRevision(markdown, EditorState.create({ schema }));
  expect(sameSourceContent(actual.doc, schema.nodeFromJSON(expected.doc))).toBe(
    true,
  );
  expect(actual.comments).toEqual(expected.comments);
});

test("assigns distinct sequential IDs to un-ID'd CriticMarkup changes and comments across paragraphs", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
  try {
    const markdown = [
      "First paragraph {~~old1~>new1~~} and {++add2++}.",
      "Second paragraph {--del3--} with {>>comment one<<}.",
      "Third paragraph {~~old4~>new4~~} and {++add5++}.",
      "Fourth paragraph {~~old6~>new6~~} with {>>comment two<<}.",
    ].join("\n\n");
    const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
    const expected = criticMarkdownToEditorState(
      markdown,
      editableMarkdownOptions,
    );
    const actual = parseRemoteRevision(
      markdown,
      EditorState.create({ schema }),
    );

    expect(collectChangeIds(actual.doc)).toEqual([
      "s1",
      "s2",
      "s3",
      "s4",
      "s5",
      "s6",
    ]);
    expect([...actual.comments.keys()]).toEqual(["c1", "c2"]);
    expect(
      sameSourceContent(actual.doc, schema.nodeFromJSON(expected.doc)),
    ).toBe(true);
    expect(actual.comments).toEqual(expected.comments);
  } finally {
    vi.useRealTimers();
  }
});

test("continues auto-generated IDs past explicit IDs in earlier paragraphs", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
  try {
    const markdown = [
      "Paragraph one {++first++}{#s5}.",
      "Paragraph two {++after++}.",
    ].join("\n\n");
    const schema = getSchema([...createEditorExtensions(""), RevisionSource]);
    const expected = criticMarkdownToEditorState(
      markdown,
      editableMarkdownOptions,
    );
    const actual = parseRemoteRevision(
      markdown,
      EditorState.create({ schema }),
    );

    expect(collectChangeIds(actual.doc)).toEqual(["s5", "s6"]);
    expect(
      sameSourceContent(actual.doc, schema.nodeFromJSON(expected.doc)),
    ).toBe(true);
    expect(actual.comments).toEqual(expected.comments);
  } finally {
    vi.useRealTimers();
  }
});
