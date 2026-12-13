import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createApp, loadSourceFilesConfig } from "./index.js";
import { RoutedFileAccess } from "./file-access.js";
import { startSourceFileService } from "./source-file-service.js";

let root: string;
const stops: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  const base = path.resolve(import.meta.dirname, "../../../.test-tmp");
  fs.mkdirSync(base, { recursive: true });
  root = fs.mkdtempSync(path.join(base, "sfa-"));
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(kind: "file" | "directory" = "file") {
  const local = path.join(root, "mounted");
  const original = path.join(root, "host");
  fs.mkdirSync(local);
  fs.mkdirSync(original);
  fs.writeFileSync(path.join(local, "note.md"), "Stale mounted copy");
  fs.writeFileSync(path.join(original, "note.md"), "# Actual original\n");
  const sourcePath =
    kind === "file" ? path.join(original, "note.md") : original;
  const localPath = kind === "file" ? path.join(local, "note.md") : local;
  const socketPath = path.join(root, "s.sock");
  const service = await startSourceFileService({
    sourceId: "host",
    socketPath,
    stateDirectory: path.join(root, "operations"),
    grants: [{ path: sourcePath, kind }],
  });
  stops.push(() => service.close());
  const hosted = createApp({
    homeDir: root,
    comparisonsDir: path.join(root, "reviews"),
    sourceFiles: [
      {
        sourceId: "host",
        socketPath,
        mappings: [{ localPath, sourcePath, kind }],
      },
    ],
  });
  stops.push(() => hosted.dispose());
  return { ...hosted, local, original, localPath, socketPath, service };
}

test("Markdown reads follow authoritative source replacement and never use stale mounted bytes", async () => {
  const { app, local, original } = await fixture();
  const get = () =>
    request(app)
      .get("/api/markdown-file")
      .query({ projectPath: local, path: "note.md" });
  expect((await get()).body.content).toBe("# Actual original\n");
  fs.writeFileSync(
    path.join(original, "replacement"),
    "# Replaced by another application\n",
  );
  fs.renameSync(
    path.join(original, "replacement"),
    path.join(original, "note.md"),
  );
  expect((await get()).body.content).toBe(
    "# Replaced by another application\n",
  );
  expect(fs.readFileSync(path.join(local, "note.md"), "utf8")).toBe(
    "Stale mounted copy",
  );
});

test("derived page IDs cannot read or write an obsolete exact-file mount", async () => {
  const { app, local, original } = await fixture();
  const url = `/api/pages/note?projectPath=${encodeURIComponent(local)}`;
  expect((await request(app).get(url)).status).toBe(409);
  expect(
    (await request(app).put(url).send({ content: "Wrong native write" }))
      .status,
  ).toBe(409);
  expect((await request(app).delete(url)).status).toBe(409);
  expect(fs.readFileSync(path.join(local, "note.md"), "utf8")).toBe(
    "Stale mounted copy",
  );
  expect(fs.readFileSync(path.join(original, "note.md"), "utf8")).toBe(
    "# Actual original\n",
  );
});

test("aggregate APIs refuse stale directories containing an exact-file mapping", async () => {
  const { app, local } = await fixture();
  for (const route of [
    "/api/pages",
    "/api/file-tree",
    "/api/directories",
    "/api/fs/list",
  ]) {
    const response = await request(app)
      .get(route)
      .query({ projectPath: local, path: local });
    expect(response.status, route).toBe(409);
  }
  expect(
    (
      await request(app)
        .get("/api/review-index")
        .query({ projectPath: local, path: "note.md" })
    ).status,
  ).toBe(409);
  expect(
    (
      await request(app)
        .get("/api/markdown-file/events")
        .query({ projectPath: local, path: "note.md" })
    ).status,
  ).toBe(409);
  expect(
    (
      await request(app)
        .post("/api/pages")
        .send({ projectPath: local, content: "New" })
    ).status,
  ).toBe(409);
});

