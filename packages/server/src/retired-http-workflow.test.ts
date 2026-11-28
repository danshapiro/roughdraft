import fs from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./index.js";

const temporaryRoot = fileURLToPath(
  new URL("../../../.test-tmp/", import.meta.url),
);
const original =
  '# Existing document\r\n\r\n{>>Keep this feedback<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}\r\n';

describe("retired inline HTTP review workflow", () => {
  let root: string;
  let documentPath: string;
  let host: ReturnType<typeof createApp>;
  const hosts: ReturnType<typeof createApp>[] = [];
  const servers: Server[] = [];

  beforeEach(() => {
    fs.mkdirSync(temporaryRoot, { recursive: true });
    root = fs.mkdtempSync(path.join(temporaryRoot, "retired-http-"));
    documentPath = path.join(root, "draft.md");
    fs.writeFileSync(documentPath, original);
    host = createApp({
      homeDir: root,
      comparisonsDir: path.join(root, "comparisons"),
      staticDirPath: root,
    });
    hosts.push(host);
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    for (const app of hosts.splice(0)) app.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function configuredHost(fields: {
    allowLocalFiles?: boolean;
    remoteDocumentToken?: string;
  }) {
    const configured = createApp({
      homeDir: root,
      comparisonsDir: path.join(root, "comparisons"),
      staticDirPath: root,
      ...fields,
    });
    hosts.push(configured);
    return configured.app;
  }

  function expectRetired(response: request.Response) {
    expect(response.status).toBe(410);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.body.error).toContain("roughdraft edit");
    expect(response.body.error).toContain("roughdraft comparison");
    expect(response.body).not.toHaveProperty("event");
    expect(response.body).not.toHaveProperty("delivered");
  }

  it("refuses inline completion without adding an overall comment or changing saved modern review data", async () => {
    const opened = await request(host.app)
      .post("/api/comparisons/document")
      .send({ targetPath: documentPath, autosave: "none" });
    expect(opened.status).toBe(201);
    const recordPath = path.join(root, "comparisons", `${opened.body.id}.json`);
    const stored = fs.readFileSync(recordPath);

    const completion = await request(host.app).post("/api/review-events").send({
      projectPath: root,
      path: "draft.md",
      overallComment: "This old handoff must not be saved.",
    });

    expectRetired(completion);
    expect(fs.readFileSync(documentPath, "utf8")).toBe(original);
    expect(fs.readFileSync(recordPath)).toEqual(stored);
    const modern = await request(host.app).get(
      `/api/comparisons/${opened.body.id}`,
    );
    expect(modern.status).toBe(200);
    expect(modern.body.feedback).toBeNull();
    expect(modern.body.reviewComments).toEqual(opened.body.reviewComments);
  });

  it.each([
    ["post", "/api/review-events/watch"],
    ["get", "/api/review-events/status"],
    ["post", "/api/open-request"],
  ] as const)("retires %s %s instead of waiting or delivering an old window event", async (method, route) => {
    const response = await request(host.app)
      [method](route)
      .query({ projectPath: root, path: "draft.md" })
      .send({
        projectPath: root,
        path: "draft.md",
        timeoutSeconds: 0,
        batchWindowSeconds: 0,
        url: "http://localhost/?path=draft.md",
      });

    expectRetired(response);
    expect(fs.readFileSync(documentPath, "utf8")).toBe(original);
  });

  it("returns a completed migration response instead of opening the old window event stream", async () => {
    const server = createServer(host.app);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/open-requests?path=${encodeURIComponent(documentPath)}`,
      { signal: AbortSignal.timeout(1500) },
    );
    try {
      expect(response.status).toBe(410);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect((await response.json()).error).toContain("roughdraft edit");
    } finally {
      await response.body?.cancel().catch(() => undefined);
    }
  });

  it.each([
    ["post", "/api/remote-document"],
    ["get", "/api/remote-document/previous-session"],
    ["put", "/api/remote-document/previous-session"],
    ["get", "/api/remote-document/previous-session/events?role=viewer"],
  ] as const)("retires %s %s without registering or mirroring document content", async (method, route) => {
    const response = await request(host.app)[method](route).send({
      sessionId: "previous-session",
      originPath: documentPath,
      content: "# This remote write must not happen\n",
    });

    expectRetired(response);
    expect(response.body).not.toHaveProperty("content");
    expect(response.body).not.toHaveProperty("viewerUrl");
    expect(fs.readFileSync(documentPath, "utf8")).toBe(original);
  });

  it("preserves remote token authentication before returning retirement guidance", async () => {
    const app = configuredHost({ remoteDocumentToken: "test-token" });
    for (const authorization of [undefined, "Bearer wrong-token"]) {
      const attempt = request(app).post("/api/remote-document");
      if (authorization) attempt.set("Authorization", authorization);
      expect((await attempt.send({ content: "Do not save" })).status).toBe(401);
    }
    expect(
      (
        await request(app)
          .get("/api/remote-document/previous-session")
          .query({ token: "test-token" })
      ).status,
    ).toBe(401);

    expectRetired(
      await request(app)
        .post("/api/remote-document")
        .set("Authorization", "Bearer test-token")
        .send({
          sessionId: "auth",
          originPath: documentPath,
          content: "No write",
        }),
    );
    expectRetired(
      await request(app)
        .get("/api/remote-document/previous-session/events")
        .query({ token: "test-token" }),
    );
    expect(fs.readFileSync(documentPath, "utf8")).toBe(original);
  });

  it("keeps shared file reads and writes unavailable on a network-bound host even with the remote token", async () => {
    const app = configuredHost({
      remoteDocumentToken: "test-token",
      allowLocalFiles: false,
    });
    const file = `/api/markdown-file?projectPath=${encodeURIComponent(root)}&path=draft.md`;
    for (const authorization of [undefined, "Bearer test-token"]) {
      const read = request(app).get(file);
      const write = request(app).put(file);
      const modern = request(app).post("/api/comparisons/document");
      if (authorization) {
        read.set("Authorization", authorization);
        write.set("Authorization", authorization);
        modern.set("Authorization", authorization);
      }
      expect((await read).status).toBe(403);
      expect((await write.send({ content: "Do not save" })).status).toBe(403);
      expect((await modern.send({ targetPath: documentPath })).status).toBe(
        403,
      );
    }
    expect(fs.readFileSync(documentPath, "utf8")).toBe(original);
  });

  it("returns retirement guidance on a network host without exposing local content", async () => {
    const app = configuredHost({ allowLocalFiles: false });
    expectRetired(
      await request(app).post("/api/review-events").send({
        projectPath: root,
        path: "draft.md",
        overallComment: "No write",
      }),
    );
    expectRetired(await request(app).get("/api/open-requests"));
    expect(fs.readFileSync(documentPath, "utf8")).toBe(original);
  });

  it("stops advertising remote document sessions while retaining modern review capability", async () => {
    const response = await request(host.app).get("/api/status");
    expect(response.status).toBe(200);
    expect(response.body.capabilities.remoteDocuments).not.toBe(true);
    expect(response.body.capabilities.fileComparisons).toBe(true);
  });
});
