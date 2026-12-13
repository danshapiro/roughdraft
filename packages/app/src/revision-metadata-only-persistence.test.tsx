import type { Editor } from "@tiptap/core";
import { act, useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComparisonReviewData } from "./comparison-types";
import { RevisionEditor } from "./RevisionEditor";
import type { RevisionDraft } from "./revision-session";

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
// Keep the real editor, decision handlers and draft serialization. The session
// substitute records exactly what the save queue would receive.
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
  vi.stubGlobal("scrollTo", vi.fn());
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

const original = "Use the old wording.\n";
const applied = "Use the new wording.\n";
let nextMount = 0;
async function openApplied(draft?: RevisionDraft) {
  const initial: ComparisonReviewData = {
    id: "metadata-only-decision",
    revision: 1,
    mode: "applied",
    editor: "unified",
    handoff: "chat",
    title: "Keep already-applied wording",
    beforeLabel: "Original",
    afterLabel: "Applied",
    beforeText: original,
    afterText: applied,
    targetPath: "/practice/draft.md",
    beforePath: "/practice/original.md",
    afterPath: "/practice/draft.md",
    destinationPath: "/practice/draft.md",
    savedPath: "/practice/draft.md",
    savedText: applied,
    baseVersion: "new",
    autosave: "/practice/draft.md",
    draft: draft ?? {
      markdown: applied,
      cleanMarkdown: applied,
      decisions: {},
      reviewComments: [],
    },
    segments: [],
    comment: "",
    reviewComments: [],
    status: "open",
    targetChanged: false,
    completion: null,
  };
  await act(async () =>
    root.render(<RevisionEditor key={++nextMount} initial={initial} />),
  );
  await vi.waitFor(() => expect(mounted.editor).not.toBeNull());
  return mounted.editor as Editor;
}

async function click(selector: string) {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector(selector)).not.toBeNull();
  });
  const button = document.querySelector<HTMLButtonElement>(selector);
  expect(button).not.toBeNull();
  await act(async () => button?.click());
  await act(async () => mounted.flush?.());
}

test("Keep and History Revert persist when already-applied wording stays unchanged", async () => {
  let editor = await openApplied();
  await click('[data-testid$="-action-accept"]');
  expect(editor.state.doc.textContent).toBe("Use the new wording.");
  expect(mounted.draft?.cleanMarkdown).toBe(applied);
  expect(Object.values(mounted.draft?.decisions ?? {})).toEqual(["kept"]);
  expect(mounted.draft?.reviewed).toHaveLength(1);

  await click('[data-testid="revision-undo"]');
  expect(mounted.draft?.decisions).toEqual({});
  expect(mounted.draft?.reviewed).toEqual([]);
  await click('[data-testid="revision-redo"]');
  expect(Object.values(mounted.draft?.decisions ?? {})).toEqual(["kept"]);
  expect(mounted.draft?.reviewed).toHaveLength(1);

  const saved = mounted.draft;
  if (!saved) throw new Error("The review did not produce a draft");
  editor = await openApplied(structuredClone(saved));
  expect(container.querySelector('[data-testid$="-action-accept"]')).toBeNull(); // selector-check-ignore: generated change identity requires a stable testid suffix.
  await click('[data-testid="revision-reviewed"]');
  await click('[data-testid="revision-reopen-change"]');
  expect(editor.state.doc.textContent).toBe("Use the new wording.");
  expect(mounted.draft?.cleanMarkdown).toBe(applied);
  expect(mounted.draft?.decisions).toEqual({});
  expect(mounted.draft?.reviewed).toEqual([]);
  expect(
    container.querySelector('[data-testid$="-action-accept"]'), // selector-check-ignore: generated change identity requires a stable testid suffix.
  ).not.toBeNull();
});
