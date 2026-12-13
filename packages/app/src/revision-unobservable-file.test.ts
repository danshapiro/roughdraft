import {
  type ReconcileRequest,
  reviewDraftSignature,
  type SyncState,
} from "@roughdraft/rfm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComparisonReviewData } from "./comparison-types";
import {
  type RevisionDraft,
  RevisionSessionController,
} from "./revision-session";

vi.mock("./revision-live-transport", () => ({
  subscribeReviewChanges: () => () => {},
}));
let controller: RevisionSessionController | undefined;
beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterEach(() => {
  controller?.stop();
  controller = undefined;
  vi.useRealTimers();
});

test.each([
  { encoding: "unobservable", autosave: true },
  { encoding: "observation-only", autosave: true },
  { encoding: "unobservable", autosave: false },
  { encoding: "observation-only", autosave: false },
  { encoding: "retargeted", autosave: false },
])("a mounted source ($encoding, autosave=$autosave) preserves feedback without unsafe file writes", async ({
  encoding,
  autosave,
}) => {
  vi.useFakeTimers();
  const original: RevisionDraft = {
    markdown: "Mounted source.\n",
    cleanMarkdown: "Mounted source.\n",
    decisions: {},
    reviewComments: [],
  };
  let state: SyncState<ComparisonReviewData> = {
    review: {
      id: "mounted-file",
      revision: 1,
      mode: "document",
      title: "Edit a mounted agent instruction file",
      beforeLabel: "Original",
      afterLabel: "Working",
      targetPath: "/mounted.md",
      beforeText: original.markdown,
      afterText: original.markdown,
      segments: [],
      comment: "",
      reviewComments: [],
      status: "open",
      completion: null,
      targetChanged: false,
      editor: "unified",
      autosave: autosave ? "/mounted.md" : "none",
      handoff: "chat",
      destinationPath: autosave ? "/mounted.md" : null,
      liveSourcePath: "/mounted.md",
      savedPath: "/mounted.md",
      savedText: original.markdown,
      draft: original,
    },
    draft: original,
    revision: 1,
    signature: reviewDraftSignature(original),
    registryGeneration: "1",
    operationContext: {
      owner: "test",
      epoch: "one",
      acceptUntil: Date.now() + 120_000,
    },
    disk: {
      path: "/mounted.md",
      version: "initial",
      hash: "initial",
      text: original.markdown,
      availability:
        encoding === "unobservable"
          ? "unobservable"
          : encoding === "retargeted"
            ? "retargeted"
            : "available",
      ...(encoding !== "unobservable"
        ? { observation: "unobservable" as const }
        : {}),
      message: "External changes cannot be observed for this mounted file",
    },
  };
  const writes: ReconcileRequest[] = [];
  const checkpoints: Array<{
    workingDraft: RevisionDraft;
    uiDrafts: Record<string, unknown>;
  }> = [];
  const uiDrafts = {
    comments: {
      c1: {
        value: "An unfinished mounted-file reply",
        original: "",
        editing: true,
      },
    },
  };
  controller = new RevisionSessionController(state.review, original, {
    storage: window.localStorage,
    tabStorage: window.sessionStorage,
    request: async <T>(path: string, body?: object): Promise<T | null> => {
      if (!body) return structuredClone(state) as T;
      if (path.endsWith("/checkpoint")) {
        checkpoints.push(structuredClone(body) as (typeof checkpoints)[number]);
        return { checkpointId: "recovery" } as T;
      }
      if (!path.endsWith("/reconcile")) throw new Error(`Unexpected ${path}`);
      const request = body as ReconcileRequest;
      writes.push(request);
      if (!state.disk) throw new Error("Expected the mounted-file version");
      state = {
        ...state,
        draft: request.draft,
        revision: 2,
        signature: reviewDraftSignature(request.draft),
        registryGeneration: "2",
        review: {
          ...state.review,
          revision: 2,
          draft: request.draft,
          savedText: request.writeFile
            ? request.draft.cleanMarkdown
            : state.review.savedText,
        },
        disk: {
          ...state.disk,
          ...(request.writeFile
            ? {
                version: "saved",
                hash: "saved",
                text: request.draft.cleanMarkdown ?? request.draft.markdown,
              }
            : {}),
        },
      };
      return { status: "committed", state: structuredClone(state) } as T;
    },
  });
  controller.setAdapter({
    apply: (value) => ({
      ...value,
      cleanMarkdown: value.cleanMarkdown ?? value.markdown,
    }),
    adopt: () => null,
    readUiDrafts: () => uiDrafts,
    restoreUiDrafts: () => {},
  });
  controller.start();
  await vi.advanceTimersByTimeAsync(0);
  controller.updateDraft(() => ({
    ...original,
    markdown: "Edited mounted source.\n",
    cleanMarkdown: "Edited mounted source.\n",
  }));
  const flushed = await controller.flush();
  const paused = autosave || encoding === "retargeted";
  expect(writes.filter((request) => request.writeFile)).toHaveLength(0);
  expect(flushed).toBe(!paused);
  expect(controller.readDraft().markdown).toBe("Edited mounted source.\n");
  expect(state.review.savedText).toBe(original.markdown);
  expect(state.disk?.text).toBe(original.markdown);
  expect(controller.getSnapshot().writePaused).toBe(paused);
  if (!paused) {
    expect(state.review.draft?.markdown).toBe("Edited mounted source.\n");
    expect(controller.getSnapshot().conflict).toBeNull();
    return;
  }
  expect(controller.getSnapshot().conflict?.message).toMatch(/mounted file/i);
  expect(controller.getSnapshot().conflict?.checkpointSaved).toBe(true);
  expect(checkpoints.at(-1)?.workingDraft.markdown).toBe(
    "Edited mounted source.\n",
  );
  expect(checkpoints.at(-1)?.uiDrafts).toEqual(uiDrafts);
});
