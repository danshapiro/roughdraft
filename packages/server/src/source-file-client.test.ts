import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RoutedFileAccess } from "./file-access.js";
import { SourceFileClient } from "./source-file-client.js";
import type {
  SourceFileRequest,
  SourceFileSnapshot,
} from "./source-file-protocol.js";

let root: string;
const stops: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  const base = path.resolve(import.meta.dirname, "../../../.test-tmp");
  fs.mkdirSync(base, { recursive: true });
  root = fs.mkdtempSync(path.join(base, "sfc-"));
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  fs.rmSync(root, { recursive: true, force: true });
});
function snapshot(filename: string): SourceFileSnapshot {
  try {
    const real = fs.realpathSync(filename);
    const stat = fs.statSync(real);
    const text = fs.readFileSync(real, "utf8");
    return {
      path: filename,
      resolvedPath: real,
      text,
      version: `${stat.ino}:${crypto.createHash("sha256").update(text).digest("hex")}`,
      mode: stat.mode & 0o7777,
      device: stat.dev,
      inode: stat.ino,
      exists: true,
      availability: "available",
    };
  } catch {
    return {
      path: filename,
      resolvedPath: null,
      text: null,
      version: null,
      mode: null,
      device: null,
      inode: null,
      exists: false,
      availability: "missing",
    };
  }
}
async function source(
  name: string,
  handler?: (request: SourceFileRequest) => unknown | Promise<unknown>,
) {
  const socketPath = path.join(root, `${name}.sock`);
  let epoch = "epoch-one";
  let count = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let input = "";
    socket.on("data", (data) => {
      input += data.toString();
      if (!input.includes("\n")) return;
      const request = JSON.parse(
        input.slice(0, input.indexOf("\n")),
      ) as SourceFileRequest;
      count++;
      void Promise.resolve(
        handler ? handler(request) : snapshot(request.path ?? ""),
      ).then((result) =>
        socket.end(
          `${JSON.stringify({ requestId: request.requestId, sourceId: name, epoch, ok: true, result })}\n`,
        ),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  stops.push(close);
  return {
    socketPath,
    close,
    epoch: (value: string) => {
      epoch = value;
    },
    count: () => count,
  };
}
function access(
  connections: ConstructorParameters<typeof RoutedFileAccess>[0],
  options?: ConstructorParameters<typeof RoutedFileAccess>[1],
) {
  const client = new RoutedFileAccess(connections, options);
  stops.push(() => client.stop());
  return client;
}

test("routes arbitrary original paths by source identity and never reads an obsolete local copy", async () => {
  const first = await source("first"),
    second = await source("second");
  const a = path.join(root, "first-original.md"),
    b = path.join(root, "second-original.md");
  fs.writeFileSync(a, "First actual original.\r\n");
  fs.writeFileSync(b, "Second original.");
  const obsolete = path.join(root, "obsolete.md");
  fs.writeFileSync(obsolete, "Obsolete mounted bytes");
  const files = access([
    {
      sourceId: "first",
      socketPath: first.socketPath,
      mappings: [{ localPath: obsolete, sourcePath: a, kind: "file" }],
    },
    {
      sourceId: "second",
      socketPath: second.socketPath,
      mappings: [
        { localPath: "/visible/second.md", sourcePath: b, kind: "file" },
      ],
    },
  ]);
  expect(files.inspect(obsolete).availability).toBe("unreadable");
  await files.refresh([obsolete, "/visible/second.md"]);
  expect(files.inspect(obsolete).text).toBe("First actual original.\r\n");
  expect(files.inspect(obsolete).path).toBe(obsolete);
  expect(files.inspect(obsolete).resolvedPath).toBe(obsolete);
  expect(files.sourceFor(obsolete)).toEqual({
    sourceId: "first",
    originalPath: a,
    resolvedPath: a,
  });
  expect(files.key(obsolete)).not.toBe(files.key("/visible/second.md"));
  fs.writeFileSync(`${a}.new`, "Replacement actual original.\n");
  fs.renameSync(`${a}.new`, a);
  await files.refresh([obsolete]);
  expect(files.inspect(obsolete).text).toBe("Replacement actual original.\n");
  expect(fs.readFileSync(obsolete, "utf8")).toBe("Obsolete mounted bytes");
});

test("rejects ambiguous mappings and honors a more specific mapping without prefix leakage", async () => {
  const first = await source("first"),
    second = await source("second");
  expect(() =>
    access([
      {
        sourceId: "first",
        socketPath: first.socketPath,
        mappings: [
          { localPath: "/visible", sourcePath: root, kind: "directory" },
        ],
      },
      {
        sourceId: "second",
        socketPath: second.socketPath,
        mappings: [
          { localPath: "/visible", sourcePath: root, kind: "directory" },
        ],
      },
    ]),
  ).toThrow(/ambiguous/i);
  const files = access([
    {
      sourceId: "first",
      socketPath: first.socketPath,
      mappings: [
        { localPath: "/visible", sourcePath: root, kind: "directory" },
      ],
    },
    {
      sourceId: "second",
      socketPath: second.socketPath,
      mappings: [
        {
          localPath: "/visible/special.md",
          sourcePath: path.join(root, "other.md"),
          kind: "file",
        },
      ],
    },
  ]);
  expect(files.manages("/visible-other/document.md")).toBe(false);
  expect(files.sourceFor("/visible/special.md")?.sourceId).toBe("second");
  expect(files.sourceFor("/visible/sub/file.md")).toEqual({
    sourceId: "first",
    originalPath: path.join(root, "sub/file.md"),
  });
});

test("disconnect makes cached data unavailable without falling back to locally readable bytes", async () => {
  const host = await source("host");
  const target = path.join(root, "source.md");
  fs.writeFileSync(target, "Host bytes");
  const files = access([
    {
      sourceId: "host",
      socketPath: host.socketPath,
      mappings: [{ localPath: target, sourcePath: target, kind: "file" }],
    },
  ]);
  await files.refresh([target]);
  expect(files.inspect(target).availability).toBe("available");
  await host.close();
  await files.refresh([target]);
  expect(files.inspect(target)).toMatchObject({
    availability: "unreadable",
    text: null,
    version: null,
    connection: "disconnected",
  });
  expect(files.inspect(target).error).toMatch(/paused|unavailable/i);
});

test("epochs invalidate other cached paths and active subscriptions follow authoritative replacement", async () => {
  const host = await source("host");
  const a = path.join(root, "a.md"),
    b = path.join(root, "b.md");
  fs.writeFileSync(a, "Before");
  fs.writeFileSync(b, "Other");
  const files = access(
    [
      {
        sourceId: "host",
        socketPath: host.socketPath,
        mappings: [
          { localPath: "/visible", sourcePath: root, kind: "directory" },
        ],
      },
    ],
    { pollIntervalMs: 20 },
  );
  await files.refresh(["/visible/a.md", "/visible/b.md"]);
  const notices: string[] = [];
  const unsubscribe = files.subscribe("/visible/a.md", () =>
    notices.push(files.inspect("/visible/a.md").text ?? "missing"),
  );
  fs.writeFileSync(`${a}.new`, "After replacement");
  fs.renameSync(`${a}.new`, a);
  await vi.waitFor(() => expect(notices).toContain("After replacement"));
  host.epoch("epoch-two");
  await files.refresh(["/visible/a.md"]);
  expect(files.inspect("/visible/a.md").epoch).toBe("epoch-two");
  expect(files.inspect("/visible/b.md").availability).toBe("unreadable");
  unsubscribe();
  const count = host.count();
  await new Promise((resolve) => setTimeout(resolve, 70));
  expect(host.count()).toBeLessThanOrEqual(count + 1);
});

test("bounds hanging requests and stop closes pending socket work", async () => {
  const host = await source("host", () => new Promise(() => {}));
  const client = new SourceFileClient(
    { sourceId: "host", socketPath: host.socketPath },
    { timeoutMs: 40 },
  );
  stops.push(() => client.stop());
  await expect(
    client.request({ method: "inspect", path: "/file.md" }),
  ).rejects.toThrow(/timed out/i);
  const pending = client.request({ method: "inspect", path: "/file.md" });
  client.stop();
  await expect(pending).rejects.toThrow(/stopped/i);
});

test("publish/status/resolve retain source operation identity and map snapshots to the local namespace", async () => {
  const target = path.join(root, "original.md");
  fs.writeFileSync(target, "Before");
  const sent: SourceFileRequest[] = [];
  const host = await source("host", (request) => {
    sent.push(request);
    if (request.method === "inspect") return snapshot(target);
    return {
      operationId: request.operationId,
      status: "committed",
      snapshot: snapshot(target),
      publishedVersion: "published-proof",
      payloadHash: "payload",
    };
  });
  const files = access([
    {
      sourceId: "host",
      socketPath: host.socketPath,
      mappings: [
        { localPath: "/visible/file.md", sourcePath: target, kind: "file" },
      ],
    },
  ]);
  await files.refresh(["/visible/file.md"]);
  const result = await files.publish("/visible/file.md", {
    operationId: "save-one",
    expectedVersion: files.inspect("/visible/file.md").version,
    content: "After",
    expiresAt: Date.now() + 10000,
  });
  expect(result).toMatchObject({
    operationId: "save-one",
    status: "committed",
    publishedVersion: "published-proof",
    snapshot: {
      path: "/visible/file.md",
      originalPath: target,
      sourceId: "host",
    },
  });
  await files.status("/visible/file.md", "save-one");
  const resolveDeadline = Date.now() + 20000;
  await files.resolve("/visible/file.md", "save-one", resolveDeadline);
  expect(sent.at(-1)?.expiresAt).toBe(resolveDeadline);
  await files.ack("/visible/file.md", "save-one");
  expect(
    sent
      .filter((item) => item.method !== "inspect")
      .map((item) => [item.method, item.operationId, item.path]),
  ).toEqual([
    ["publish", "save-one", target],
    ["status", "save-one", target],
    ["resolve", "save-one", target],
    ["ack", "save-one", target],
  ]);
});

test("an initially authorized source alias keeps its logical local name and exposes the canonical source identity", async () => {
  const { startSourceFileService } = await import("./source-file-service.js");
  const target = path.join(root, "original.md");
  const alias = path.join(root, "allowed-alias.md");
  fs.writeFileSync(target, "Authorized alias bytes");
  fs.symlinkSync(target, alias);
  const socketPath = path.join(root, "alias.sock");
  const service = await startSourceFileService({
    sourceId: "alias-source",
    socketPath,
    stateDirectory: path.join(root, "alias-state"),
    grants: [{ path: alias, kind: "file" }],
  });
  stops.push(() => service.close());
  const files = access([
    {
      sourceId: "alias-source",
      socketPath,
      mappings: [
        { localPath: "/connected/alias.md", sourcePath: alias, kind: "file" },
      ],
    },
  ]);
  expect(files.sourceFor("/unmanaged/file.md")).toBeUndefined();
  await files.refresh("/connected/alias.md");
  expect(files.inspect("/connected/alias.md")).toMatchObject({
    resolvedPath: "/connected/alias.md",
    sourceResolvedPath: target,
    availability: "available",
    text: "Authorized alias bytes",
  });
  expect(files.sourceFor("/connected/alias.md")).toMatchObject({
    sourceId: "alias-source",
    originalPath: alias,
    resolvedPath: target,
  });
});

test("the real source service preserves originals through publication, lost-result resolution and service restart", async () => {
  const { startSourceFileService } = await import("./source-file-service.js");
  const target = path.join(root, "unrelated file.md");
  const sibling = path.join(root, "credential.txt");
  fs.writeFileSync(target, "# Before\r\n", { mode: 0o640 });
  fs.writeFileSync(sibling, "private sibling");
  const config = {
    sourceId: "actual-source",
    socketPath: path.join(root, "real.sock"),
    stateDirectory: path.join(root, "state"),
    grants: [{ path: target, kind: "file" as const }],
  };
  let service = await startSourceFileService(config);
  stops.push(() => service.close());
  const files = access([
    {
      sourceId: config.sourceId,
      socketPath: config.socketPath,
      mappings: [
        { localPath: "/visible/file.md", sourcePath: target, kind: "file" },
        {
          localPath: "/visible/sibling.txt",
          sourcePath: sibling,
          kind: "file",
        },
      ],
    },
  ]);
  await files.refresh(["/visible/file.md", "/visible/sibling.txt"]);
  expect(files.inspect("/visible/sibling.txt").availability).toBe("unreadable");
  const initial = files.inspect("/visible/file.md");
  const published = await files.publish("/visible/file.md", {
    operationId: "actual-save",
    expectedVersion: initial.version,
    content: "# Published\r\n",
    expiresAt: Date.now() + 30000,
  });
  expect(published.status).toBe("committed");
  expect(fs.readFileSync(target, "utf8")).toBe("# Published\r\n");
  expect(fs.statSync(target).mode & 0o777).toBe(0o640);
  fs.writeFileSync(`${target}.new`, "# Newer outside writer\n", {
    mode: 0o640,
  });
  fs.renameSync(`${target}.new`, target);
  await service.close();
  service = await startSourceFileService(config);
  const resolved = await files.resolve("/visible/file.md", "actual-save");
  expect(resolved.status).toBe("committed");
  expect(resolved.publishedVersion).toBe(published.publishedVersion);
  expect(resolved.snapshot?.text).toBe("# Newer outside writer\n");
  expect(fs.readFileSync(target, "utf8")).toBe("# Newer outside writer\n");
  const fenced = await files.resolve("/visible/file.md", "late-save");
  expect(fenced.status).toBe("rejected");
  const late = await files.publish("/visible/file.md", {
    operationId: "late-save",
    expectedVersion: resolved.snapshot?.version ?? null,
    content: "Never publish late",
    expiresAt: Date.now() + 30000,
  });
  expect(late.status).toBe("rejected");
  expect(fs.readFileSync(target, "utf8")).toBe("# Newer outside writer\n");
});

test("binary assets use the same source grant without exposing adjacent files", async () => {
  const { startSourceFileService } = await import("./source-file-service.js");
  const image = path.join(root, "chart.png"),
    other = path.join(root, "secret.bin");
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0, 255]);
  fs.writeFileSync(image, bytes);
  fs.writeFileSync(other, "No adjacent access");
  const config = {
    sourceId: "asset-source",
    socketPath: path.join(root, "asset.sock"),
    stateDirectory: path.join(root, "state"),
    grants: [{ path: image, kind: "file" as const }],
  };
  const service = await startSourceFileService(config);
  stops.push(() => service.close());
  const files = access([
    {
      sourceId: config.sourceId,
      socketPath: config.socketPath,
      mappings: [
        { localPath: "/visible/chart.png", sourcePath: image, kind: "file" },
        { localPath: "/visible/secret.bin", sourcePath: other, kind: "file" },
      ],
    },
  ]);
  const result = await files.readBytes("/visible/chart.png");
  expect(result.content).toEqual(bytes);
  expect(result.snapshot.path).toBe("/visible/chart.png");
  expect(result.snapshot.hash).toBe(
    crypto.createHash("sha256").update(bytes).digest("hex"),
  );
  await expect(files.readBytes("/visible/secret.bin")).rejects.toMatchObject({
    status: 403,
  });
});

test("wrong source identity never becomes authoritative and observation count is bounded", async () => {
  const host = await source("actual");
  const wrong = access([
    {
      sourceId: "configured-wrong",
      socketPath: host.socketPath,
      mappings: [
        { localPath: "/visible/file.md", sourcePath: "/file.md", kind: "file" },
      ],
    },
  ]);
  await wrong.refresh(["/visible/file.md"]);
  expect(wrong.inspect("/visible/file.md").availability).toBe("unreadable");
  expect(wrong.inspect("/visible/file.md").error).toMatch(/identity/i);
  const bounded = access(
    [
      {
        sourceId: "actual",
        socketPath: host.socketPath,
        mappings: [
          { localPath: "/visible", sourcePath: root, kind: "directory" },
        ],
      },
    ],
    { maxCachedPaths: 1 },
  );
  const unsubscribe = bounded.subscribe("/visible/one.md", () => {});
  expect(() => bounded.subscribe("/visible/two.md", () => {})).toThrow(
    /too many/i,
  );
  unsubscribe();
  const second = bounded.subscribe("/visible/two.md", () => {});
  second();
});

test("the aggregate byte budget evicts inactive source snapshots before pausing an active one", async () => {
  const a = path.join(root, "a.md"),
    b = path.join(root, "b.md");
  fs.writeFileSync(a, "aaaaaaaaaa");
  fs.writeFileSync(b, "bbbbbbbbbb");
  const host = await source("host");
  const files = access(
    [
      {
        sourceId: "host",
        socketPath: host.socketPath,
        mappings: [
          { localPath: "/visible", sourcePath: root, kind: "directory" },
        ],
      },
    ],
    { maxCachedBytes: 15 },
  );
  await files.refresh("/visible/a.md");
  expect(files.inspect("/visible/a.md").text).toBe("aaaaaaaaaa");
  await files.refresh("/visible/b.md");
  expect(files.inspect("/visible/b.md").text).toBe("bbbbbbbbbb");
  expect(files.inspect("/visible/a.md")).toMatchObject({
    availability: "unreadable",
    text: null,
    connection: "unprepared",
  });
});

test("active snapshots stay available when another file exceeds the byte budget, without an endless refetch loop", async () => {
  const a = path.join(root, "a.md"),
    b = path.join(root, "b.md");
  fs.writeFileSync(a, "aaaaaaaaaa");
  fs.writeFileSync(b, "bbbbbbbbbb");
  let bReads = 0;
  const host = await source("host", (request) => {
    if (request.path === b) bReads++;
    return snapshot(request.path ?? "");
  });
  const files = access(
    [
      {
        sourceId: "host",
        socketPath: host.socketPath,
        mappings: [
          { localPath: "/visible", sourcePath: root, kind: "directory" },
        ],
      },
    ],
    { maxCachedBytes: 15, pollIntervalMs: 20 },
  );
  const stopA = files.subscribe("/visible/a.md", () => {});
  await files.refresh("/visible/a.md");
  await files.refresh("/visible/b.md");
  const stopB = files.subscribe("/visible/b.md", () => {});
  expect(files.inspect("/visible/a.md").text).toBe("aaaaaaaaaa");
  expect(files.inspect("/visible/b.md")).toMatchObject({
    availability: "unreadable",
    text: null,
  });
  expect(files.inspect("/visible/b.md").error).toMatch(/cache|memory|budget/i);
  const reads = bReads;
  await new Promise((resolve) => setTimeout(resolve, 90));
  expect(bReads).toBe(reads);
  stopA();
  await vi.waitFor(() =>
    expect(files.inspect("/visible/b.md").text).toBe("bbbbbbbbbb"),
  );
  stopB();
});
