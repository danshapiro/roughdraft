import fs from "node:fs";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, expect, test } from "vitest";
import { createApp } from "./index.js";
import { RoutedFileAccess } from "./file-access.js";
import { startSourceFileService } from "./source-file-service.js";
import type { Comparison } from "./comparisons.js";
import type { SyncState } from "@roughdraft/rfm";
const base = fileURLToPath(
  new URL("../../../.test-tmp/source-review/", import.meta.url),
);
let root: string;
let host: ReturnType<typeof createApp> | undefined;
let files: RoutedFileAccess | undefined;
let service: Awaited<ReturnType<typeof startSourceFileService>> | undefined;
function activeFiles(): RoutedFileAccess {
  if (!files) throw new Error("Fixture file source is not initialized");
  return files;
}
let seq = 0;
let socketDirectory: string;
afterEach(async () => {
  host?.dispose();
  host = undefined;
  files?.stop();
  files = undefined;
  await service?.close();
  service = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  if (socketDirectory)
    fs.rmSync(socketDirectory, { recursive: true, force: true });
});
async function setup(shadow = false, readonly = false, native = false) {
  fs.mkdirSync(base, { recursive: true });
  root = fs.mkdtempSync(path.join(base, "run-"));
  fs.mkdirSync(path.join(root, "original"));
  fs.mkdirSync(path.join(root, "copies"));
  const original = path.join(root, "original", "release notes.md");
  fs.writeFileSync(original, "# Release\n\nOriginal paragraph.\n", {
    mode: 0o640,
  });
  socketDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "rd-review-"));
  const socketPath = path.join(socketDirectory, "files.sock");
  service = await startSourceFileService({
    sourceId: "arbitrary-source",
    socketPath,
    stateDirectory: path.join(root, "source-state"),
    grants: [
      { path: path.dirname(original), kind: "directory", writable: !readonly },
    ],
  });
  const visible = shadow
    ? path.join(root, "shadow/release notes.md")
    : "/connected/release notes.md";
  if (shadow) {
    fs.mkdirSync(path.dirname(visible));
    fs.writeFileSync(visible, "Obsolete local copy.\n");
  }
  files = new RoutedFileAccess(
    [
      {
        sourceId: "arbitrary-source",
        socketPath,
        mappings: [
          {
            localPath: path.dirname(visible),
            sourcePath: path.dirname(original),
            kind: "directory",
          },
        ],
      },
    ],
    { pollIntervalMs: 50 },
  );
  host = createApp({
    homeDir: path.join(root, "home"),
    comparisonsDir: path.join(root, "reviews"),
    projectDir: path.join(root, "copies"),
    fileAccess: native ? undefined : files,
  });
  const api = request(host.app);
  const created = await api
    .post("/api/comparisons/document")
    .send({ targetPath: visible, autosave: visible, handoff: "chat" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const state = await api.get(`/api/comparisons/${created.body.id}/state`);
  expect(state.status).toBe(200);
  return { api, original, visible, state: state.body as SyncState<Comparison> };
}
function operation(state: SyncState<Comparison>, markdown: string) {
  return {
    operationId: `source-review-op-${++seq}`,
    pageInstanceId: "source-page",
    operationSequence: seq,
    operationContext: state.operationContext,
    baseRevision: state.revision,
    expectedRevision: state.revision,
    baseSignature: state.signature,
    base: state.draft,
    draft: { ...state.draft, markdown, cleanMarkdown: markdown },
    expectedDisk: state.disk,
    localGeneration: seq,
    writeFile: true,
    reason: "sync",
  };
}
test("unified reviews open arbitrary unmounted originals and publish to their current source path", async () => {
  const { api, original, visible, state } = await setup();
  expect(fs.existsSync(visible)).toBe(false);
  expect(state.review.sourceBindings?.[visible]).toEqual({
    sourceId: "arbitrary-source",
    originalPath: original,
    resolvedPath: original,
  });
  const markdown = "# Release\n\nEdited on the source host.\n";
  const saved = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(operation(state, markdown));
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.status, JSON.stringify(saved.body)).toBe("committed");
  expect(fs.readFileSync(original, "utf8")).toBe(markdown);
  expect(fs.statSync(original).mode & 0o777).toBe(0o640);
  const disk = await api.get(`/api/comparisons/${state.review.id}/file`);
  expect(disk.text).toBe(markdown);
});
test("outside replacement is authoritative and refuses a stale candidate without changing newer bytes", async () => {
  const { api, original, state } = await setup();
  fs.writeFileSync(`${original}.new`, "# Release\n\nOutside replacement.\n");
  fs.renameSync(`${original}.new`, original);
  const stale = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(operation(state, "# Release\n\nStale local write.\n"));
  expect(stale.status).toBe(200);
  expect(stale.body.status).toBe("incoming-changed");
  expect(fs.readFileSync(original, "utf8")).toContain("Outside replacement");
  const fresh = await api.get(`/api/comparisons/${state.review.id}/state`);
  expect(fresh.body.disk.text).toContain("Outside replacement");
});
test("disconnected sources do not fall back to an accessible stale local file", async () => {
  const { api, state } = await setup();
  await service?.close();
  service = undefined;
  const fresh = await api.get(`/api/comparisons/${state.review.id}/state`);
  expect(fresh.body.disk.availability).toBe("unreadable");
  const attempted = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(operation(state, "Do not write.\n"));
  expect(attempted.body.status).not.toBe("committed");
});
test("source reviews can create a named file without an accessible native parent", async () => {
  const { api } = await setup();
  const targetPath = "/connected/new document.md";
  const created = await api
    .post("/api/comparisons/document")
    .send({ targetPath, create: true, autosave: targetPath });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect(
    fs.readFileSync(path.join(root, "original/new document.md"), "utf8"),
  ).toBe("");
  const duplicate = await api
    .post("/api/comparisons/document")
    .send({ targetPath, create: true, autosave: targetPath });
  expect(duplicate.status).toBe(409);
});
test("Save separately works from a source review into a native folder", async () => {
  const { api, state, original } = await setup();
  const destination = path.join(root, "copies/separate.md");
  const copy = await api.post(`/api/comparisons/${state.review.id}/copy`).send({
    ...operation(state, ""),
    path: destination,
    workingDraft: {
      ...state.draft,
      markdown: "A separate draft.\n",
      cleanMarkdown: "A separate draft.\n",
    },
    relativeLinksAcknowledged: true,
  });
  expect(copy.status, JSON.stringify(copy.body)).toBe(200);
  expect(copy.body.status, JSON.stringify(copy.body)).toBe("committed");
  expect(fs.readFileSync(destination, "utf8")).toBe("A separate draft.\n");
  expect(fs.readFileSync(original, "utf8")).toContain("Original paragraph");
});
test("Save separately creates a source-host file and preserves the original review", async () => {
  const { api, state, original } = await setup();
  const copy = await api.post(`/api/comparisons/${state.review.id}/copy`).send({
    ...operation(state, ""),
    path: "/connected/separate.md",
    workingDraft: state.draft,
    relativeLinksAcknowledged: true,
  });
  expect(copy.body.status, JSON.stringify(copy.body)).toBe("committed");
  expect(copy.body.state.review.id).not.toBe(state.review.id);
  expect(fs.readFileSync(path.join(root, "original/separate.md"), "utf8")).toBe(
    state.draft.cleanMarkdown ?? state.draft.markdown,
  );
  expect(fs.readFileSync(original, "utf8")).toContain("Original paragraph");
});
test("a copy creation race leaves the user in the original review with a preserved draft", async () => {
  const { api, state } = await setup();
  const publish = activeFiles().publish.bind(files);
  activeFiles().publish = async (filename, body) => {
    fs.writeFileSync(
      path.join(root, "original/racing.md"),
      "Outside writer owns this.\n",
    );
    return publish(filename, body);
  };
  const copy = await api.post(`/api/comparisons/${state.review.id}/copy`).send({
    ...operation(state, ""),
    path: "/connected/racing.md",
    workingDraft: state.draft,
    relativeLinksAcknowledged: true,
  });
  expect(copy.body.status, JSON.stringify(copy.body)).toBe("rejected");
  expect(copy.body.state.review.id).toBe(state.review.id);
  expect(fs.readFileSync(path.join(root, "original/racing.md"), "utf8")).toBe(
    "Outside writer owns this.\n",
  );
});
test("a lost publication response resolves the same save after a newer outside edit", async () => {
  const { api, state, original } = await setup();
  const publish = activeFiles().publish.bind(files);
  let calls = 0;
  activeFiles().publish = async (filename, body) => {
    calls++;
    await publish(filename, body);
    fs.writeFileSync(`${original}.next`, "Outside after our save.\n");
    fs.renameSync(`${original}.next`, original);
    throw new Error("Simulated lost response after real publication");
  };
  const body = operation(state, "Our published draft.\n");
  const uncertain = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(body);
  expect(uncertain.body.status).toBe("publishing");
  const recovered = await api
    .post(`/api/comparisons/${state.review.id}/recover`)
    .send({});
  expect(recovered.body.status, JSON.stringify(recovered.body)).toBe(
    "committed",
  );
  expect(recovered.body.state.review.savedText).toBe("Our published draft.\n");
  expect(recovered.body.state.disk.text).toBe("Outside after our save.\n");
  expect(recovered.body.state.review.destinationVersion).not.toBe(
    recovered.body.state.disk.version,
  );
  expect(calls).toBe(1);
  expect(fs.readFileSync(original, "utf8")).toBe("Outside after our save.\n");
});
test("read-only review edits never publish Markdown to the source", async () => {
  const { api, state, original } = await setup();
  const save = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send({ ...operation(state, "Review-only draft.\n"), writeFile: false });
  expect(save.body.status, JSON.stringify(save.body)).toBe("committed");
  expect(save.body.state.draft.markdown).toBe("Review-only draft.\n");
  expect(fs.readFileSync(original, "utf8")).toContain("Original paragraph");
});
function restartHost(withSource = true) {
  host?.dispose();
  host = createApp({
    homeDir: path.join(root, "home"),
    comparisonsDir: path.join(root, "reviews"),
    projectDir: path.join(root, "copies"),
    ...(withSource ? { fileAccess: activeFiles() } : {}),
  });
  return request(host.app);
}
test("removing a provider cannot download a stale local copy or replace an indexed review on reopen", async () => {
  const opened = await setup(true);
  const api = restartHost(false);
  const state = await api.get(
    `/api/comparisons/${opened.state.review.id}/state`,
  );
  expect(state.body.disk.availability).toBe("unreadable");
  const disk = await api.get(`/api/comparisons/${opened.state.review.id}/file`);
  expect(disk.status).toBe(409);
  const reopened = await api
    .post("/api/comparisons/document")
    .send({ targetPath: opened.visible, autosave: opened.visible });
  expect(reopened.status).toBe(409);
  const retained = await api.get(
    `/api/comparisons/${opened.state.review.id}/state`,
  );
  expect(retained.body.draft.markdown).toBe(opened.state.draft.markdown);
});
test("source acknowledgments retry durably after a transient failure", async () => {
  const { api, state } = await setup();
  const ack = activeFiles().ack.bind(files);
  let calls = 0;
  activeFiles().ack = async (...args) => {
    if (++calls === 1) throw new Error("Lost acknowledgment");
    return ack(...args);
  };
  const saved = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(operation(state, "Saved despite lost cleanup ack.\n"));
  expect(saved.body.status).toBe("committed");
  expect(calls).toBe(1);
  const after = restartHost();
  await after.get(`/api/comparisons/${state.review.id}/state`);
  expect(calls).toBe(2);
  const stored = JSON.parse(
    fs.readFileSync(
      path.join(root, "reviews", `${state.review.id}.json`),
      "utf8",
    ),
  );
  expect(stored.sourceAcknowledgments).toBeUndefined();
});
test("a backend restart resolves a source publication without replaying the write", async () => {
  const { api, state, original } = await setup();
  const publish = activeFiles().publish.bind(files);
  let calls = 0;
  activeFiles().publish = async (...args) => {
    calls++;
    await publish(...args);
    throw new Error("Lost reply");
  };
  const result = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(operation(state, "Before backend restart.\n"));
  expect(result.body.status).toBe("publishing");
  const next = restartHost();
  const resolved = await next
    .post(`/api/comparisons/${state.review.id}/recover`)
    .send({});
  expect(resolved.body.status, JSON.stringify(resolved.body)).toBe("committed");
  expect(fs.readFileSync(original, "utf8")).toBe("Before backend restart.\n");
  expect(calls).toBe(1);
});
test("a blocked source publication does not block unrelated status requests", async () => {
  const { api, state } = await setup();
  const publish = activeFiles().publish.bind(files);
  let proceed!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  activeFiles().publish = async (...args) => {
    entered();
    await waiting;
    return publish(...args);
  };
  const save = api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(operation(state, "Slow connection.\n"))
    .then((result) => result);
  await started;
  try {
    const status = await api.get("/api/status").timeout({ response: 1000 });
    expect(status.status).toBe(200);
  } finally {
    proceed();
  }
  expect((await save).body.status).toBe("committed");
});
test("temporary disappearance pauses saving; only explicit recreation creates a missing original", async () => {
  const { api, state, original } = await setup();
  fs.unlinkSync(original);
  const missing = await api.get(`/api/comparisons/${state.review.id}/state`);
  expect(missing.body.disk.availability).toBe("missing");
  const refused = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(operation(missing.body, "Our missing draft.\n"));
  expect(refused.body.status).toBe("incoming-changed");
  expect(fs.existsSync(original)).toBe(false);
  const latest = await api.get(`/api/comparisons/${state.review.id}/state`);
  const recreated = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send({
      ...operation(latest.body, "Explicitly recreated.\n"),
      reason: "recreate",
    });
  expect(recreated.body.status, JSON.stringify(recreated.body)).toBe(
    "committed",
  );
  expect(fs.readFileSync(original, "utf8")).toBe("Explicitly recreated.\n");
});
test("proposals read frozen source inputs and can seed a new source-host destination", async () => {
  const { api, visible, original } = await setup();
  fs.writeFileSync(
    path.join(root, "original/candidate.md"),
    "# Release\n\nProposed paragraph.\n",
  );
  const proposal = await api.post("/api/comparisons").send({
    editor: "unified",
    mode: "proposal",
    targetPath: visible,
    afterPath: "/connected/candidate.md",
    autosave: "/connected/output.md",
    autosaveBase: "old",
  });
  expect(proposal.status, JSON.stringify(proposal.body)).toBe(201);
  expect(proposal.body.autosave).toBe("/connected/output.md");
  expect(fs.readFileSync(path.join(root, "original/output.md"), "utf8")).toBe(
    fs.readFileSync(original, "utf8"),
  );
  expect(proposal.body.afterText).toContain("Proposed paragraph");
  const none = await api.post("/api/comparisons").send({
    editor: "unified",
    mode: "applied",
    targetPath: visible,
    beforePath: "/connected/candidate.md",
    autosave: "none",
  });
  expect(none.status, JSON.stringify(none.body)).toBe(201);
  expect(none.body.autosave).toBe("none");
});
test("source-side alias retargeting pauses the same review instead of writing the new target", async () => {
  const { api } = await setup();
  const first = path.join(root, "original/first.md");
  const second = path.join(root, "original/second.md");
  const alias = path.join(root, "original/alias.md");
  fs.writeFileSync(first, "First file.\n");
  fs.writeFileSync(second, "Second file.\n");
  fs.symlinkSync(first, alias);
  const review = await api.post("/api/comparisons/document").send({
    targetPath: "/connected/alias.md",
    autosave: "/connected/alias.md",
  });
  expect(review.status, JSON.stringify(review.body)).toBe(201);
  const state = await api.get(`/api/comparisons/${review.body.id}/state`);
  expect(state.body.disk.availability).toBe("available");
  fs.unlinkSync(alias);
  fs.symlinkSync(second, alias);
  const fresh = await api.get(`/api/comparisons/${review.body.id}/state`);
  expect(fresh.body.disk.availability).toBe("retargeted");
  const refused = await api
    .post(`/api/comparisons/${review.body.id}/reconcile`)
    .send(operation(state.body, "Do not retarget.\n"));
  expect(refused.body.status).not.toBe("committed");
  expect(fs.readFileSync(second, "utf8")).toBe("Second file.\n");
});
test("the actual CLI preserves a configured logical alias instead of resolving an obsolete local symlink", async () => {
  const { original, visible } = await setup(true);
  fs.writeFileSync(
    path.join(root, "original/alias.md"),
    "Authoritative CLI alias.\n",
  );
  const alias = path.join(path.dirname(visible), "alias.md");
  fs.symlinkSync(visible, alias);
  if (!host) throw new Error("Fixture host is not initialized");
  const server = createServer(host.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const module = new URL("./cli.ts", import.meta.url).href;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import {runCli} from ${JSON.stringify(module)}; process.exit(await runCli(process.argv.slice(1)));`,
        "edit",
        alias,
        "--server",
        `http://127.0.0.1:${port}/`,
        "--no-open",
        "--json",
      ],
      {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        timeout: 15000,
        env: {
          ...process.env,
          ROUGHDRAFT_HOST: "",
          ROUGHDRAFT_PUBLIC_URL: "",
          NODE_USE_ENV_PROXY: "0",
          HTTP_PROXY: "",
          HTTPS_PROXY: "",
          ALL_PROXY: "",
          http_proxy: "",
          https_proxy: "",
          all_proxy: "",
        },
      },
    );
    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const opened = events.find((event) => event.event === "comparison.opened");
    expect(opened.comparison.targetPath).toBe(alias);
    expect(opened.comparison.afterText).toBe("Authoritative CLI alias.\n");
    expect(fs.readFileSync(original, "utf8")).toContain("Original paragraph");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("a read-only source grant refuses writes with a definite preserved outcome", async () => {
  const { api, state, original } = await setup(false, true);
  const saved = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send(operation(state, "Cannot write to read-only source.\n"));
  expect(saved.body.status, JSON.stringify(saved.body)).toBe(
    "incoming-changed",
  );
  expect(saved.body.checkpointId).toBeTruthy();
  expect(fs.readFileSync(original, "utf8")).toContain("Original paragraph");
});
test("adding a source to an existing review preserves its ID and unsaved feedback", async () => {
  const { api, state, visible, original } = await setup(true, false, true);
  const draft = "Unsaved feedback on the earlier visible file.\n";
  const saved = await api
    .post(`/api/comparisons/${state.review.id}/reconcile`)
    .send({ ...operation(state, draft), writeFile: false });
  expect(saved.body.status).toBe("committed");
  const connected = restartHost();
  const reopened = await connected
    .post("/api/comparisons/document")
    .send({ targetPath: visible });
  expect(reopened.status, JSON.stringify(reopened.body)).toBe(201);
  expect(reopened.body.id).toBe(state.review.id);
  const fresh = await connected.get(
    `/api/comparisons/${state.review.id}/state`,
  );
  expect(fresh.body.draft.markdown).toBe(draft);
  expect(fresh.body.disk.text).toBe(fs.readFileSync(original, "utf8"));
  expect(fs.readFileSync(visible, "utf8")).toBe("Obsolete local copy.\n");
});
test("migration preserves an uncertain legacy save instead of inferring success from equal bytes", async () => {
  const { state, original, visible } = await setup(true, false, true);
  const filename = path.join(root, "reviews", `${state.review.id}.json`);
  const stored = JSON.parse(fs.readFileSync(filename, "utf8"));
  stored.pendingSave = {
    path: visible,
    draft: { markdown: "Uncertain legacy wording.\n", decisions: {} },
    reviewComments: [],
  };
  fs.writeFileSync(filename, JSON.stringify(stored));
  fs.writeFileSync(original, "Uncertain legacy wording.\n");
  const api = restartHost();
  const recovered = await api
    .post(`/api/comparisons/${state.review.id}/recover`)
    .send({});
  expect(recovered.body.status, JSON.stringify(recovered.body)).toBe(
    "rejected",
  );
  expect(recovered.body.checkpointId).toBeTruthy();
  const checkpoint = await api.get(
    `/api/comparisons/${state.review.id}/checkpoints/${recovered.body.checkpointId}`,
  );
  expect(checkpoint.body.workingDraft.markdown).toBe(
    "Uncertain legacy wording.\n",
  );
  expect(recovered.body.state.review.savedText).not.toBe(
    "Uncertain legacy wording.\n",
  );
  expect(fs.readFileSync(original, "utf8")).toBe("Uncertain legacy wording.\n");
  expect(fs.readFileSync(visible, "utf8")).toBe("Obsolete local copy.\n");
});
test("exact-disk downloads preserve source bytes that are not valid UTF-8", async () => {
  const { api, state, original } = await setup();
  const bytes = Buffer.concat([
    Buffer.from("# Bytes\r\n"),
    Buffer.from([0xff, 0xfe]),
    Buffer.from("\r\n"),
  ]);
  fs.writeFileSync(original, bytes);
  const disk = await api
    .get(`/api/comparisons/${state.review.id}/file`)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => done(null, Buffer.concat(chunks)));
      res.on("error", done);
    });
  expect(disk.status).toBe(200);
  expect(disk.body).toEqual(bytes);
});
