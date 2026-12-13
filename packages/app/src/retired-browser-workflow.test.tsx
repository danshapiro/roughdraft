import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { ApiBackend } from "./api-backend";
import { DocumentWorkspace } from "./DocumentWorkspace";
import { detectBackend } from "./detect-backend";
import type { StorageBackend } from "./storage";

vi.mock("./PageCard", () => ({
  PageCard: () => <div data-testid="retained-document-editor" />,
}));
vi.mock("./RoughdraftFormatDemo", () => ({ RoughdraftFormatDemo: () => null }));
vi.mock("./update-status", () => ({ fetchUpdateStatus: async () => null }));

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let sources: string[];
let requests: ReturnType<typeof vi.fn>;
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
  sources = [];
  vi.stubGlobal(
    "EventSource",
    class {
      constructor(url: string) {
        sources.push(url);
      }
      addEventListener() {}
      removeEventListener() {}
      close() {}
    },
  );
  requests = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes("/api/remote-document")
            ? {
                id: "retired-session",
                originPath: "/fixture/draft.md",
                content: "Fixture",
                version: "v1",
              }
            : {
                backend: "local-files",
                stateless: true,
                capabilities: { remoteDocuments: true },
              },
        ),
        { status: 200 },
      ),
  );
  vi.stubGlobal("fetch", requests);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

test.each([
  "/",
  "/preview",
  "/roughdraft-flavored-markdown",
])("informational route %s makes no retired open-request or review-event subscription", async (route) => {
  window.history.replaceState(null, "", route);
  await act(async () => root.render(<App />));
  expect(
    sources.filter((url) => /open-requests|review-events/.test(url)),
  ).toEqual([]);
  expect(
    requests.mock.calls
      .map(([url]) => String(url))
      .filter((url) => /open-requests|review-events|remote-document/.test(url)),
  ).toEqual([]);
  expect(
    container.querySelector(
      route === "/"
        ? '[data-testid="homepage"]'
        : route === "/preview"
          ? '[data-testid="retained-document-editor"]'
          : "main",
    ),
  ).not.toBeNull();
});

test("the shared document preview neither polls legacy watcher status nor exposes legacy completion", async () => {
  const getReviewWatchStatus = vi.fn(async () => ({
    watching: true,
    watcherCount: 1,
  }));
  const backend = {
    info: { kind: "local-storage", label: "Preview", detail: "In memory" },
    canManageProjects: false,
    getMarkdownFile: vi.fn(),
    saveMarkdownFile: vi.fn(),
    saveAsset: vi.fn(),
    resolveFileUrl: () => null,
    openProject: vi.fn(),
    getReviewWatchStatus,
  } as StorageBackend;
  await act(async () =>
    root.render(
      <DocumentWorkspace
        documentPage={{
          id: "preview.md",
          title: "Preview",
          content: "# Preview\n",
        }}
        activeDocumentPath="preview.md"
        documentCopyPath="preview.md"
        documentFilenameLabel="preview.md"
        documentEditorViewMode="rich-text"
        onDocumentEditorViewModeChange={() => {}}
        onSaveDocument={async () => {}}
        onDocumentSaveStateChange={() => {}}
        onDocumentDirtyStateChange={() => {}}
        onDocumentLocalContentChange={() => {}}
        documentDiskChangeState="clean"
        documentForceResetKey={null}
        onReloadDocumentFromDisk={() => {}}
        onKeepEditingWithoutAutosave={() => {}}
        onOverwriteDocumentOnDisk={() => {}}
        backend={backend}
      />,
    ),
  );
  expect(getReviewWatchStatus).not.toHaveBeenCalled();
  expect(
    container.querySelector('[data-testid="review-handoff-button"]'),
  ).toBeNull();
  expect(
    container.querySelector('[data-testid="retained-document-editor"]'),
  ).not.toBeNull();
});

test("backend detection ignores retired session mirroring and preserves local file access", async () => {
  window.history.replaceState(
    null,
    "",
    "/?session=retired-session&token=fixture-token",
  );
  expect(await detectBackend()).toBeInstanceOf(ApiBackend);
  expect(requests.mock.calls.map(([url]) => String(url))).toEqual([
    "/api/status",
  ]);
  expect(sources).toEqual([]);
});