test("body paths and upload destinations never mutate a connected source namespace natively", async () => {
  const { app, local } = await fixture("directory");
  for (const route of ["/api/project/open", "/api/project/create"]) {
    expect(
      (
        await request(app)
          .post(route)
          .send({ path: path.join(local, "new-folder") })
      ).status,
      route,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post(route)
          .send({
            path: path.relative(process.cwd(), path.join(local, "new-folder")),
          })
      ).status,
      `${route} relative path`,
    ).toBe(409);
  }
  expect(
    (
      await request(app)
        .post("/api/assets")
        .send({ projectPath: local, filename: "image.png", dataBase64: "YWJj" })
    ).status,
  ).toBe(409);
  expect(fs.existsSync(path.join(local, "new-folder"))).toBe(false);
  expect(fs.existsSync(path.join(local, ".roughdraft-assets"))).toBe(false);
  expect(
    (
      await request(app).put("/api/markdown-file").send({
        projectPath: local,
        path: "note.md",
        content: "Body-only write",
      })
    ).status,
  ).toBe(409);
});

test("a secondary managed path cannot be ignored while another field selects a native file", async () => {
  const { app, local, localPath } = await fixture();
  const native = path.join(root, "native");
  fs.mkdirSync(native);
  fs.writeFileSync(path.join(native, "note.md"), "Native bytes");
  for (const extra of [
    { absolutePath: localPath },
    { projectPath: local },
    { path: localPath },
  ]) {
    const response = await request(app)
      .put("/api/markdown-file")
      .query({ projectPath: native, path: "note.md" })
      .send({ ...extra, content: "Ignored managed field" });
    expect(response.status).toBe(409);
  }
  expect(fs.readFileSync(path.join(native, "note.md"), "utf8")).toBe(
    "Native bytes",
  );
});

test("a native symlink to a routed mount cannot bypass the source provider", async () => {
  const { app, localPath } = await fixture();
  const native = path.join(root, "native");
  fs.mkdirSync(native);
  fs.symlinkSync(localPath, path.join(native, "alias.md"));
  for (const route of ["/api/markdown-file", "/api/files", "/api/pages"])
    expect(
      (
        await request(app)
          .get(route)
          .query({ projectPath: native, path: "alias.md" })
      ).status,
    ).toBe(409);
  expect(
    (await request(app).get("/api/pages").query({ projectPath: native }))
      .status,
  ).toBe(409);
  expect(
    (
      await request(app)
        .put("/api/markdown-file")
        .query({ projectPath: native, path: "alias.md" })
        .send({ content: "Native bypass" })
    ).status,
  ).toBe(409);
  expect(fs.readFileSync(localPath, "utf8")).toBe("Stale mounted copy");
});

test("binary assets use the source provider and denied siblings never fall back to native bytes", async () => {
  const { app, local, original } = await fixture("directory");
  const bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
  fs.writeFileSync(path.join(original, "image.png"), bytes);
  fs.writeFileSync(path.join(local, "image.png"), "Stale PNG");
  const image = await request(app)
    .get("/api/files")
    .query({ projectPath: local, path: "image.png" });
  expect(image.status).toBe(200);
  expect(image.body).toEqual(bytes);
  fs.writeFileSync(path.join(root, "secret.png"), "Private");
  fs.symlinkSync(
    path.join(root, "secret.png"),
    path.join(original, "denied.png"),
  );
  fs.writeFileSync(path.join(local, "denied.png"), "Stale secret");
  const denied = await request(app)
    .get("/api/files")
    .query({ projectPath: local, path: "denied.png" });
  expect(denied.status).toBe(403);
  expect(denied.text).not.toContain("Stale secret");
});

test("site URLs cannot read a managed config or asset reached above the project directory", async () => {
  const { local, original, socketPath } = await fixture();
  const project = path.join(local, "content");
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(local, "static"));
  fs.writeFileSync(
    path.join(local, "hugo.toml"),
    'baseURL = "https://example.com/blog/"\n',
  );
  fs.writeFileSync(path.join(local, "static/chart.png"), "Obsolete site asset");
  for (const routed of ["hugo.toml", "static/chart.png"]) {
    const hosted = createApp({
      homeDir: root,
      comparisonsDir: path.join(root, "site-reviews"),
      sourceFiles: [
        {
          sourceId: "host",
          socketPath,
          mappings: [
            {
              localPath: path.join(local, routed),
              sourcePath: path.join(original, routed),
              kind: "file",
            },
          ],
        },
      ],
    });
    stops.push(() => hosted.dispose());
    const response = await request(hosted.app)
      .get("/api/files")
      .query({ projectPath: project, path: "/blog/chart.png" });
    expect(response.status, routed).toBe(409);
    expect(response.text).not.toBe("Obsolete site asset");
  }
});

