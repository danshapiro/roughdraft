import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RevisionEditor } from "./RevisionEditor";
import {
  reviewDraftSignature,
  type ReconcileRequest,
  type SyncState,
} from "@roughdraft/rfm";
import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { expect, test, vi } from "vitest";
import type { ComparisonReviewData } from "./comparison-types";
import { createEditorExtensions } from "./editor-extensions";
import { criticMarkdownToEditorState } from "./critic-markup";
import { preparePendingCandidateDraft } from "./revision-pending-candidate";
import { prepareRevisionDraft } from "./revision-prepare";
import {
  RevisionSessionController,
  type RevisionDraft,
} from "./revision-session";

vi.mock("./revision-live-transport", () => ({
  subscribeReviewChanges: () => () => {},
}));

test("a fresh proposal resumes sidecar autosave after stop/start without writing pending text to its file", async () => {
  vi.useFakeTimers();
  const original = "Accepted introduction.\n\nAccepted ending.\n";
  const candidate = original.replace(
    "Accepted ending.",
    "Pending candidate sentence.\n\nAccepted ending.",
  );
  const review: ComparisonReviewData = {
    id: "fresh-proposal",
    revision: 2,
    mode: "proposal",
    editor: "unified",
    title: "Fresh proposal",
    beforeLabel: "Before",
    afterLabel: "After",
    beforeText: original,
    afterText: candidate,
    baseVersion: "old",
    targetPath: "/practice/draft.md",
    destinationPath: "/practice/draft.md",
    savedPath: "/practice/draft.md",
    savedText: original,
    autosave: "/practice/draft.md",
    draft: { markdown: original, decisions: {} },
    reviewComments: [],
    segments: [],
    comment: "",
    status: "open",
    completion: null,
    targetChanged: false,
  };
  const initialDraft: RevisionDraft = {
    markdown: original,
    decisions: {},
    reviewComments: [],
  };
  let server: SyncState<ComparisonReviewData> = {
    review,
    draft: initialDraft,
    revision: 2,
    signature: reviewDraftSignature(initialDraft),
    disk: {
      path: "/practice/draft.md",
      version: "one",
      hash: "one",
      availability: "available",
      text: original,
    },
    operationContext: {
      owner: "owner",
      epoch: "one",
      acceptUntil: Date.now() + 120000,
    },
    registryGeneration: "2",
  };
  const requests: ReconcileRequest[] = [];
  const request = async <T,>(
    path: string,
    body?: object,
  ): Promise<T | null> => {
    if (!body) return structuredClone(server) as T;
    if (path.endsWith("/checkpoint"))
      return { checkpointId: "checkpoint" } as T;
    if (!path.endsWith("/reconcile")) throw new Error(`Unexpected ${path}`);
    const sent = body as ReconcileRequest;
    requests.push(structuredClone(sent));
    const revision = server.revision + 1;
    server = {
      ...server,
      draft: sent.draft,
      revision,
      signature: reviewDraftSignature(sent.draft),
      review: {
        ...server.review,
        revision,
        draft: sent.draft,
        lastOperation: {
          id: sent.operationId,
          pageInstanceId: sent.pageInstanceId,
          reason: sent.reason,
        },
      },
    };
    return { status: "committed", state: structuredClone(server) } as T;
  };
  const seed: RevisionDraft = {
    markdown: candidate,
    cleanMarkdown: candidate,
    decisions: {},
    reviewComments: [],
  };
  const prepared = preparePendingCandidateDraft(review, initialDraft);
  const schema = getSchema(createEditorExtensions(""));
  const state = EditorState.create({
    schema,
    doc: schema.nodeFromJSON(
      criticMarkdownToEditorState(prepared.markdown).doc,
    ),
  });
  const controller = new RevisionSessionController(review, seed, {
    request,
    storage: undefined,
    tabStorage: undefined,
  });
  try {
    controller.setAdapter({
      prepare: (value) => prepareRevisionDraft(value, state),
      apply: (value) => prepareRevisionDraft(value, state),
      adopt: () => null,
      readUiDrafts: () => ({}),
      restoreUiDrafts: () => {},
    });
    controller.start();
    controller.updateDraft(() => prepared);
    controller.stop();
    controller.start();
    controller.updateDraft((value) => ({
      ...value,
      markdown: value.markdown.replace(
        "Pending candidate sentence.",
        "Revised candidate sentence.",
      ),
    }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toHaveLength(1);
    expect(requests[0].draft.markdown).toContain("Revised candidate sentence.");
    expect(requests[0].draft.cleanMarkdown).toBe(original);
    expect(requests[0].writeFile).toBe(false);
    expect(controller.getSnapshot().conflict).toBeNull();
  } finally {
    controller.stop();
    vi.useRealTimers();
  }
});

test("the mounted editor persists newly editable pending paragraphs through the real session", async () => {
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
  localStorage.clear();
  sessionStorage.clear();
  const original = "Accepted introduction.\n\nAccepted ending.\n";
  const candidate = original.replace(
    "Accepted ending.",
    "Pending candidate sentence.\n\nAccepted ending.",
  );
  const review: ComparisonReviewData = {
    id: "mounted-proposal",
    revision: 2,
    mode: "proposal",
    editor: "unified",
    title: "Fresh proposal",
    beforeLabel: "Before",
    afterLabel: "After",
    beforeText: original,
    afterText: candidate,
    baseVersion: "old",
    targetPath: "/practice/draft.md",
    destinationPath: "/practice/draft.md",
    savedPath: "/practice/draft.md",
    savedText: original,
    autosave: "/practice/draft.md",
    draft: { markdown: original, decisions: {} },
    reviewComments: [],
    segments: [],
    comment: "",
    status: "open",
    completion: null,
    targetChanged: false,
  };
  const initialDraft: RevisionDraft = {
    markdown: original,
    decisions: {},
    reviewComments: [],
  };
  let server: SyncState<ComparisonReviewData> = {
    review,
    draft: initialDraft,
    revision: 2,
    signature: reviewDraftSignature(initialDraft),
    disk: {
      path: "/practice/draft.md",
      version: "one",
      hash: "one",
      availability: "available",
      text: original,
    },
    operationContext: {
      owner: "owner",
      epoch: "one",
      acceptUntil: Date.now() + 120000,
    },
    registryGeneration: "2",
  };
  const requests: ReconcileRequest[] = [];
  vi.stubGlobal("fetch", async (path: string, options?: RequestInit) => {
    if (options?.method === "POST") {
      if (!path.endsWith("/reconcile"))
        return new Response(JSON.stringify({ checkpointId: "checkpoint" }));
      const sent = JSON.parse(String(options.body)) as ReconcileRequest;
      requests.push(sent);
      const revision = server.revision + 1;
      server = {
        ...server,
        draft: sent.draft,
        revision,
        signature: reviewDraftSignature(sent.draft),
        registryGeneration: String(revision),
        review: {
          ...server.review,
          revision,
          draft: sent.draft,
          lastOperation: {
            id: sent.operationId,
            pageInstanceId: sent.pageInstanceId,
            reason: sent.reason,
          },
        },
      };
      return new Response(
        JSON.stringify({ status: "committed", state: server }),
      );
    }
    return new Response(JSON.stringify(server));
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <StrictMode>
          <RevisionEditor initial={review} />
        </StrictMode>,
      ),
    );
    await act(async () => {
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0), {
        timeout: 2500,
      });
    });
    expect(requests[0].draft.markdown).toContain("Pending candidate sentence.");
    expect(requests[0].draft.cleanMarkdown).toBe(original);
    expect(requests[0].writeFile).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  }
});
