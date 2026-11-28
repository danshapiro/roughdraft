import type { Editor } from "@tiptap/core";
import { act, useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComparisonReviewData } from "./comparison-types";
import { explicitReviewEdit } from "./editor-extensions";
import { RevisionEditor } from "./RevisionEditor";
import { cleanRevisionMarkdown } from "./revision-markdown";
import type { RevisionDraft } from "./revision-session";

const captured = vi.hoisted(() => ({
  draft: null as RevisionDraft | null,
  editor: null as Editor | null,
  deferMarkdown: false,
  emissions: [] as Array<() => void>,
  idle: vi.fn(),
}));
vi.mock("./PageCard", async (load) => {
  const actual = await load<typeof import("./PageCard")>();
  return {
    ...actual,
    RichTextEditorSurface: (
      props: React.ComponentProps<typeof actual.RichTextEditorSurface>,
    ) => {
      const onMarkdownChange = useCallback(
        (...args: Parameters<typeof props.onMarkdownChange>) => {
          if (captured.deferMarkdown)
            captured.emissions.push(() => props.onMarkdownChange(...args));
          else props.onMarkdownChange(...args);
        },
        [props.onMarkdownChange],
      );
      return (
        <actual.RichTextEditorSurface
          {...props}
          onMarkdownChange={onMarkdownChange}
          onEditorReady={(editor) => {
            captured.editor = editor;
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
// Keep the real RevisionEditor, PageCard, decision transaction and serializers.
// Capture their emitted draft at the persistence boundary without a server.
vi.mock("./revision-session", () => ({
  useRevisionSession: (session: ComparisonReviewData, seed: RevisionDraft) => {
    const [draft, setDraft] = useState(() => ({ ...seed, ...session.draft }));
    const current = useRef(draft);
    const updateDraft = useCallback(
      (
        update: RevisionDraft | ((previous: RevisionDraft) => RevisionDraft),
      ) => {
        const next =
          typeof update === "function" ? update(current.current) : update;
        current.current = next;
        captured.draft = next;
        setDraft(next);
      },
      [],
    );
    const readDraft = useCallback(() => current.current, []);
    return {
      session,
      draft,
      readDraft,
      updateDraft,
      run: captured.idle,
      flush: captured.idle,
      registerAdapter: captured.idle,
      inspect: captured.idle,
      inspectCopy: captured.idle,
      saveCopy: captured.idle,
      setCopyLocked: captured.idle,
      checkCopyStatus: captured.idle,
      orphans: [],
    };
  },
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  captured.draft = null;
  captured.editor = null;
  captured.deferMarkdown = false;
  captured.emissions = [];
  captured.idle.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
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
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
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

const prefix = "# Laser setup\n\n";
const suffix = "\n\nKeep this final paragraph unchanged.\n";
const oldBlocks = "Original setup.\n\n## Original features\n\n- Old setting.";
const newBlocks = "Proposed setup.\n\n## Updated features\n\n- New setting.";
function button(id: string) {
  const element = container.querySelector<HTMLButtonElement>(
    `[data-testid="${id}"]`,
  );
  expect(element).not.toBeNull();
  return element as HTMLButtonElement;
}

async function renderSource(
  source: string,
  title = "imported",
  options: Partial<ComparisonReviewData> = {},
) {
  const initial: ComparisonReviewData = {
    id: title,
    revision: 1,
    mode: "document",
    editor: "unified",
    title: "Preserve imported proposal spelling",
    beforeLabel: "Before",
    afterLabel: "After",
    beforeText: "",
    afterText: source,
    targetPath: "/practice/imported.md",
    destinationPath: "/practice/imported.md",
    savedPath: "/practice/imported.md",
    savedText: source,
    autosave: "/practice/imported.md",
    baseVersion: "new",
    handoff: "chat",
    segments: [],
    comment: "",
    status: "open",
    targetChanged: false,
    completion: null,
    ...options,
  };
  await act(async () => root.render(<RevisionEditor initial={initial} />));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="comment-rail-s24-action-accept"]'),
    ).not.toBeNull();
  });
}

async function click(id: string) {
  await act(async () => button(id).click());
  await act(async () => {});
}

test.each([
  {
    kind: "multiblock substitution",
    source: `${prefix}{~~${oldBlocks}~>${newBlocks}~~}{id="s24" by="AI" at="2026-11-19T05:13:01.272Z"}${suffix}`,
    expected: `${prefix}${newBlocks}${suffix}`,
  },
  {
    kind: "fenced code insertion",
    source:
      '# Code review\n\n{++```js\nconst answer = 42;\n```++}{id="s24" by="AI" at="2026-11-19T05:13:01.272Z"}\n',
    expected: "# Code review\n\n```js\nconst answer = 42;\n```\n",
  },
])("Keep on an imported $kind preserves source spacing in the emitted file text", async ({
  kind,
  source,
  expected,
}) => {
  await renderSource(source, `imported-${kind}`);
  await click("comment-rail-s24-action-accept");
  await act(async () =>
    vi.waitFor(() =>
      expect(captured.draft?.reviewed).toContainEqual(
        expect.objectContaining({ decision: "accept", keptIds: ["s24"] }),
      ),
    ),
  );
  expect(captured.draft?.cleanMarkdown).toBe(expected);
  expect(captured.draft?.markdown).toBe(expected);
});

test("bulk Revert preserves native source while reverting an independent reference passage", async () => {
  const original = `${prefix}${oldBlocks}\n\nOriginal reference wording.\n`;
  const source = `${prefix}{~~\n${oldBlocks}\n~>\n${newBlocks}\n~~}{#s24}\n\nAgent reference wording.\n`;
  await renderSource(source, "mixed-bulk", {
    mode: "compare",
    beforeText: original,
  });
  await click("revision-reject-all");
  expect(captured.draft?.markdown).toBe(original);
  expect(captured.draft?.cleanMarkdown).toBe(original);
  expect(captured.draft?.reviewed).toContainEqual(
    expect.objectContaining({ keptIds: ["s24"] }),
  );
});

test("a delayed decision emission cannot replace newer native text", async () => {
  const source = `${prefix}{~~${oldBlocks}~>${newBlocks}~~}{#s24}${suffix}`;
  await renderSource(source, "delayed-emission");
  captured.deferMarkdown = true;
  await click("comment-rail-s24-action-accept");
  const editor = captured.editor;
  if (!editor) throw new Error("The real editor did not mount");
  let at = -1;
  editor.state.doc.descendants((node, position) => {
    if (node.isText && node.text === "Keep this final paragraph unchanged.")
      at = position;
  });
  expect(at).toBeGreaterThan(0);
  await act(async () =>
    editor.view.dispatch(
      editor.state.tr
        .insertText("Newer ", at)
        .setMeta(explicitReviewEdit, true),
    ),
  );
  expect(captured.emissions).toHaveLength(2);
  captured.deferMarkdown = false;
  await act(async () => captured.emissions[0]());
  expect(captured.draft?.markdown).toContain(
    "Newer Keep this final paragraph unchanged.",
  );
  expect(captured.draft?.cleanMarkdown).toContain(
    "Newer Keep this final paragraph unchanged.",
  );
  expect(captured.draft?.markdown).toContain("Proposed setup.");
  expect(captured.draft?.markdown).not.toContain("{~~");
});

test.each([
  "accept",
  "reject",
] as const)("an imported block %s preserves exact source through Undo and Redo", async (decision) => {
  const metadata =
    '---\ntitle: "Preserve  spacing"\ncustom: [one, two]\n---\n\n';
  const source = `${metadata}${prefix}{~~\n${oldBlocks}\n~>\n${newBlocks}\n~~}{#s24}${suffix}`;
  const chosen = decision === "accept" ? newBlocks : oldBlocks;
  const expected = `${metadata}${prefix}${chosen}${suffix}`;
  await renderSource(source, `history-${decision}`, {
    draft: {
      markdown: source,
      cleanMarkdown: `${metadata}${prefix}${oldBlocks}${suffix}`,
      decisions: {},
    },
  });
  const originalModel = captured.editor?.state.doc.content.toJSON();
  await click(`comment-rail-s24-action-${decision}`);
  expect(captured.draft?.markdown).toBe(expected);
  expect(captured.draft?.cleanMarkdown).toBe(expected);
  await click("revision-undo");
  expect(captured.editor?.state.doc.content.toJSON()).toEqual(originalModel);
  expect(captured.editor?.state.doc.attrs.sourceMetadata?.sourceSpelling).toBe(
    source,
  );
  expect(captured.draft?.markdown).toBe(source);
  expect(captured.draft?.cleanMarkdown).toBe(
    `${metadata}${prefix}${oldBlocks}${suffix}`,
  );
  expect(captured.draft?.reviewed).toEqual([]);
  await click("revision-redo");
  expect(captured.draft?.markdown).toBe(expected);
  expect(captured.draft?.cleanMarkdown).toBe(expected);
  expect(captured.draft?.reviewed).toContainEqual(
    expect.objectContaining({ decision, keptIds: ["s24"] }),
  );
});

test.each([
  "accept",
  "reject",
] as const)("bulk %s preserves source spelling for multiple native proposals", async (decision) => {
  const source = `${prefix}{~~\n${oldBlocks}\n~>\n${newBlocks}\n~~}{#s24}\n\n* Keep this marker and __bold spelling__.\n\n{++\n\`\`\`js\nconst answer = 42;\n\`\`\`\n++}{#s25}\n`;
  const expected = `${prefix}${decision === "accept" ? newBlocks : oldBlocks}\n\n* Keep this marker and __bold spelling__.\n\n${decision === "accept" ? "```js\nconst answer = 42;\n```" : ""}\n`;
  await renderSource(source, `bulk-${decision}`, {
    draft: {
      markdown: source,
      cleanMarkdown: `${prefix}${oldBlocks}\n\n* Keep this marker and __bold spelling__.\n\n\n`,
      decisions: {},
    },
  });
  await click(`revision-${decision}-all`);
  expect(captured.draft?.markdown).toBe(expected);
  expect(captured.draft?.cleanMarkdown).toBe(expected);
  expect(captured.draft?.reviewed).toHaveLength(2);
  await click("revision-undo");
  expect(captured.draft?.markdown).toBe(source);
  await click("revision-redo");
  expect(captured.draft?.markdown).toBe(expected);
  expect(captured.draft?.cleanMarkdown).toBe(expected);
});

test("Revert keeps the existing clean file spelling when the accepted model is unchanged", async () => {
  const source = `${prefix}{~~\n${oldBlocks}\n~>\n${newBlocks}\n~~}{#s24}${suffix}`;
  const savedClean = cleanRevisionMarkdown(source);
  await renderSource(source, "no-op-revert", {
    draft: { markdown: source, cleanMarkdown: savedClean, decisions: {} },
  });
  await click("comment-rail-s24-action-reject");
  expect(captured.draft?.markdown).toBe(`${prefix}${oldBlocks}${suffix}`);
  expect(captured.draft?.cleanMarkdown).toBe(savedClean);
  await click("revision-undo");
  expect(captured.draft?.markdown).toBe(source);
  expect(captured.draft?.cleanMarkdown).toBe(savedClean);
  await click("revision-redo");
  expect(captured.draft?.cleanMarkdown).toBe(savedClean);
});

test("Undo and Redo of Keep retain a later root comment edit from the real rail", async () => {
  const comment =
    'A {==source anchor==}{>>Original root feedback<<}{id="c1" by="AI" at="2026-11-19T05:13:01.272Z"}.\n';
  const source = `${prefix}{~~\n${oldBlocks}\n~>\n${newBlocks}\n~~}{#s24}\n\n${comment}`;
  const latest = "Latest saved root feedback";
  await renderSource(source, "decision-comment-history");
  await click("comment-rail-s24-action-accept");
  await click("comment-thread-c1");
  await click("comment-rail-c1-action-edit");
  const textarea = container.querySelector<HTMLTextAreaElement>(
    '[data-testid="comment-rail-c1-editor"]',
  );
  if (!textarea) throw new Error("The real root comment editor did not open");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set?.call(textarea, latest);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("comment-rail-c1-action-save");
  const latestComment = captured.draft?.reviewComments.find(
    (item) => item.id === "c1",
  );
  expect(latestComment).toEqual(
    expect.objectContaining({ content: latest, authorType: "ai" }),
  );
  const accepted = `${prefix}${newBlocks}\n\n${comment.replace("Original root feedback", latest)}`;
  expect(captured.draft?.markdown).toBe(accepted);
  await click("revision-undo");
  expect(
    captured.draft?.reviewComments.find((item) => item.id === "c1"),
  ).toEqual(latestComment);
  expect(captured.draft?.markdown).toBe(
    source.replace("Original root feedback", latest),
  );
  expect(captured.draft?.reviewed).toEqual([]);
  expect(captured.editor?.state.doc.textContent).toContain("Original setup.");
  expect(captured.editor?.state.doc.textContent).toContain("Proposed setup.");
  await click("revision-redo");
  expect(
    captured.draft?.reviewComments.find((item) => item.id === "c1"),
  ).toEqual(latestComment);
  expect(captured.draft?.markdown).toBe(accepted);
  expect(captured.draft?.reviewed).toContainEqual(
    expect.objectContaining({ decision: "accept", keptIds: ["s24"] }),
  );
});

test("Keep flushes queued native edits before resolving the imported source", async () => {
  const source = `${prefix}{~~${oldBlocks}~>${newBlocks}~~}{#s24}${suffix}`;
  await renderSource(source, "queued-edit");
  const editor = captured.editor;
  if (!editor) throw new Error("The real editor did not mount");
  let at = -1;
  editor.state.doc.descendants((node, position) => {
    if (node.isText && node.text === "Keep this final paragraph unchanged.")
      at = position;
  });
  expect(at).toBeGreaterThan(0);
  await act(async () =>
    editor.view.dispatch(editor.state.tr.insertText("Newer ", at)),
  );
  expect(editor.state.doc.attrs.sourceMetadata?.sourceSpelling).toBe(source);
  await click("comment-rail-s24-action-accept");
  expect(captured.draft?.markdown).toBe(
    `${prefix}${newBlocks}${suffix.replace("Keep this", "Newer Keep this")}`,
  );
  expect(captured.draft?.cleanMarkdown).toBe(captured.draft?.markdown);
});
