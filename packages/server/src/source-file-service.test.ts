import fs from "node:fs";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startSourceFileService } from "./source-file-service.js";
import type { SourceFileServiceConfig } from "./source-file-service.js";
import type {
  SourceFileRequest,
  SourceFileResponse,
  SourceFileSnapshot,
  SourceFileOutcome,
  SourceFileContent,
} from "./source-file-protocol.js";

const parent = fileURLToPath(
  new URL("../../../.test-tmp/source-file-service/", import.meta.url),
);
let root: string;
let service: Awaited<ReturnType<typeof startSourceFileService>> | undefined;
let sequence = 0;
beforeEach(() => {
  fs.mkdirSync(parent, { recursive: true });
  root = fs.mkdtempSync(path.join(parent, "run-"));
  fs.mkdirSync(path.join(root, "docs"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await service?.close();
  service = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});
async function start(
  grants = [{ path: path.join(root, "docs"), kind: "directory" as const }],
  options: Partial<SourceFileServiceConfig> = {},
) {
  service = await startSourceFileService({
    sourceId: "fixture-source",
    stateDirectory: path.join(root, "state"),
    socketPath: path.join(
      os.homedir(),
      ".cache",
      "roughdraft-source-tests",
      `${path.basename(root)}.sock`,
    ),
    grants,
    ...options,
  });
  return service;
}
async function request(
  input: Omit<SourceFileRequest, "requestId" | "sourceId">,
): Promise<SourceFileResponse> {
  if (!service) throw new Error("Start the source service first");
  const socketPath = service.socketPath;
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let text = "";
    socket.setTimeout(4000, () => {
      socket.destroy();
      reject(new Error("source request timed out"));
    });
    socket.on("error", reject);
    socket.on("connect", () =>
      socket.write(
        `${JSON.stringify({ requestId: `r${++sequence}`, sourceId: "fixture-source", ...input })}\n`,
      ),
    );
    socket.on("data", (chunk) => {
      text += chunk.toString();
      if (text.includes("\n")) {
        socket.end();
        resolve(JSON.parse(text.slice(0, text.indexOf("\n"))));
      }
    });
  });
}
async function inspect(filename: string) {
  const response = await request({ method: "inspect", path: filename });
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error(response.error.message);
  return response.result as SourceFileSnapshot;
}
async function publish(
  filename: string,
  expectedVersion: string | null,
  content: string,
  operationId = `save-${sequence}`,
  createOnly = false,
) {
  const response = await request({
    method: "publish",
    path: filename,
    expectedVersion,
    content,
    operationId,
    createOnly,
    expiresAt: Date.now() + 60_000,
  });
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error(response.error.message);
  return response.result as SourceFileOutcome;
}

test("observes arbitrary original paths through replacement, disappearance and recreation", async () => {
  const file = path.join(root, "docs", "A shared 文書.md");
  fs.writeFileSync(file, "Original\r\n", { mode: 0o640 });
  await start();
  const first = await inspect(file);
  const replacement = `${file}.replacement`;
  fs.writeFileSync(replacement, "Outside replacement", { mode: 0o640 });
  fs.renameSync(replacement, file);
  const changed = await inspect(file);
  expect(changed.text).toBe("Outside replacement");
  expect(changed.version).not.toBe(first.version);
  fs.unlinkSync(file);
  expect((await inspect(file)).availability).toBe("missing");
  fs.writeFileSync(file, "Recreated");
  expect((await inspect(file)).text).toBe("Recreated");
});

test("exact-file grants deny neighboring documents and symlink escapes", async () => {
  const file = path.join(root, "docs", "private-note.md");
  const sibling = path.join(root, "docs", "credential.txt");
  fs.writeFileSync(file, "Allowed");
  fs.writeFileSync(sibling, "Unrelated private data");
  await start([{ path: file, kind: "file" }]);
  expect((await inspect(file)).text).toBe("Allowed");
  const denied = await request({ method: "inspect", path: sibling });
  expect(denied).toMatchObject({ ok: false, error: { status: 403 } });
  fs.unlinkSync(file);
  fs.symlinkSync(sibling, file);
  const retargeted = await request({ method: "inspect", path: file });
  expect(retargeted).toMatchObject({ ok: false, error: { status: 403 } });
});

