import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComparisonReviewData } from "./comparison-types";
import { RevisionEditor } from "./RevisionEditor";

const sessionActions = vi.hoisted(() => ({
  run: vi.fn(),
  update: vi.fn(),
  read: vi.fn(),
  idle: vi.fn(),
}));
vi.mock("./comparison-reading-position", () => ({
  useComparisonReadingPosition: () => () => {},
}));
vi.mock("./revision-session", () => ({
  useRevisionSession: (session: ComparisonReviewData, seed: unknown) => {
    const draft = session.draft ?? seed;
    sessionActions.read.mockReturnValue(draft);
    return {
      session,
      draft,
      updateDraft: sessionActions.update,
      readDraft: sessionActions.read,
      run: sessionActions.run,
      inspect: sessionActions.idle,
      flush: sessionActions.idle,
      registerAdapter: sessionActions.idle,
      inspectCopy: sessionActions.idle,
      saveCopy: sessionActions.idle,
      setCopyLocked: sessionActions.idle,
      checkCopyStatus: sessionActions.idle,
      orphans: [],
    };
  },
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let downloads: Blob[];
let anchorClick: ReturnType<typeof vi.spyOn>;
const review: ComparisonReviewData = {
  id: "download-review",
  revision: 1,
  mode: "proposal",
  title: "Download behavior",
  beforeLabel: "Original",
  afterLabel: "Proposed",
  targetPath: "/practice/document.md",
  beforePath: "/practice/document.md",
  afterPath: "/practice/proposal.md",
  beforeText: "---\ntitle: Original\n---\n\nUse red.\n\nKeep this paragraph.\n",
  afterText:
    "---\ntitle: Proposed\n---\n\nUse blue.\n\nKeep this paragraph{++ with a suggestion++}{#s1}. {==Read this==}{>>Review comment<<}{#c1}\n",
  destinationPath: "/practice/document.md",
  baseVersion: "new",
  autosave: "none",
  handoff: "chat",
  segments: [],
  comment: "",
  status: "open",
  targetChanged: false,
  completion: null,
};

beforeEach(() => {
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
  downloads = [];
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL(blob: Blob) {
        downloads.push(blob);
        return "blob:download-test";
      }
      static revokeObjectURL() {}
    },
  );
  anchorClick = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => {});
  sessionActions.run.mockClear();
  sessionActions.update.mockClear();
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
  anchorClick.mockRestore();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

function button(id: string) {
  const found = document.querySelector<HTMLButtonElement>(
    `[data-testid="${id}"]`,
  );
  if (!found) throw new Error(`Missing ${id}`);
  return found;
}

async function render(
  overrides: Partial<ComparisonReviewData> = {},
  view = "changes",
) {
  localStorage.setItem(
    `roughdraft-view:${review.id}`,
    JSON.stringify({ view }),
  );
  await act(async () =>
    root.render(<RevisionEditor initial={{ ...review, ...overrides }} />),
  );
}

async function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

test("Download prompts before producing any file", async () => {
  await render();
  await act(async () => button("revision-download").click());
  expect(downloads).toHaveLength(0);
  expect(button("revision-download-accepted").textContent).toBe(
    "Download with all revisions accepted",
  );
  expect(button("revision-download-disk").textContent).toBe(
    "Download the file as it exists on disk",
  );
});

test("accepted downloads preserve heading spacing from the proposed source", async () => {
  const before = "# Rules\n\nUse red markers.\n";
  const after = "# Rules\n\nUse blue markers.\n";
  await render({ beforeText: before, afterText: after }, "rejected");
  await act(async () => button("revision-download").click());
  await act(async () => button("revision-download-accepted").click());
  expect(downloads).toHaveLength(1);
  expect(await blobText(downloads[0])).toBe(after);
});

test.each([
  "\n",
  "\r\n",
])("accepted downloads preserve source spelling while applying suggestions (%j)", async (lineEnding) => {
  const source = [
    "# Rules",
    "",
    "__Keep this bold__.",
    "",
    "* Include {++the new wording++}{#s1}.",
    "",
    "[Details][r]",
    "",
    "[r]: ./details.md",
    "",
  ].join(lineEnding);
  await render({ beforeText: source, afterText: source });
  await act(async () => button("revision-download").click());
  await act(async () => button("revision-download-accepted").click());
  expect(downloads).toHaveLength(1);
  expect(await blobText(downloads[0])).toBe(
    source.replace("{++the new wording++}{#s1}", "the new wording"),
  );
  expect(sessionActions.run).not.toHaveBeenCalled();
  expect(sessionActions.update).not.toHaveBeenCalled();
});

test.each([
  "changes",
  "rejected",
  "accepted",
])("accepted download includes proposal and native suggestions from the %s view without changing the review", async (view) => {
  await render({}, view);
  await act(async () => button("revision-download").click());
  await act(async () => button("revision-download-accepted").click());
  expect(downloads).toHaveLength(1);
  expect(await blobText(downloads[0])).toBe(
    "---\ntitle: Proposed\n---\n\nUse blue.\n\nKeep this paragraph with a suggestion. Read this\n",
  );
  expect(sessionActions.run).not.toHaveBeenCalled();
  expect(sessionActions.update).not.toHaveBeenCalled();
});

test("accepted download applies the reference proposal to an original working file and accepts its pending suggestions", async () => {
  const original =
    "---\ntitle: Original\n---\n\nUse red.\n\nKeep this paragraph{++ with a suggestion++}{#s1}.\n";
  await render(
    {
      baseVersion: "old",
      afterText:
        "---\ntitle: Proposed\n---\n\nUse blue.\n\nKeep this paragraph.\n",
      draft: {
        markdown: original,
        cleanMarkdown: review.beforeText,
        decisions: {},
        reviewComments: [],
      } as ComparisonReviewData["draft"],
    },
    "rejected",
  );
  const updatesAfterPreparation = sessionActions.update.mock.calls.length;
  await act(async () => button("revision-download").click());
  await act(async () => button("revision-download-accepted").click());
  expect(downloads).toHaveLength(1);
  expect(await blobText(downloads[0])).toBe(
    "---\ntitle: Proposed\n---\n\nUse blue.\n\nKeep this paragraph with a suggestion.\n",
  );
  expect(sessionActions.run).not.toHaveBeenCalled();
  expect(sessionActions.update).toHaveBeenCalledTimes(updatesAfterPreparation);
});

test("disk download fetches fresh bytes and passes them through unchanged", async () => {
  const bytes = new Blob(
    ["\uFEFF# Disk\r\n\r\n{++literal pending change++}\r\n"],
    { type: "text/markdown" },
  );
  const fetchFile = vi.fn(async () => ({ ok: true, blob: async () => bytes }));
  vi.stubGlobal("fetch", fetchFile);
  await render({}, "rejected");
  await act(async () => button("revision-download").click());
  expect(fetchFile).not.toHaveBeenCalled();
  await act(async () => button("revision-download-disk").click());
  expect(fetchFile).toHaveBeenCalledExactlyOnceWith(
    "/api/comparisons/download-review/file",
    expect.objectContaining({ cache: "no-store" }),
  );
  expect(downloads).toEqual([bytes]);
  expect(downloads[0]).toBe(bytes);
  expect(sessionActions.run).not.toHaveBeenCalled();
});

test("a pure comparison cannot pretend either source is the disk file", async () => {
  await render({ mode: "compare", targetPath: null, destinationPath: null });
  await act(async () => button("revision-download").click());
  expect(button("revision-download-disk").disabled).toBe(true);
  expect(
    document.querySelector('[data-testid="revision-download-dialog"]')
      ?.textContent,
  ).toContain("No file is selected for this review");
  expect(button("revision-download-accepted").disabled).toBe(false);
  expect(downloads).toHaveLength(0);
});

test("a missing disk file shows its failure and never substitutes review text", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: false,
      json: async () => ({ error: "The selected file no longer exists." }),
    })),
  );
  await render();
  await act(async () => button("revision-download").click());
  await act(async () => button("revision-download-disk").click());
  expect(
    document.querySelector(
      '[data-testid="revision-download-dialog"] [role="alert"]',
    )?.textContent,
  ).toBe("The selected file no longer exists.");
  expect(downloads).toHaveLength(0);
  expect(button("revision-download-accepted").disabled).toBe(false);
});

test("closing the prompt cancels a pending disk read before it can download", async () => {
  let finish: (value: unknown) => void = () => {};
  const fetchFile = vi.fn(
    (_url: string, _options: RequestInit) =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  vi.stubGlobal("fetch", fetchFile);
  await render();
  await act(async () => button("revision-download").click());
  await act(async () => button("revision-download-disk").click());
  const signal = fetchFile.mock.calls[0]?.[1].signal as AbortSignal;
  const cancel = [
    ...document.querySelectorAll<HTMLButtonElement>(
      '[data-testid="revision-download-dialog"] button',
    ),
  ].find((candidate) => candidate.textContent === "Cancel");
  expect(cancel).toBeDefined();
  await act(async () => cancel?.click());
  expect(signal.aborted).toBe(true);
  await act(async () =>
    finish({ ok: true, blob: async () => new Blob(["Late disk bytes"]) }),
  );
  expect(downloads).toHaveLength(0);
});
