import type { Editor } from "@tiptap/core";
import { act, StrictMode, useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComparisonReviewData } from "./comparison-types";
import { RevisionEditor } from "./RevisionEditor";
import {
  projectAcceptedDocument,
  suggestionPositions,
} from "./revision-projection";
import { criticMarkdownToEditorState } from "./critic-markup";
import {
  cleanRevisionSourceMarkdown,
  editableMarkdownOptions,
} from "./revision-markdown";
import { referenceChanges } from "./revision-reference";
import type { RevisionDraft } from "./revision-session";

function required<T>(value: T | null | undefined): T {
  if (value == null)
    throw new Error("Expected the real editor fixture to be ready");
  return value;
}

const mounted = vi.hoisted(() => ({
  editor: null as Editor | null,
  draft: null as RevisionDraft | null,
  flush: null as (() => void) | null,
}));
vi.mock("./PageCard", async (load) => {
  const actual = await load<typeof import("./PageCard")>();
  return {
    ...actual,
    RichTextEditorSurface: (
      props: React.ComponentProps<typeof actual.RichTextEditorSurface>,
    ) => {
      mounted.flush = () => props.editableReview?.markdownFlushRef?.current?.();
      return (
        <actual.RichTextEditorSurface
          {...props}
          onEditorReady={(editor) => {
            mounted.editor = editor;
            props.onEditorReady?.(editor);
          }}
        />
      );
    },
  };
});
vi.mock("./comparison-reading-position", () => ({
  useComparisonReadingPosition: () => () => {},
}));
vi.mock("./revision-session", () => ({
  useRevisionSession: (session: ComparisonReviewData, seed: RevisionDraft) => {
    const [draft, setDraft] = useState(() => ({ ...seed, ...session.draft }));
    const current = useRef(draft);
    const updateDraft = useCallback(
      (update: (previous: RevisionDraft) => RevisionDraft) => {
        const next = update(current.current);
        current.current = next;
        mounted.draft = next;
        setDraft(next);
      },
      [],
    );
    mounted.draft = draft;
    const idle = useCallback(() => {}, []);
    return {
      session,
      draft,
      readDraft: useCallback(() => current.current, []),
      updateDraft,
      run: idle,
      flush: idle,
      registerAdapter: idle,
      inspect: idle,
      inspectCopy: idle,
      saveCopy: idle,
      setCopyLocked: idle,
      checkCopyStatus: idle,
      orphans: [],
    };
  },
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  mounted.editor = null;
  mounted.draft = null;
  mounted.flush = null;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

const before = "Keep the introduction.\n\nKeep the ending.\n";
const proposed = "A candidate paragraph that is not accepted.";
const after = `Keep the introduction.\n\n${proposed}\n\nKeep the ending.\n`;

let nextMount = 0;
async function openProposal(
  draft?: RevisionDraft,
  options: Partial<ComparisonReviewData> = {},
) {
  const initial: ComparisonReviewData = {
    id: "editable-candidate",
    revision: 1,
    mode: "proposal",
    editor: "unified",
    handoff: "chat",
    title: "Edit a pending candidate paragraph",
    beforeLabel: "Original",
    afterLabel: "Proposed",
    beforeText: before,
    afterText: after,
    targetPath: "/practice/draft.md",
    beforePath: "/practice/draft.md",
    afterPath: "/practice/candidate.md",
    destinationPath: "/practice/draft.md",
    savedPath: "/practice/draft.md",
    savedText: before,
    baseVersion: "old",
    autosave: "/practice/draft.md",
    draft: draft ?? {
      markdown: before,
      cleanMarkdown: before,
      decisions: {},
      reviewComments: [],
    },
    segments: [],
    comment: "",
    reviewComments: [],
    status: "open",
    targetChanged: false,
    completion: null,
    ...options,
  };
  await act(async () =>
    root.render(
      <StrictMode key={++nextMount}>
        <RevisionEditor initial={initial} />
      </StrictMode>,
    ),
  );
  await vi.waitFor(() => expect(mounted.editor).not.toBeNull());
  return mounted.editor as Editor;
}

test("a pending candidate insertion is in the editable model while clean file text stays original", async () => {
  const editor = await openProposal();
  expect(editor.state.doc.textContent).toContain(proposed);
  expect(
    projectAcceptedDocument(editor.state.doc).doc.textContent,
  ).not.toContain(proposed);
  expect(mounted.draft?.cleanMarkdown).toBe(before);
});

function textPosition(editor: Editor, text: string) {
  let found = -1;
  editor.state.doc.descendants((node, position) => {
    if (node.isText && node.text?.includes(text))
      found = position + node.text.indexOf(text);
  });
  expect(found).toBeGreaterThanOrEqual(0);
  return found;
}
async function edit(editor: Editor, old: string, next: string) {
  const position = textPosition(editor, old);
  await act(async () => {
    const handled = editor.view.someProp("handleTextInput", (handler) =>
      handler(editor.view, position, position + old.length, next, () =>
        editor.state.tr.insertText(next, position, position + old.length),
      ),
    );
    if (!handled)
      editor.view.dispatch(
        editor.state.tr.insertText(next, position, position + old.length),
      );
  });
  await act(async () => mounted.flush?.());
}
async function decide(editor: Editor, decision: "accept" | "reject") {
  const id = [...suggestionPositions(editor.state.doc).keys()][0];
  expect(id).toBeTruthy();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(
      container.querySelector(
        `[data-testid="comment-rail-${id}-action-${decision}"]`,
      ),
    ).not.toBeNull();
  });
  const button = container.querySelector<HTMLButtonElement>(
    `[data-testid="comment-rail-${id}-action-${decision}"]`,
  );
  await act(async () => button?.click());
  await act(async () => mounted.flush?.());
}
function frozenChanges(editor: Editor) {
  const candidate = editor.schema.nodeFromJSON(
    criticMarkdownToEditorState(after, editableMarkdownOptions).doc,
  );
  return referenceChanges(candidate, editor.state.doc, "old");
}

test.each([
  "accept",
  "reject",
] as const)("edited candidate wording survives reopening and %s uses the revised proposal", async (decision) => {
  let editor = await openProposal();
  const revised = "A candidate paragraph the reviewer revised.";
  await edit(editor, proposed, revised);
  expect(mounted.draft?.markdown).toContain(revised);
  expect(mounted.draft?.cleanMarkdown).toBe(before);
  const pending = structuredClone(required(mounted.draft));
  editor = await openProposal(pending);
  expect(editor.state.doc.textContent).toContain(revised);
  expect(editor.state.doc.textContent).not.toContain(proposed);
  expect(frozenChanges(editor)).toEqual([]);
  await decide(editor, decision);
  expect(mounted.draft?.cleanMarkdown).toBe(
    decision === "accept" ? after.replace(proposed, revised) : before,
  );
  const resolved = structuredClone(required(mounted.draft));
  editor = await openProposal(resolved);
  expect(editor.state.doc.textContent.includes(revised)).toBe(
    decision === "accept",
  );
  expect(editor.state.doc.textContent).not.toContain(proposed);
  expect(suggestionPositions(editor.state.doc).size).toBe(0);
});

test("deleting the entire pending paragraph does not resurrect the frozen candidate after reopening", async () => {
  let editor = await openProposal();
  const node = editor.state.doc.children.find(
    (child) => child.type.name === "criticChangeBlock",
  );
  expect(node).toBeTruthy();
  let from = 0;
  for (const child of editor.state.doc.children) {
    if (child === node) break;
    from += child.nodeSize;
  }
  await act(async () =>
    editor.view.dispatch(
      editor.state.tr.delete(from, from + required(node).nodeSize),
    ),
  );
  await act(async () => mounted.flush?.());
  expect(mounted.draft?.cleanMarkdown).toBe(before);
  editor = await openProposal(structuredClone(required(mounted.draft)));
  expect(editor.state.doc.textContent).not.toContain(proposed);
  expect(frozenChanges(editor)).toEqual([]);
});

test("ordinary edits beside a pending proposal save independently", async () => {
  const editor = await openProposal();
  await edit(editor, "introduction", "edited introduction");
  expect(mounted.draft?.cleanMarkdown).toBe(
    before.replace("introduction", "edited introduction"),
  );
  expect(mounted.draft?.cleanMarkdown).not.toContain(proposed);
  expect(editor.state.doc.textContent).toContain(proposed);
});

test("rewriting a pending replacement keeps only independent direct edits", async () => {
  const original = "Use red markers.\n\nKeep the ending.\n";
  const candidate = original.replace("red", "blue");
  const editor = await openProposal(
    {
      markdown: candidate,
      cleanMarkdown: candidate,
      decisions: {},
      reviewComments: [],
    },
    {
      baseVersion: "new",
      mode: "compare",
      beforeText: original,
      afterText: candidate,
      savedText: candidate,
    },
  );
  await edit(editor, "blue", "green");
  expect(mounted.draft?.decisions).toEqual({});
  await edit(editor, "ending", "conclusion");
  const reference = editor.schema.nodeFromJSON(
    criticMarkdownToEditorState(original).doc,
  );
  const pending = () =>
    referenceChanges(reference, editor.state.doc)
      .filter(({ item }) => !mounted.draft?.decisions[item.changeId])
      .map(({ item }) => item.newText);
  expect(pending()).toEqual(["green"]);
  await edit(editor, "conclusion", "finish");
  expect(pending()).toEqual(["green"]);
});

test("an applied comparison keeps the candidate as ordinary editable accepted text", async () => {
  const editor = await openProposal(
    {
      markdown: after,
      cleanMarkdown: after,
      decisions: {},
      reviewComments: [],
    },
    { baseVersion: "new", mode: "applied", savedText: after },
  );
  expect(suggestionPositions(editor.state.doc).size).toBe(0);
  await edit(editor, proposed, "Accepted wording edited.");
  expect(mounted.draft?.cleanMarkdown).toBe(
    after.replace(proposed, "Accepted wording edited."),
  );
  expect(mounted.draft?.materializedReferences).toBeUndefined();
});

test("replacement proposals retain their original side while revised new wording is pending", async () => {
  const original = before.replace("introduction", "old introduction");
  const candidate = before.replace("introduction", "new introduction");
  const editor = await openProposal(
    {
      markdown: original,
      cleanMarkdown: original,
      decisions: {},
      reviewComments: [],
    },
    { beforeText: original, afterText: candidate, savedText: original },
  );
  await edit(editor, "new", "revised");
  expect(projectAcceptedDocument(editor.state.doc).doc.textContent).toContain(
    "old introduction",
  );
  expect(mounted.draft?.cleanMarkdown).toBe(original);
  await decide(editor, "accept");
  expect(mounted.draft?.cleanMarkdown).toBe(
    candidate.replace("new", "revised"),
  );
});

test("Keep, Undo, Redo and History Revert preserve revised proposal wording", async () => {
  const editor = await openProposal();
  const revised = "The reviewer edited this pending paragraph.";
  await edit(editor, proposed, revised);
  await decide(editor, "accept");
  const click = async (id: string) => {
    const button = container.querySelector<HTMLButtonElement>(
      `[data-testid="${id}"]`,
    );
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    await act(async () => mounted.flush?.());
  };
  await click("revision-undo");
  expect(suggestionPositions(editor.state.doc).size).toBe(1);
  expect(editor.state.doc.textContent).toContain(revised);
  expect(mounted.draft?.cleanMarkdown).toBe(before);
  await click("revision-redo");
  expect(suggestionPositions(editor.state.doc).size).toBe(0);
  expect(mounted.draft?.cleanMarkdown).toBe(after.replace(proposed, revised));
  await click("revision-reviewed");
  const reopen = document.querySelector<HTMLButtonElement>(
    '[data-testid="revision-reopen-change"]',
  );
  expect(reopen).not.toBeNull();
  await act(async () => reopen?.click());
  await act(async () => mounted.flush?.());
  expect(suggestionPositions(editor.state.doc).size).toBe(1);
  expect(editor.state.doc.textContent).toContain(revised);
  expect(mounted.draft?.cleanMarkdown).toBe(before);
  expect(frozenChanges(editor)).toEqual([]);
});

test("native preparation preserves CRLF, YAML, comments and unchanged Markdown spelling", async () => {
  const original =
    "---\r\ntitle: Exact spelling\r\n---\r\n\r\n* __Unchanged list item__.\r\n\r\nA {==saved anchor==}{>>Keep this comment.<<}{#c1}.\r\n";
  const candidate = original.replace(
    "* __Unchanged",
    `${proposed}\r\n\r\n* __Unchanged`,
  );
  const editor = await openProposal(
    {
      markdown: original,
      cleanMarkdown: cleanRevisionSourceMarkdown(original),
      decisions: {},
      reviewComments: [
        {
          id: "c1",
          changeId: "document",
          content: "Keep this comment.",
          createdAt: "2026-11-26T12:00:00Z",
        },
      ],
    },
    { beforeText: original, afterText: candidate, savedText: original },
  );
  expect(mounted.draft?.markdown).toContain("* __Unchanged list item__.");
  await edit(editor, proposed, "Edited pending text.");
  expect(mounted.draft?.cleanMarkdown).toBe(
    original.replace(
      "{==saved anchor==}{>>Keep this comment.<<}{#c1}",
      "saved anchor",
    ),
  );
  expect(mounted.draft?.markdown).toContain("* __Unchanged list item__.");
  expect(mounted.draft?.reviewComments[0]?.content).toBe("Keep this comment.");
});

test("direct editing after rejecting a proposal does not resurrect the frozen candidate on reopening", async () => {
  const original = "Use old wording.\n";
  const candidate = "Use new wording.\n";
  const options = {
    beforeText: original,
    afterText: candidate,
    savedText: original,
  };
  let editor = await openProposal(
    {
      markdown: original,
      cleanMarkdown: original,
      decisions: {},
      reviewComments: [],
    },
    options,
  );
  await decide(editor, "reject");
  await edit(editor, "old", "older");
  expect(mounted.draft?.cleanMarkdown).toBe("Use older wording.\n");
  const saved = structuredClone(required(mounted.draft));
  editor = await openProposal(saved, options);
  expect(editor.state.doc.textContent).toBe("Use older wording.");
  expect(suggestionPositions(editor.state.doc).size).toBe(0);
  expect(editor.state.doc.textContent).not.toContain("new wording");
  expect(
    container.querySelector('[data-testid="revision-pending"]')?.textContent,
  ).toBe("");
});

test("replacing a pending inline insertion with a space preserves its pending identity on reopening", async () => {
  const original = "wordword.\n";
  const candidate = "word{++x++}{#s1}word.\n";
  const options: Partial<ComparisonReviewData> = {
    beforeText: original,
    afterText: candidate,
    savedText: original,
    mode: "document",
    baseVersion: "new",
  };
  let editor = await openProposal(
    {
      markdown: candidate,
      cleanMarkdown: original,
      decisions: {},
      reviewComments: [],
    },
    options,
  );
  await edit(editor, "x", " ");
  expect(mounted.draft?.cleanMarkdown).toBe(original);
  const saved = structuredClone(required(mounted.draft));
  editor = await openProposal(saved, options);
  expect(projectAcceptedDocument(editor.state.doc).doc.textContent).toBe(
    "wordword.",
  );
  expect(suggestionPositions(editor.state.doc).size).toBe(1);
  expect(editor.state.doc.textContent).toBe("word word.");
  await decide(editor, "accept");
  expect(mounted.draft?.cleanMarkdown).toBe("word word.\n");
});