test("binary reads return exact granted bytes without treating images as Markdown", async () => {
  const file = path.join(root, "docs", "diagram.png");
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
  fs.writeFileSync(file, bytes);
  await start();
  const read = await request({ method: "read", path: file });
  expect(read.ok).toBe(true);
  if (!read.ok) throw new Error(read.error.message);
  const content = read.result as SourceFileContent;
  expect(content.snapshot.availability).toBe("available");
  expect(content.snapshot.text).toBeNull();
  expect(Buffer.from(content.contentBase64 ?? "", "base64")).toEqual(bytes);
  const text = await request({ method: "inspect", path: file });
  expect(text).toMatchObject({
    ok: false,
    error: { code: "unsupported-encoding" },
  });
});

test("a missing exact-file grant survives helper restart without recreating the original", async () => {
  const file = path.join(root, "docs", "temporary.md");
  fs.writeFileSync(file, "Before disappearance");
  const grants = [{ path: file, kind: "file" as const }];
  await start(grants);
  fs.unlinkSync(file);
  await service?.close();
  await start(grants);
  expect((await inspect(file)).availability).toBe("missing");
  expect(fs.existsSync(file)).toBe(false);
  fs.writeFileSync(file, "Restored outside");
  expect((await inspect(file)).text).toBe("Restored outside");
});

test("read-only grants do not permit publication", async () => {
  const file = path.join(root, "docs", "read-only.md");
  fs.writeFileSync(file, "Original");
  service = await startSourceFileService({
    sourceId: "fixture-source",
    stateDirectory: path.join(root, "state"),
    socketPath: path.join(
      os.homedir(),
      ".cache",
      "roughdraft-source-tests",
      `${path.basename(root)}.sock`,
    ),
    grants: [{ path: file, kind: "file", writable: false }],
  });
  const snapshot = await inspect(file);
  const response = await request({
    method: "publish",
    path: file,
    expectedVersion: snapshot.version,
    operationId: "read-only-save",
    content: "Forbidden",
  });
  expect(response).toMatchObject({
    ok: false,
    error: { code: "denied", status: 403 },
  });
  expect(fs.readFileSync(file, "utf8")).toBe("Original");
});

test("guarded publication preserves mode and rejects an outside edit", async () => {
  const file = path.join(root, "docs", "draft.md");
  fs.writeFileSync(file, "Before", { mode: 0o640 });
  await start();
  const before = await inspect(file);
  const saved = await publish(file, before.version, "After\r\n");
  expect(saved.status).toBe("committed");
  expect(saved.publishedVersion).toBe(saved.snapshot?.version);
  expect(fs.readFileSync(file, "utf8")).toBe("After\r\n");
  expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  const stale = await publish(file, before.version, "Obsolete", "stale-save");
  expect(stale.status).toBe("rejected");
  expect(stale.snapshot?.text).toBe("After\r\n");
  expect(fs.readFileSync(file, "utf8")).toBe("After\r\n");
});

test("replayed publication survives restart and never overwrites a later external version", async () => {
  const file = path.join(root, "docs", "replay.md");
  fs.writeFileSync(file, "Before");
  await start();
  const oldEpoch = service?.epoch;
  const before = await inspect(file);
  const saved = await publish(file, before.version, "Published", "replay-once");
  expect(saved.status).toBe("committed");
  fs.writeFileSync(file, "Newer outside bytes");
  await service?.close();
  await start();
  expect(service?.epoch).not.toBe(oldEpoch);
  const replay = await publish(
    file,
    before.version,
    "Published",
    "replay-once",
  );
  expect(replay.status).toBe("committed");
  expect(replay.publishedVersion).toBe(saved.publishedVersion);
  expect(replay.snapshot?.text).toBe("Newer outside bytes");
  expect(fs.readFileSync(file, "utf8")).toBe("Newer outside bytes");
  const collision = await request({
    method: "publish",
    path: file,
    operationId: "replay-once",
    expectedVersion: before.version,
    content: "Different request",
  });
  expect(collision).toMatchObject({ ok: false, error: { status: 409 } });
});

