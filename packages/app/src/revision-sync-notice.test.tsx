import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComparisonReviewData } from "./comparison-types";
import type { RevisionConflictState, RevisionDraft } from "./revision-session";
import { RevisionEditor } from "./RevisionEditor";

const scenario = vi.hoisted(() => ({
  conflict: null as RevisionConflictState | null,
  browserWarning: "",
}));
vi.mock("./revision-session", () => ({
  useRevisionSession: (session: ComparisonReviewData, seed: RevisionDraft) => {
    const idle = () => {};
    return {
      session,
      draft: { ...seed, ...session.draft, reviewComments: [] },
      readDraft: () => ({ ...seed, ...session.draft, reviewComments: [] }),
      updateDraft: idle,
      run: idle,
      flush: idle,
      registerAdapter: idle,
      inspect: idle,
      inspectCopy: idle,
      saveCopy: idle,
      setCopyLocked: idle,
      checkCopyStatus: idle,
      conflict: scenario.conflict,
      writePaused: Boolean(scenario.conflict),
      browserRecoveryWarning: scenario.browserWarning,
      orphans: [],
    };
  },
}));

const observation =
  "Outside replacements cannot be detected for this mounted file. File saving is paused; your draft is preserved.";
const markdown = "# Shared document\n\nPreserve the working document.\n";
const review: ComparisonReviewData = {
  id: "sync-notice",
  revision: 1,
  mode: "document",
  editor: "unified",
  title: "Shared document",
  beforeLabel: "Original",
  afterLabel: "Working",
  targetPath: "/documents/source.md",
  destinationPath: "/documents/source.md",
  savedPath: "/documents/source.md",
  savedText: markdown,
  autosave: "/documents/source.md",
  beforeText: markdown,
  afterText: markdown,
  segments: [],
  comment: "",
  status: "open",
  completion: null,
  targetChanged: false,
  fileObservationWarning: observation,
};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  scenario.conflict = null;
  scenario.browserWarning = "";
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
  vi.stubGlobal("scrollTo", () => {});
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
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
function pausedFile(
  availability: "unobservable" | "available" | "missing" = "unobservable",
): RevisionConflictState {
  return {
    kind: "file",
    message: observation,
    conflicts: [],
    signature: "paused",
    checkpointSaved: true,
    state: {
      review,
      draft: { markdown, decisions: {}, reviewComments: [] },
      revision: 1,
      signature: "saved",
      registryGeneration: "1",
      operationContext: { owner: "owner", epoch: "one", acceptUntil: 1 },
      disk: {
        path: "/documents/source.md",
        version: "one",
        hash: "one",
        text: markdown,
        availability,
        observation: "unobservable",
      },
    },
  };
}
async function render() {
  await act(async () => root.render(<RevisionEditor initial={review} />));
}
function observationsShown() {
  return (document.body.textContent?.split(observation).length ?? 1) - 1;
}

test.each([
  "unobservable",
  "available",
] as const)("an observation pause (%s) has one actionable notice and retains recovery confirmation", async (availability) => {
  scenario.conflict = pausedFile(availability);
  scenario.browserWarning = "Private browser recovery is unavailable.";
  await render();

  expect(observationsShown()).toBe(1);
  expect(
    document.querySelector('[data-testid="revision-conflict"]')?.textContent,
  ).toContain("Your changes are saved in a recovery copy.");
  expect(
    document.querySelector('[data-testid="revision-file-observation-warning"]'),
  ).toBeNull();
  expect(
    document.querySelector('[data-testid="revision-browser-recovery-warning"]')
      ?.textContent,
  ).toBe(scenario.browserWarning);

  await act(async () =>
    document
      .querySelector<HTMLButtonElement>(
        '[data-testid="revision-update-attention"]',
      )
      ?.click(),
  );
  expect(
    document.querySelector('[data-testid="revision-update-dialog"]')
      ?.textContent,
  ).toContain(observation);
  expect(observationsShown()).toBe(1);
});

test("the observation warning remains when no conflict panel explains it", async () => {
  await render();
  expect(
    document.querySelector('[data-testid="revision-file-observation-warning"]')
      ?.textContent,
  ).toBe(observation);
});

test("an unrelated file failure does not hide the observation warning", async () => {
  scenario.conflict = {
    ...pausedFile("missing"),
    message: "The original file is missing. Your draft remains available.",
  };
  await render();
  expect(
    document.querySelector('[data-testid="revision-conflict"]')?.textContent,
  ).toContain("The original file is missing.");
  expect(
    document.querySelector('[data-testid="revision-file-observation-warning"]')
      ?.textContent,
  ).toBe(observation);
});
