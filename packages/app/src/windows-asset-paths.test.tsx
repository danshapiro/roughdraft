import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComparisonReviewData } from "./comparison-types";
import { RevisionEditor } from "./RevisionEditor";

vi.mock("./comparison-reading-position", () => ({
  useComparisonReadingPosition: () => () => {},
}));
vi.mock("./revision-session", () => ({
  useRevisionSession: (session: ComparisonReviewData, seed: unknown) => {
    const draft = session.draft ?? seed;
    return {
      session,
      draft,
      updateDraft: vi.fn(),
      readDraft: () => draft,
      run: vi.fn(),
      inspect: vi.fn(),
      flush: vi.fn(),
      registerAdapter: vi.fn(),
      inspectCopy: vi.fn(),
      saveCopy: vi.fn(),
      setCopyLocked: vi.fn(),
      checkCopyStatus: vi.fn(),
      orphans: [],
    };
  },
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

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
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  window.history.replaceState(null, "", "/");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

function buildReview(
  overrides: Partial<ComparisonReviewData> = {},
): ComparisonReviewData {
  return {
    id: "windows-asset-paths",
    revision: 1,
    mode: "compare",
    title: "Path test",
    beforeLabel: "Original",
    afterLabel: "Proposed",
    targetPath: "C:\\Users\\dan\\docs\\doc.md",
    beforePath: "C:\\Users\\dan\\docs\\before.md",
    afterPath: "C:\\Users\\dan\\docs\\doc.md",
    destinationPath: null,
    autosave: "none",
    handoff: "chat",
    beforeText: "# Heading\n\nBefore wording.\n\n![badge](img.png)\n",
    afterText: "# Heading\n\nAfter wording.\n\n![badge](img.png)\n",
    segments: [],
    comment: "",
    status: "open",
    targetChanged: false,
    completion: null,
    ...overrides,
  };
}

async function renderEditor(overrides: Partial<ComparisonReviewData> = {}) {
  await act(async () =>
    root.render(<RevisionEditor initial={buildReview(overrides)} />),
  );
}

test.each([
  {
    label: "Windows directory targetPath and afterPath",
    targetPath: "C:\\Users\\dan\\docs\\doc.md",
    afterPath: "C:\\Users\\dan\\docs\\doc.md",
    expectedSrc:
      "/api/files?projectPath=C%3A%5CUsers%5Cdan%5Cdocs&path=img.png",
  },
  {
    label: "Windows targetPath alone when afterPath is omitted",
    targetPath: "C:\\Users\\dan\\docs\\doc.md",
    afterPath: null,
    expectedSrc:
      "/api/files?projectPath=C%3A%5CUsers%5Cdan%5Cdocs&path=img.png",
  },
  {
    label: "Windows drive-root path",
    targetPath: "C:\\doc.md",
    afterPath: "C:\\doc.md",
    expectedSrc: "/api/files?projectPath=C%3A%5C&path=img.png",
  },
  {
    label: "Windows UNC share path",
    targetPath: "\\\\server\\share\\dir\\doc.md",
    afterPath: "\\\\server\\share\\dir\\doc.md",
    expectedSrc:
      "/api/files?projectPath=%5C%5Cserver%5Cshare%5Cdir&path=img.png",
  },
  {
    label: "POSIX path",
    targetPath: "/tmp/a/doc.md",
    afterPath: "/tmp/a/doc.md",
    expectedSrc: "/api/files?projectPath=%2Ftmp%2Fa&path=img.png",
  },
])("RevisionEditor resolves relative image assets with projectPath for $label", async ({
  targetPath,
  afterPath,
  expectedSrc,
}) => {
  await renderEditor({ targetPath, afterPath });
  const image = container.querySelector<HTMLImageElement>('img[alt="badge"]'); // selector-check-ignore: authored Markdown image is the behavior under test.
  expect(image).not.toBeNull();
  expect(image?.getAttribute("src")).toBe(expectedSrc);
});

test.each([
  {
    label: "Windows drive directory paths",
    beforeLabel: "C:\\Users\\dan\\docs\\before.md",
    afterLabel: "C:\\Users\\dan\\docs\\doc.md",
    expectedBefore: "before.md",
    expectedAfter: "doc.md",
  },
  {
    label: "Windows drive-root and UNC paths",
    beforeLabel: "C:\\before.md",
    afterLabel: "\\\\server\\share\\dir\\doc.md",
    expectedBefore: "before.md",
    expectedAfter: "doc.md",
  },
  {
    label: "POSIX paths",
    beforeLabel: "/tmp/a/before.md",
    afterLabel: "/tmp/a/doc.md",
    expectedBefore: "before.md",
    expectedAfter: "doc.md",
  },
  {
    label: "non-path label and URL",
    beforeLabel: "Original",
    afterLabel: "https://example.com/a.md",
    expectedBefore: "Original",
    expectedAfter: "https://example.com/a.md",
  },
])("RevisionEditor formats header version labels cleanly for $label", async ({
  beforeLabel,
  afterLabel,
  expectedBefore,
  expectedAfter,
}) => {
  await renderEditor({ beforeLabel, afterLabel });
  const beforeNode = container.querySelector(
    '[data-testid="revision-before-label"]',
  );
  const afterNode = container.querySelector(
    '[data-testid="revision-after-label"]',
  );
  expect(beforeNode?.textContent).toBe(expectedBefore);
  expect(afterNode?.textContent).toBe(expectedAfter);
});