test("a newer replacement immediately after our rename cannot become our published version", async () => {
  const file = path.join(root, "docs", "publication-race.md");
  fs.writeFileSync(file, "Before");
  await start();
  const before = await inspect(file);
  const originalRename = fs.renameSync.bind(fs);
  let replaced = false;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    originalRename(from, to);
    if (to === file && !replaced) {
      replaced = true;
      fs.writeFileSync(`${file}.outside`, "Newer outside replacement");
      originalRename(`${file}.outside`, file);
    }
  });
  const saved = await publish(
    file,
    before.version,
    "Our publication",
    "publication-race",
  );
  expect(saved.status).toBe("committed");
  expect(saved.snapshot?.text).toBe("Newer outside replacement");
  expect(saved.publishedVersion).not.toBe(saved.snapshot?.version);
  expect(saved.publishedVersion).toContain(saved.payloadHash);
  expect(fs.readFileSync(file, "utf8")).toBe("Newer outside replacement");
});

test("exclusive creation and unseen resolve fence cannot replace an existing or later-created file", async () => {
  const file = path.join(root, "docs", "new.md");
  await start();
  expect(
    (await publish(file, null, "Created", "create-only", true)).status,
  ).toBe("committed");
  expect(
    (await publish(file, null, "Overwrite", "second-create", true)).status,
  ).toBe("rejected");
  const fenced = await request({
    method: "resolve",
    operationId: "late-save",
    path: file,
  });
  expect(fenced).toMatchObject({ ok: true, result: { status: "rejected" } });
  const before = await inspect(file);
  const late = await publish(
    file,
    before.version,
    "Arrived too late",
    "late-save",
  );
  expect(late.status).toBe("rejected");
  expect(fs.readFileSync(file, "utf8")).toBe("Created");
});

test("publication interrupted after rename resolves using recorded identity without a second write", async () => {
  const file = path.join(root, "docs", "interrupted.md");
  fs.writeFileSync(file, "Before");
  await start();
  const before = await inspect(file);
  const originalRename = fs.renameSync.bind(fs);
  let published = false;
  let failed = false;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (published && !failed && String(to).endsWith(".json")) {
      failed = true;
      throw Object.assign(new Error("Simulated crash before final receipt"), {
        code: "EIO",
      });
    }
    originalRename(from, to);
    if (to === file) published = true;
  });
  const interrupted = await publish(
    file,
    before.version,
    "Published once",
    "interrupted-save",
  );
  expect(interrupted.status).toBe("indeterminate");
  expect(fs.readFileSync(file, "utf8")).toBe("Published once");
  const inode = fs.statSync(file).ino;
  vi.restoreAllMocks();
  await service?.close();
  await start();
  const resolved = await request({
    method: "resolve",
    operationId: "interrupted-save",
  });
  expect(resolved).toMatchObject({ ok: true, result: { status: "committed" } });
  expect(fs.statSync(file).ino).toBe(inode);
});

test("uncertain publication never claims equal bytes or overwrites a newer replacement", async () => {
  const file = path.join(root, "docs", "uncertain.md");
  fs.writeFileSync(file, "Before");
  await start();
  const before = await inspect(file);
  const originalRename = fs.renameSync.bind(fs);
  let publicationStopped = false;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === file && !publicationStopped) {
      publicationStopped = true;
      throw Object.assign(new Error("Stopped before publication"), {
        code: "EIO",
      });
    }
    originalRename(from, to);
  });
  expect(
    (
      await publish(
        file,
        before.version,
        "Same text from another writer",
        "uncertain-before-write",
      )
    ).status,
  ).toBe("indeterminate");
  vi.restoreAllMocks();
  const outside = `${file}.outside`;
  fs.writeFileSync(outside, "Same text from another writer");
  fs.renameSync(outside, file);
  const inode = fs.statSync(file).ino;
  await service?.close();
  await start();
  const resolved = await request({
    method: "resolve",
    operationId: "uncertain-before-write",
  });
  expect(resolved).toMatchObject({
    ok: true,
    result: { status: "indeterminate" },
  });
  expect(fs.statSync(file).ino).toBe(inode);
  expect(fs.readFileSync(file, "utf8")).toBe("Same text from another writer");
});

test("acknowledgement releases its own witness without changing the observed file version", async () => {
  const file = path.join(root, "docs", "ack.md");
  fs.writeFileSync(file, "Before");
  await start();
  const before = await inspect(file);
  const saved = await publish(file, before.version, "After", "acknowledge-me");
  expect(
    fs
      .readdirSync(path.dirname(file))
      .some((entry) => entry.endsWith(".witness")),
  ).toBe(true);
  const ack = await request({ method: "ack", operationId: "acknowledge-me" });
  expect(ack).toMatchObject({
    ok: true,
    result: { status: "committed", acknowledged: true },
  });
  expect((await inspect(file)).version).toBe(saved.publishedVersion);
  expect(fs.readdirSync(path.dirname(file))).toEqual(["ack.md"]);
});