test("unmapped native files stay usable and browser responses omit transport configuration", async () => {
  const { app, localPath, socketPath, service } = await fixture();
  const native = path.join(root, "native");
  fs.mkdirSync(native);
  fs.writeFileSync(path.join(native, "note.md"), "Native text");
  expect(
    (
      await request(app)
        .get("/api/markdown-file")
        .query({ projectPath: native, path: "note.md" })
    ).body.content,
  ).toBe("Native text");
  const inspected = await request(app)
    .get("/api/source-files/inspect")
    .query({ path: localPath });
  expect(inspected.status).toBe(200);
  expect(inspected.body.managed).toBe(true);
  expect(JSON.stringify(inspected.body)).not.toContain(socketPath);
  expect(JSON.stringify(inspected.body)).not.toContain("mappings");
  expect(JSON.stringify(inspected.body)).not.toContain("grants");
  await service.close();
  const disconnected = await request(app)
    .get("/api/source-files/inspect")
    .query({ path: localPath });
  expect(disconnected.body.snapshot.connection).toBe("disconnected");
  expect(JSON.stringify(disconnected.body)).not.toContain(socketPath);
});

test("unmanaged siblings of an exact-file source retain native read and write access", async () => {
  const { app, local, localPath, original, service } = await fixture();
  const sibling = path.join(local, "unrelated.md");
  fs.writeFileSync(sibling, "# Native sibling\n");
  await service.close();
  const query = { projectPath: local, path: "unrelated.md" };
  expect(
    (await request(app).get("/api/markdown-file").query(query)).body.content,
  ).toBe("# Native sibling\n");
  expect((await request(app).get("/api/files").query(query)).text).toBe(
    "# Native sibling\n",
  );
  const pageUrl = `/api/pages/unrelated?projectPath=${encodeURIComponent(local)}`;
  expect((await request(app).get(pageUrl)).body.content).toBe(
    "# Native sibling\n",
  );
  expect(
    (await request(app).get("/api/review-index").query(query)).status,
  ).toBe(200);
  expect(
    (
      await request(app)
        .put("/api/markdown-file")
        .query(query)
        .send({ content: "# Native save\n" })
    ).status,
  ).toBe(200);
  expect(fs.readFileSync(sibling, "utf8")).toBe("# Native save\n");
  expect(
    (await request(app).put(pageUrl).send({ content: "# Native page save\n" }))
      .status,
  ).toBe(200);
  expect(fs.readFileSync(sibling, "utf8")).toBe("# Native page save\n");
  expect((await request(app).delete(pageUrl)).status).toBe(200);
  expect(fs.existsSync(sibling)).toBe(false);
  expect(fs.readFileSync(localPath, "utf8")).toBe("Stale mounted copy");
  expect(fs.readFileSync(path.join(original, "note.md"), "utf8")).toBe(
    "# Actual original\n",
  );
});

test("configuration loading rejects absent or malformed sources instead of disabling routing", () => {
  const filename = path.join(root, "sources.json");
  for (const value of [
    null,
    {},
    { sources: null },
    { sources: {} },
    { sources: [{ sourceId: "host", socketPath: "/socket" }] },
  ]) {
    fs.writeFileSync(filename, JSON.stringify(value));
    expect(() => loadSourceFilesConfig(filename)).toThrow(/file source/i);
  }
  const sources = [
    {
      sourceId: "host",
      socketPath: "/socket",
      mappings: [
        { localPath: "/local", sourcePath: "/host", kind: "directory" },
      ],
    },
  ];
  fs.writeFileSync(filename, JSON.stringify({ sources }));
  expect(loadSourceFilesConfig(filename)).toEqual(sources);
  fs.writeFileSync(filename, "not JSON");
  expect(() => loadSourceFilesConfig(filename)).toThrow(/file source/i);
});

test("malformed source connections fail before a server can fall back to local files", () => {
  const invalid: unknown[] = [
    null,
    {},
    "sources",
    [{ sourceId: "host", socketPath: "/socket", mappings: [] }],
    [
      {
        sourceId: "host",
        socketPath: "/socket",
        mappings: [
          { localPath: "/mounted", sourcePath: "/original", kind: "unknown" },
        ],
      },
    ],
  ];
  for (const value of invalid)
    expect(() => new RoutedFileAccess(value as never)).toThrow(/file source/i);
});
