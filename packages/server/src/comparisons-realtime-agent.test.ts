import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanRoughdraftMarkdown,
  extractRoughdraftReviewIndex,
} from "@roughdraft/rfm";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocumentWatcherRegistry } from "./document-watchers.js";
import { createApp } from "./index.js";

describe("headless disk adoption for realtime agent edits", () => {
  const temporaryParent = fileURLToPath(
    new URL("../../../.test-tmp/realtime-agent/", import.meta.url),
  );
  const initialDisk =
    "# Synthetic Guide\n\n![Diagram](diagram.png)\n\nFirst paragraph with selected phrase intact.\n\nSecond paragraph to edit cleanly.\n";
  const annotatedDraft =
    "# Synthetic Guide\n![Diagram](diagram.png)\n\nFirst paragraph with {==selected phrase==}{>>Please tighten the intro.<<}{#c1} intact.\n\nSecond paragraph to edit cleanly.\n";
  const comment = {
    id: "c1",
    changeId: "document",
    content: "Please tighten the intro.",
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  let root: string;
  let target: string;
  let host: ReturnType<typeof createApp> | undefined;

  const api = () => {
    if (!host) throw new Error("Expected the test server to be initialized");
    return request(host.app);
  };

  async function seedAnnotatedDocumentAndUpdateDisk() {
    const opened = await api()
      .post("/api/comparisons/document")
      .send({ targetPath: target, autosave: target });
    expect(opened.status).toBe(201);

    const savedDraft = await api()
      .post(`/api/comparisons/${opened.body.id}/draft`)
      .send({
        revision: opened.body.revision,
        markdown: annotatedDraft,
        cleanMarkdown: initialDisk,
        decisions: {},
        reviewComments: [comment],
      });
    expect(savedDraft.status).toBe(200);

    const updatedDisk = initialDisk.replace(
      "Second paragraph to edit cleanly.",
      "Second paragraph updated by agent.",
    );
    fs.writeFileSync(target, updatedDisk);
    const stats = fs.statSync(target);
    fs.utimesSync(
      target,
      new Date(stats.atimeMs + 2000),
      new Date(stats.mtimeMs + 2000),
    );

    return {
      id: opened.body.id as string,
      draftRevision: savedDraft.body.revision as number,
    };
  }

  function expectAdoptedReview(
    body: Record<string, unknown>,
    previousRevision: number,
  ) {
    expect(body).toMatchObject({
      targetChanged: false,
      liveSourceChanged: false,
      savedText: expect.stringContaining("Second paragraph updated by agent."),
      draft: {
        cleanMarkdown: expect.stringContaining(
          "Second paragraph updated by agent.",
        ),
        markdown: expect.stringContaining(
          "{>>Please tighten the intro.<<}{#c1}",
        ),
      },
      reviewComments: [comment],
    });
    expect(body.revision).toBeGreaterThan(previousRevision);
  }

  const cliModule = new URL("./cli.ts", import.meta.url).href;
  const servers: Server[] = [];

  async function listenServer(handler: express.Express): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as { port: number };
    return `http://127.0.0.1:${port}`;
  }

  async function runWorktreeCli(args: string[]) {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { runCli } from ${JSON.stringify(cliModule)}; process.exit(await runCli(process.argv.slice(1)));`,
        ...args,
        "--no-open",
        "--json",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          ROUGHDRAFT_HOST: "",
          ROUGHDRAFT_PUBLIC_URL: "",
          ROUGHDRAFT_STATE_DIR: path.join(root, "cli-state"),
          ROUGHDRAFT_DEV_FRONTEND_STATE_FILE: path.join(root, "no-fe.json"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const events = stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { code, stderr, stdout, events };
  }

  beforeEach(() => {
    fs.mkdirSync(temporaryParent, { recursive: true });
    root = fs.mkdtempSync(path.join(temporaryParent, "run-"));
    target = path.join(root, "synthetic-guide.md");
    fs.writeFileSync(target, initialDisk);
    host = createApp({
      homeDir: root,
      assetRoot: root,
      comparisonsDir: path.join(root, "comparisons"),
      staticDirPath: root,
    });
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    host?.dispose();
    host = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("adopts non-overlapping disk edits on GET /api/comparisons/:id while preserving anchored comments and separator parity", async () => {
    const { id, draftRevision } = await seedAnnotatedDocumentAndUpdateDisk();

    const read = await api().get(`/api/comparisons/${id}`);
    expect(read.status).toBe(200);
    expectAdoptedReview(read.body, draftRevision);
  });

  it("converges and adopts non-overlapping disk edits when reopening with POST /api/comparisons/document", async () => {
    const { id, draftRevision } = await seedAnnotatedDocumentAndUpdateDisk();

    const reopened = await api()
      .post("/api/comparisons/document")
      .send({ targetPath: target, autosave: target });
    expect(reopened.status).toBe(201);
    expect(reopened.body.id).toBe(id);
    expectAdoptedReview(reopened.body, draftRevision);
  });

  it("converges on real worktree CLI edit and comparison --read after offline disk edits through a Yente proxy ACL", async () => {
    if (!host) throw new Error("Expected the test server to be initialized");
    fs.writeFileSync(
      path.join(root, "index.html"),
      '<!doctype html><html><head><title>Roughdraft</title></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
    );
    const appInstance = host.app;
    const directUrl = await listenServer(appInstance);
    const proxyApp = express();
    proxyApp.use((req, res, next) => {
      if (!req.path.startsWith("/api/")) {
        next();
        return;
      }
      const allowed =
        (req.method === "GET" && req.path === "/api/status") ||
        (req.method === "POST" &&
          (req.path === "/api/comparisons" ||
            req.path === "/api/comparisons/document")) ||
        (req.method === "GET" &&
          /^\/api\/comparisons\/[0-9a-f-]{36}$/.test(req.path));
      if (!allowed) {
        res.status(403).json({ error: "Blocked by Yente container proxy ACL" });
        return;
      }
      next();
    });
    proxyApp.use(appInstance);
    const proxyUrl = await listenServer(proxyApp);

    const opened = await runWorktreeCli([
      "edit",
      target,
      "--title",
      "Synthetic agent guide",
      "--autosave",
      target,
      "--server",
      proxyUrl,
    ]);
    expect(opened.code, opened.stderr).toBe(0);
    const openedEvent = opened.events.find(
      (event) => event.event === "comparison.opened",
    );
    expect(openedEvent?.url).toBeTruthy();

    // Confirm /state and /reconcile remain blocked behind the proxy ACL.
    const stateRes = await request(proxyUrl).get(
      `/api/comparisons/${openedEvent.comparisonId}/state`,
    );
    expect(stateRes.status).toBe(403);
    const reconcileRes = await request(proxyUrl)
      .post(`/api/comparisons/${openedEvent.comparisonId}/reconcile`)
      .send({});
    expect(reconcileRes.status).toBe(403);

    // Seed an anchored comment & suggestion on the backing server (representing a human session).
    const annotatedWithSuggestion = `${annotatedDraft.replace(
      "Second paragraph to edit cleanly.",
      "Second paragraph {~~to edit~>for editing~~}{#s1} cleanly.",
    )}\n---\ncomments:\n  c1:\n    by: reviewer\n    at: "2026-01-01T00:00:00.000Z"\nsuggestions:\n  s1:\n    by: AI\n    at: "2026-01-01T00:00:00.000Z"\n`;
    const seeded = await request(directUrl)
      .post(`/api/comparisons/${openedEvent.comparisonId}/draft`)
      .send({
        revision: openedEvent.comparison.revision,
        markdown: annotatedWithSuggestion,
        cleanMarkdown: initialDisk,
        decisions: {},
        reviewComments: [comment],
      });
    expect(seeded.status).toBe(200);

    // With no browser open, the agent atomically edits a different paragraph directly on disk.
    const nextDisk = initialDisk.replace(
      "# Synthetic Guide",
      "# Synthetic Guide Revised",
    );
    const staging = path.join(root, ".synthetic-guide.tmp");
    fs.writeFileSync(staging, nextDisk);
    fs.renameSync(staging, target);

    const readResult = await runWorktreeCli([
      "comparison",
      openedEvent.url,
      "--read",
    ]);
    expect(readResult.code, readResult.stderr).toBe(0);
    const readComparison = readResult.events[0]?.comparison;
    expect(readComparison).toMatchObject({
      targetChanged: false,
      liveSourceChanged: false,
      savedText: nextDisk,
      draft: {
        cleanMarkdown: nextDisk,
        markdown: expect.stringContaining("# Synthetic Guide Revised"),
      },
      reviewComments: [comment],
    });
    expect(readComparison.revision).toBeGreaterThan(seeded.body.revision);
    expect(
      extractRoughdraftReviewIndex(readComparison.draft.markdown)
        .items.map((item) => item.id)
        .sort(),
    ).toEqual(["c1", "s1"]);

    // Subsequent reopen via `roughdraft edit` converges on the exact same review without going stale.
    const secondEdit = await runWorktreeCli([
      "edit",
      target,
      "--autosave",
      target,
      "--server",
      proxyUrl,
    ]);
    expect(secondEdit.code, secondEdit.stderr).toBe(0);
    const reopenedEvent = secondEdit.events.find(
      (event) => event.event === "comparison.opened",
    );
    expect(reopenedEvent.comparisonId).toBe(openedEvent.comparisonId);
    expect(reopenedEvent.comparison.savedText).toBe(nextDisk);
    expect(reopenedEvent.comparison.targetChanged).toBe(false);
  });

  it("detaches displaced comments and retires displaced attributed suggestions without silent loss on GET", async () => {
    const baseText =
      "First sentence anchored here.\n\nSecond paragraph has original text.\n\nThird stays intact.\n";
    fs.writeFileSync(target, baseText);
    const opened = await api()
      .post("/api/comparisons/document")
      .send({ targetPath: target, autosave: target });
    expect(opened.status).toBe(201);
    const { id } = opened.body;

    const draftMarkdown =
      'First sentence {==anchored here==}{>>Tighten wording.<<}{#c1}.\n\nSecond paragraph has {~~original text~>proposed wording~~}{#s1}.\n\nThird stays intact.\n\n---\ncomments:\n  c1:\n    by: reviewer\n    at: "2026-01-01T00:00:00.000Z"\nsuggestions:\n  s1:\n    by: AI\n    at: "2026-01-01T00:00:00.000Z"\n';
    const updatedDraft = await api()
      .post(`/api/comparisons/${id}/draft`)
      .send({
        revision: opened.body.revision,
        markdown: draftMarkdown,
        cleanMarkdown: baseText,
        decisions: {},
        reviewComments: [
          {
            id: "c1",
            changeId: "document",
            content: "Tighten wording.",
            createdAt: "2026-01-01T00:00:00.000Z",
            authorType: "user",
            authorId: "reviewer",
          },
        ],
      });
    expect(updatedDraft.status).toBe(200);

    const rewritten =
      "First sentence completely rewritten.\n\nSecond paragraph completely replaced.\n\nThird stays intact.\n";
    fs.writeFileSync(target, rewritten);
    const stats = fs.statSync(target);
    fs.utimesSync(
      target,
      new Date(stats.atimeMs + 2000),
      new Date(stats.mtimeMs + 2000),
    );

    const read = await api().get(`/api/comparisons/${id}`);
    expect(read.status).toBe(200);
    expect(read.body.targetChanged).toBe(false);
    expect(read.body.savedText).toBe(rewritten);
    expect(read.body.draft.cleanMarkdown).toBe(rewritten);
    expect(cleanRoughdraftMarkdown(read.body.draft.markdown)).toBe(rewritten);
    expect(read.body.reviewComments).toEqual([
      expect.objectContaining({
        id: "c1",
        content: "Tighten wording.",
        scope: "document",
        changeId: "document",
        originalQuote: "anchored here",
        detachedReason: expect.any(String),
      }),
    ]);
    expect(read.body.outdatedSuggestions).toEqual([
      expect.objectContaining({
        id: "s1",
        originalText: "original text",
        proposedText: "proposed wording",
        authorType: "ai",
      }),
    ]);
  });

  it("keeps autosave none isolation, pendingPublication guards, documentRoot isolation, and revision 409 checks intact", async () => {
    // 1. autosave: "none" must NOT auto-adopt disk changes on GET.
    const unbound = await api()
      .post("/api/comparisons/document")
      .send({ targetPath: target, autosave: "none" });
    expect(unbound.status).toBe(201);
    fs.writeFileSync(target, `${initialDisk}\nAdded on disk.\n`);
    const stats = fs.statSync(target);
    fs.utimesSync(
      target,
      new Date(stats.atimeMs + 2000),
      new Date(stats.mtimeMs + 2000),
    );
    const unboundRead = await api().get(`/api/comparisons/${unbound.body.id}`);
    expect(unboundRead.status).toBe(200);
    expect(unboundRead.body.targetChanged).toBe(true);
    expect(unboundRead.body.liveSourceChanged).toBe(true);
    expect(unboundRead.body.savedText).toBe(initialDisk);

    // 2. Stale revision POST /draft returns 409; path outside documentRoot is rejected; pendingPublication guards GET.
    const boundFile = path.join(root, "bound.md");
    fs.writeFileSync(boundFile, initialDisk);
    const openedBound = await api()
      .post("/api/comparisons/document")
      .send({ targetPath: boundFile, autosave: boundFile });
    expect(openedBound.status).toBe(201);

    const staleDraft = await api()
      .post(`/api/comparisons/${openedBound.body.id}/draft`)
      .send({
        revision: openedBound.body.revision - 1,
        markdown: "Stale edit",
        cleanMarkdown: "Stale edit",
        decisions: {},
        reviewComments: [],
      });
    expect(staleDraft.status).toBe(409);

    const outsidePath = path.join(temporaryParent, "outside-secret.md");
    fs.writeFileSync(outsidePath, "# Secret outside workspace");
    try {
      const outside = await api()
        .post("/api/comparisons/document")
        .send({ targetPath: outsidePath });
      expect(outside.status).toBe(403);
    } finally {
      fs.rmSync(outsidePath, { force: true });
    }

    const recordPath = path.join(
      root,
      "comparisons",
      `${openedBound.body.id}.json`,
    );
    const stored = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    stored.pendingPublication = {
      owner: "test-owner",
      processInstance: "test-epoch",
      operation: {
        operationId: "op-pending-1",
        operationSequence: 1,
        pageInstanceId: "page-1",
        operationContext: {
          owner: "test-owner",
          epoch: "test-epoch",
          acceptUntil: Date.now() + 60_000,
        },
      },
      startedAt: Date.now(),
      draft: {
        markdown: initialDisk,
        cleanMarkdown: initialDisk,
        decisions: {},
      },
      path: boundFile,
      expectedDisk: {
        path: boundFile,
        version: openedBound.body.destinationVersion ?? null,
        hash: null,
        text: initialDisk,
        availability: "available",
      },
      writeFile: true,
      reason: "sync",
      localGeneration: 1,
      submittedSignature: "sig",
    };
    fs.writeFileSync(recordPath, `${JSON.stringify(stored)}\n`);
    fs.writeFileSync(
      boundFile,
      `${initialDisk}\nDisk edit during publication.\n`,
    );
    const readDuringPub = await api().get(
      `/api/comparisons/${openedBound.body.id}`,
    );
    expect(readDuringPub.status).toBe(200);
    expect(readDuringPub.body.savedText).toBe(initialDisk);
    expect(
      JSON.parse(fs.readFileSync(recordPath, "utf8")).pendingPublication,
    ).toBeDefined();
  });

  it("invalidates DocumentWatcherRegistry and emits SSE change immediately on GET when disk dir is unobservable", async () => {
    const watcher = new DocumentWatcherRegistry({
      unobservablePaths: [root],
      degradedConsistencyMs: 10_000,
      consistencyMs: 10_000,
    });
    host?.dispose();
    host = createApp({
      homeDir: root,
      assetRoot: root,
      comparisonsDir: path.join(root, "comparisons"),
      staticDirPath: root,
      watchers: watcher,
    });

    const stream = new AbortController();
    try {
      const origin = await listenServer(host.app);
      const opened = await request(origin)
        .post("/api/comparisons/document")
        .send({ targetPath: target, autosave: target });
      expect(opened.status).toBe(201);
      const { id, revision } = opened.body as { id: string; revision: number };

      const response = await fetch(
        `${origin}/api/comparisons/events?ids=${id}&protocol=1`,
        { signal: stream.signal },
      );
      expect(response.status).toBe(200);
      if (!response.body) throw new Error("Expected SSE stream body");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const nextHint = async (timeoutMs: number) => {
        const timer = setTimeout(() => stream.abort(), timeoutMs);
        try {
          for (;;) {
            while (buffer.includes("\n\n")) {
              const boundary = buffer.indexOf("\n\n");
              const frame = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              if (!frame.includes("event: change")) continue;
              const line = frame
                .split("\n")
                .find((entry) => entry.startsWith("data: "));
              if (line) return JSON.parse(line.slice(6));
            }
            const chunk = await reader.read();
            if (chunk.done) throw new Error("SSE stream closed");
            buffer += decoder.decode(chunk.value, { stream: true });
          }
        } finally {
          clearTimeout(timer);
        }
      };

      expect((await nextHint(2000)).reason).toBe("initial");

      const updatedDisk = initialDisk.replace(
        "Second paragraph to edit cleanly.",
        "Second paragraph updated on unobservable disk.",
      );
      fs.writeFileSync(target, updatedDisk);
      const stats = fs.statSync(target);
      fs.utimesSync(
        target,
        new Date(stats.atimeMs + 2000),
        new Date(stats.mtimeMs + 2000),
      );

      const getRes = await request(origin).get(`/api/comparisons/${id}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.revision).toBe(revision + 1);

      const hint = await nextHint(500);
      expect(hint.revision).toBe(revision + 1);
    } finally {
      stream.abort();
      watcher.close();
    }
  });
});