test("a real helper SIGKILL before preparation leaves a recorded stage that explicit resolve removes safely", async () => {
  const file = path.join(root, "docs", "process-stop.md");
  fs.writeFileSync(file, "Original before helper crash");
  const socketPath = path.join(
    os.homedir(),
    ".cache",
    "roughdraft-source-tests",
    `${path.basename(root)}.sock`,
  );
  const config = {
    sourceId: "fixture-source",
    stateDirectory: path.join(root, "state"),
    socketPath,
    grants: [{ path: path.join(root, "docs"), kind: "directory" }],
  };
  const childPath = path.join(root, "crash-source.mjs");
  fs.writeFileSync(
    childPath,
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import {startSourceFileService} from ${JSON.stringify(new URL("./source-file-service.ts", import.meta.url).href)};
    const originalWrite = fs.writeFileSync.bind(fs);
    const target=${JSON.stringify(file)};
    fs.writeFileSync = (file, bytes, ...rest) => {
      const opened=typeof file==='number'?fs.readlinkSync('/proc/self/fd/'+file):String(file);
      if(path.dirname(opened)===path.dirname(target)&&path.basename(opened).startsWith('.'+path.basename(target)+'.')&&opened.endsWith('.tmp')){
        originalWrite(file,'Partial interrupted bytes',...rest);
        fs.fsyncSync(file);
        process.kill(process.pid,'SIGKILL');
      }
      return originalWrite(file,bytes,...rest);
    };
    await startSourceFileService(${JSON.stringify(config)});
    console.log('ready');
  `,
  );
  const child = spawn(
    process.execPath,
    ["--import", createRequire(import.meta.url).resolve("tsx"), childPath],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const exited = once(child, "close");
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Source child startup timed out: ${errors}`)),
        5000,
      );
      child.stdout.on("data", (chunk) => {
        if (chunk.toString().includes("ready")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    service = {
      sourceId: "fixture-source",
      socketPath,
      epoch: "child",
      close: async () => {},
    };
    const before = await inspect(file);
    const socket = net.createConnection(socketPath);
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write(
      `${JSON.stringify({ requestId: "crash-publish", sourceId: "fixture-source", method: "publish", path: file, operationId: "stopped-before-prepared", expectedVersion: before.version, content: "Intended replacement", expiresAt: Date.now() + 60_000 })}\n`,
    );
    await exited;
    socket.destroy();
    expect(child.signalCode).toBe("SIGKILL");
    const recordPath = fs
      .readdirSync(path.join(root, "state", "operations"))
      .map((name) => path.join(root, "state", "operations", name))[0];
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    expect(record.phase).toBe("running");
    expect(fs.readFileSync(record.stagePath, "utf8")).toBe(
      "Partial interrupted bytes",
    );
    const unknown = path.join(root, "docs", ".unrelated.tmp");
    fs.writeFileSync(unknown, "Unrelated work");
    fs.writeFileSync(`${file}.outside`, "Newer source version");
    fs.renameSync(`${file}.outside`, file);
    await start();
    const status = await request({
      method: "status",
      operationId: "stopped-before-prepared",
    });
    expect(status).toMatchObject({
      ok: true,
      result: { status: "indeterminate" },
    });
    expect(fs.existsSync(record.stagePath)).toBe(true);
    const resolved = await request({
      method: "resolve",
      operationId: "stopped-before-prepared",
    });
    expect(resolved).toMatchObject({
      ok: true,
      result: { status: "rejected" },
    });
    expect(fs.existsSync(record.stagePath)).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("Newer source version");
    expect(fs.readFileSync(unknown, "utf8")).toBe("Unrelated work");
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exited;
  }
});

