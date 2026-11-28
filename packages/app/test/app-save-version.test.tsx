import fs from "node:fs";
import path from "node:path";
import type { ReconcileRequest, SyncResult, SyncState } from "@roughdraft/rfm";
import type { Editor } from "@tiptap/core";
import { act, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ComparisonStore } from "../../server/src/comparisons";
import { App } from "../src/App";
import type { ComparisonReviewData } from "../src/comparison-types";
import type { useRevisionSession } from "../src/revision-session";

const workspace = vi.hoisted(() => ({
  session: null as ReturnType<typeof useRevisionSession> | null,
  editor: null as Editor | null,
}));
vi.mock("../src/comparison-reading-position", () => ({
  useComparisonReadingPosition: () => () => {},
}));
vi.mock("../src/revision-live-transport", () => ({
  subscribeReviewChanges: () => () => {},
}));
vi.mock("../src/revision-session", async (load) => {
  const actual = await load<typeof import("../src/revision-session")>();
  return {
    ...actual,
    useRevisionSession: (
      ...args: Parameters<typeof actual.useRevisionSession>
    ) => {
      const session = actual.useRevisionSession(...args);
      workspace.session = session;
      return session;
    },
  };
});
vi.mock("../src/PageCard", async (load) => {
  const actual = await load<typeof import("../src/PageCard")>();
  return {
    ...actual,
    RichTextEditorSurface: (
      props: React.ComponentProps<typeof actual.RichTextEditorSurface>,
    ) => {
      const receive = useCallback(
        (editor: Editor | null) => {
          workspace.editor = editor;
          props.onEditorReady?.(editor);
        },
        [props.onEditorReady],
      );
      return (
        <actual.RichTextEditorSurface {...props} onEditorReady={receive} />
      );
    },
  };
});

class MemoryStorage {
  private records = new Map<string, string>();
  get length() {
    return this.records.size;
  }
  getItem(key: string) {
    return this.records.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.records.set(key, value);
  }
  removeItem(key: string) {
    this.records.delete(key);
  }
  key(index: number) {
    return [...this.records.keys()][index] ?? null;
  }
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
  workspace.session = null;
  workspace.editor = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

it("uses the acknowledged review and disk versions for a queued save before React renders", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", new MemoryStorage());
  vi.stubGlobal("sessionStorage", new MemoryStorage());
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
  const temporaryRoot = path.resolve("../../.test-tmp");
  fs.mkdirSync(temporaryRoot, { recursive: true });
  const directory = fs.mkdtempSync(
    path.join(temporaryRoot, "app-save-version-"),
  );
  const filename = path.join(directory, "draft.md");
  fs.writeFileSync(filename, "Original\n");
  const store = new ComparisonStore(path.join(directory, "comparisons"), {
    homeDir: directory,
  });
  let initial: SyncState<ComparisonReviewData> | null = null;
  const saves: Array<{
    request: ReconcileRequest;
    result: SyncResult<ComparisonReviewData>;
  }> = [];
  const routes: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options?: RequestInit) => {
      const route = new URL(url, window.location.origin).pathname;
      routes.push(route);
      const body = options?.body ? JSON.parse(String(options.body)) : undefined;
      let result: unknown;
      if (route === "/api/comparisons/document") {
        const opened = store.openDocument(body);
        initial = store.state(
          opened.id,
        ) as unknown as SyncState<ComparisonReviewData>;
        result = initial.review;
      } else {
        const match = route.match(
          /^\/api\/comparisons\/([^/]+)\/(state|reconcile)$/,
        );
        if (!match) throw new Error(`Unexpected route: ${route}`);
        if (match[2] === "state") result = store.state(match[1]);
        else {
          result = store.reconcile(match[1], body);
          saves.push({
            request: body,
            result: result as SyncResult<ComparisonReviewData>,
          });
        }
      }
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  window.history.replaceState(
    null,
    "",
    `/?${new URLSearchParams({ path: filename })}`,
  );
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<App />));
    const session = workspace.session;
    const editor = workspace.editor;
    const original = initial as SyncState<ComparisonReviewData> | null;
    if (!session || !editor || !original?.disk)
      throw new Error("Expected the actual modern file review and editor");
    const saveDocument = async (content: string) => {
      editor.view.dispatch(
        editor.state.tr.insertText(
          content.trimEnd(),
          1,
          editor.state.doc.content.size - 1,
        ),
      );
      await session.run("sync", {
        ...session.readDraft(),
        markdown: content,
        cleanMarkdown: content,
      });
    };

    // Both saves use the same callback captured before React can render the
    // acknowledged response. The second write must use the first write's versions.
    await act(async () => {
      await saveDocument("First draft\n");
      expect(fs.readFileSync(filename, "utf8")).toBe("First draft\n");
      await saveDocument("Latest draft\n");
    });

    expect(saves).toHaveLength(2);
    expect(saves[0].result.status).toBe("committed");
    expect(saves[0].request).toMatchObject({
      expectedRevision: original.revision,
      baseRevision: original.revision,
      expectedDisk: { version: original.disk.version },
      draft: { markdown: "First draft\n" },
    });
    const acknowledged = saves[0].result.state;
    expect(acknowledged?.disk?.version).not.toBe(original.disk.version);
    expect(saves[1].request).toMatchObject({
      expectedRevision: acknowledged?.revision,
      baseRevision: acknowledged?.revision,
      expectedDisk: { version: acknowledged?.disk?.version },
      draft: { markdown: "Latest draft\n" },
    });
    expect(saves[1].request.acknowledgedOperationIds).toContain(
      saves[0].request.operationId,
    );
    expect(saves[1].result.status).toBe("committed");
    expect(fs.readFileSync(filename, "utf8")).toBe("Latest draft\n");
    expect(routes.every((route) => route.startsWith("/api/comparisons/"))).toBe(
      true,
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    store.watchers.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