test("capacity pressure reaches eligible acknowledged outcomes beyond the first sweep batch", async ({
  signal,
}) => {
  // Keep the periodic sweep from advancing the cursor during slow journal writes.
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  await start(undefined, { maxOperations: 1001, acknowledgedRetentionMs: 0 });
  const operations = Array.from(
    { length: 1001 },
    (_, index) => `retained-${index}`,
  ).sort((a, b) =>
    crypto
      .createHash("sha256")
      .update(a)
      .digest("hex")
      .localeCompare(crypto.createHash("sha256").update(b).digest("hex")),
  );
  for (const operationId of operations) {
    // A timed-out loop must never issue requests against the next fixture.
    signal.throwIfAborted();
    const fenced = await request({
      method: "resolve",
      operationId,
      expiresAt: Date.now() - 1000,
    });
    expect(fenced.ok).toBe(true);
  }
  signal.throwIfAborted();
  const eligible = operations.at(-1) as string;
  expect((await request({ method: "ack", operationId: eligible })).ok).toBe(
    true,
  );
  signal.throwIfAborted();
  const file = path.join(root, "docs", "after-pressure.md");
  const saved = await publish(
    file,
    null,
    "Fresh source bytes",
    "after-pressure",
    true,
  );
  expect(saved.status).toBe("committed");
  expect(fs.readFileSync(file, "utf8")).toBe("Fresh source bytes");
  signal.throwIfAborted();
  expect(
    await request({ method: "status", operationId: eligible }),
  ).toMatchObject({ ok: true, result: { status: "not-received" } });
}, 120_000);

test.each([
  "ack",
  "maintenance",
])("%s preserves a witness path replaced by unrelated work", async (cleanup) => {
  const file = path.join(root, "docs", "witness.md");
  fs.writeFileSync(file, "Original source");
  await start(undefined, {
    maxOperations: 1,
    acknowledgedRetentionMs: 0,
  });
  const before = await inspect(file);
  await publish(file, before.version, "Published source", "witness-operation");
  const directory = path.join(root, "state", "operations");
  const recordPath = path.join(directory, fs.readdirSync(directory)[0]);
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  fs.unlinkSync(record.witness.path);
  fs.writeFileSync(record.witness.path, "New unrelated work");
  if (cleanup === "maintenance") {
    record.acknowledgedAt = Date.now() - 1000;
    record.expiresAt = Date.now() - 1000;
    fs.writeFileSync(recordPath, JSON.stringify(record));
  }
  const response = await request(
    cleanup === "ack"
      ? { method: "ack", operationId: "witness-operation" }
      : { method: "resolve", operationId: "trigger-pressure" },
  );
  expect(response).toMatchObject({
    ok: false,
    error: { code: "stage-changed", status: 409 },
  });
  expect(fs.readFileSync(record.witness.path, "utf8")).toBe(
    "New unrelated work",
  );
  expect(fs.readFileSync(file, "utf8")).toBe("Published source");
  expect(fs.existsSync(recordPath)).toBe(true);
  if (cleanup === "ack")
    expect(JSON.parse(fs.readFileSync(recordPath, "utf8"))).not.toHaveProperty(
      "acknowledgedAt",
    );
});

test("the foreground CLI waits for shutdown before returning to an executable", async () => {
  const configPath = path.join(root, "foreground-config.json");
  const socketPath = path.join(
    os.homedir(),
    ".cache",
    "roughdraft-source-tests",
    `${path.basename(root)}.sock`,
  );
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      sourceId: "fixture-source",
      stateDirectory: path.join(root, "state"),
      socketPath,
      grants: [{ path: path.join(root, "docs"), kind: "directory" }],
    }),
  );
  const childPath = path.join(root, "foreground-cli.mjs");
  fs.writeFileSync(
    childPath,
    `
    import {runSourceFileServiceCli} from ${JSON.stringify(new URL("./source-file-service-cli.ts", import.meta.url).href)};
    await runSourceFileServiceCli(["--config", ${JSON.stringify(configPath)}]);
    process.exit(0);
  `,
  );
  const child = spawn(
    process.execPath,
    ["--import", createRequire(import.meta.url).resolve("tsx"), childPath],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = once(child, "close");
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  try {
    await vi.waitFor(() => expect(output).toContain("source-service.ready"), {
      timeout: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(child.exitCode).toBeNull();
    expect(fs.existsSync(socketPath)).toBe(true);
    child.kill("SIGTERM");
    await exited;
    expect(child.exitCode).toBe(0);
    expect(fs.existsSync(socketPath)).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exited;
    fs.rmSync(socketPath, { force: true });
  }
});
