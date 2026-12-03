import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const packageRoot = "/usr/local/lib/node_modules/roughdraft";
const args = process.argv.slice(2);
const imageIndex = args.indexOf("--image");
const labelIndex = args.indexOf("--label");
if (args.includes("--help") || imageIndex < 0 || !args[imageIndex + 1]) {
  console.log(
    "node scripts/verify-mounted-files.mjs --image IMAGE [--compiled] [--label NAME]\n" +
      "Exercise real Docker file/folder mounts using an already-installed Roughdraft image.\n" +
      "--compiled overlays this checkout's built server/RFM output; otherwise tests the original image.",
  );
  process.exit(args.includes("--help") ? 0 : 2);
}
const image = args[imageIndex + 1];
const compiled = args.includes("--compiled");
const label =
  labelIndex < 0
    ? compiled
      ? "candidate"
      : "installed"
    : args[labelIndex + 1];
assert.match(label ?? "", /^[a-zA-Z0-9_-]{1,48}$/);
const runId = crypto.randomUUID();
const container = `roughdraft-mounted-proof-${runId}`;
const temporary = path.join(repo, ".test-tmp", container);
const results = path.join(repo, "test-results/mounted-file-safety");
const receiptPath = path.join(results, `container-${label}.json`);
const logPath = path.join(results, `container-${label}.jsonl`);
const serverLogPath = path.join(results, `container-${label}-server.jsonl`);
const receipt = {
  status: "running",
  startedAt: new Date().toISOString(),
  image,
  compiled,
  ownedContainer: container,
  ownedTemporaryDirectory: temporary,
  stages: [],
};
let launched = false;
let active = null;
let interrupted = false;
const logs = [];
const started = Date.now();
function log(event, fields = {}, severity = "INFO") {
  const line = JSON.stringify({
    at: new Date().toISOString(),
    severity,
    event,
    ...fields,
  });
  logs.push(line);
  console.log(line);
}
function run(command, commandArgs, input, timeout = 20_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    active = child;
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${command} timed out after ${timeout} ms`));
    }, timeout);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (active === child) active = null;
      if (code === 0)
        resolve(
          (command === "docker" && commandArgs[0] === "logs"
            ? stdout + stderr
            : stdout
          ).trim(),
        );
      else
        reject(
          new Error(
            `${command} exited ${code}: ${stderr.trim() || stdout.trim()}`,
          ),
        );
    });
    child.stdin.end(input);
  });
}
function stop() {
  active?.kill("SIGKILL");
}
function signal(name) {
  interrupted = true;
  receipt.error = `Interrupted by ${name}`;
  stop();
}
process.once("SIGTERM", () => signal("SIGTERM"));
process.once("SIGINT", () => signal("SIGINT"));
const overall = setTimeout(() => signal("overall timeout"), 180_000);
async function execNode(source, input) {
  if (interrupted) throw new Error(receipt.error);
  return run(
    "docker",
    ["exec", "-i", container, "node", "--input-type=module", "-e", source],
    JSON.stringify(input),
  );
}
async function api(route, body, method = body ? "POST" : "GET") {
  return JSON.parse(
    await execNode(
      `
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const {route, body, method} = JSON.parse(input);
    const response = await fetch("http://127.0.0.1:7373" + route, {
      method,
      headers: {"Content-Type":"application/json", "Connection":"close"},
      ...(body === undefined ? {} : {body:JSON.stringify(body)}),
      signal: AbortSignal.timeout(5000)
    });
    const text = await response.text();
    let value; try { value = JSON.parse(text); } catch { value = text; }
    console.log(JSON.stringify({status: response.status, body:value}));
  `,
      { route, body, method },
    ),
  );
}
async function open(target) {
  const created = await api("/api/comparisons/document", {
    targetPath: target,
    autosave: target,
    handoff: "chat",
  });
  assert.equal(created.status, 201, JSON.stringify(created));
  const state = await api(`/api/comparisons/${created.body.id}/state`);
  assert.equal(state.status, 200);
  return state.body;
}
let sequence = 0;
function operation(state) {
  return {
    operationId: crypto.randomUUID(),
    pageInstanceId: "mounted-file-proof",
    operationSequence: ++sequence,
    operationContext: state.operationContext,
  };
}
function reconcile(state, draft, reason = "sync") {
  return {
    ...operation(state),
    expectedRevision: state.revision,
    baseRevision: state.revision,
    baseSignature: state.signature,
    base: state.draft,
    draft,
    expectedDisk: state.disk,
    localGeneration: sequence,
    reason,
    writeFile: true,
  };
}
async function readContainer(filename) {
  return JSON.parse(
    await execNode(
      `
    import fs from "node:fs";
    let input = ""; for await (const chunk of process.stdin) input += chunk;
    const filename = JSON.parse(input);
    const stat = fs.statSync(filename);
    console.log(JSON.stringify({text:fs.readFileSync(filename,"utf8"), inode:stat.ino, mode:stat.mode & 0o777}));
  `,
      filename,
    ),
  );
}
async function stage(name, action) {
  const stageStarted = Date.now();
  log("stage.started", { stage: name });
  try {
    const details = (await action()) ?? {};
    receipt.stages.push({
      name,
      status: "pass",
      seconds: (Date.now() - stageStarted) / 1000,
      ...details,
    });
    log("stage.passed", { stage: name, ...details });
  } catch (error) {
    receipt.stages.push({ name, status: "fail", message: error.message });
    throw error;
  }
}
async function observed(id, accepts) {
  const deadline = Date.now() + 12_000;
  let state;
  do {
    state = await api(`/api/comparisons/${id}/state`);
    assert.equal(state.status, 200);
    if (accepts(state.body)) return state.body;
    await new Promise((resolve) => setTimeout(resolve, 125));
  } while (Date.now() < deadline && !interrupted);
  throw new Error(
    `Watcher did not observe the expected file state: ${JSON.stringify(state.body.disk)}`,
  );
}
try {
  await fs.mkdir(results, { recursive: true });
  await fs.mkdir(path.join(temporary, "documents"), { recursive: true });
  await fs.mkdir(path.join(temporary, "state"));
  await fs.mkdir(path.join(temporary, "isolated"));
  await fs.chmod(path.join(temporary, "documents"), 0o777);
  await fs.chmod(path.join(temporary, "state"), 0o777);
  await fs.chmod(path.join(temporary, "isolated"), 0o777);
  const documents = path.join(temporary, "documents");
  const original = "# Shared document\n\nOriginal passage.\n";
  const hostSingle = path.join(temporary, "single.md");
  const hostFolder = path.join(documents, "draft.md");
  await fs.writeFile(hostSingle, original, { mode: 0o660 });
  await fs.writeFile(hostFolder, original, { mode: 0o660 });
  const script = `
    import {createApp} from "${packageRoot}/packages/server/dist/index.js";
    const host = createApp({projectDir:"/documents",homeDir:"/state",comparisonsDir:"/state/comparisons",processStateDir:"/state/process",allowFileBindMountWrites:true});
    const server = host.app.listen(7373,"127.0.0.1",()=>console.log(JSON.stringify({severity:"INFO",event:"mounted-file-proof.ready"})));
    process.once("SIGTERM",()=>{host.dispose();server.close(()=>process.exit(0));});
  `;
  await fs.writeFile(path.join(temporary, "server.mjs"), script);
  const mounts = [
    "--mount",
    `type=bind,src=${path.join(temporary, "isolated")},dst=/isolated`,
    "--mount",
    `type=bind,src=${hostSingle},dst=/isolated/draft.md`,
    "--mount",
    `type=bind,src=${documents},dst=/documents`,
    "--mount",
    `type=bind,src=${path.join(temporary, "state")},dst=/state`,
    "--mount",
    `type=bind,src=${path.join(temporary, "server.mjs")},dst=/proof-server.mjs,readonly`,
  ];
  if (compiled) {
    for (const name of ["server", "rfm"]) {
      const directory = path.join(repo, `packages/${name}/dist`);
      await fs.access(path.join(directory, "index.js"));
      mounts.push(
        "--mount",
        `type=bind,src=${directory},dst=${packageRoot}/packages/${name}/dist,readonly`,
      );
    }
  }
  receipt.imageId = await run("docker", [
    "image",
    "inspect",
    image,
    "--format",
    "{{.Id}}",
  ]);
  if (compiled) {
    receipt.compiledHashes = {};
    for (const filename of [
      "packages/server/dist/index.js",
      "packages/server/dist/comparisons.js",
      "packages/server/dist/document-watchers.js",
      "packages/rfm/dist/index.js",
    ])
      receipt.compiledHashes[filename] = crypto
        .createHash("sha256")
        .update(await fs.readFile(path.join(repo, filename)))
        .digest("hex");
  }
  if (interrupted) throw new Error(receipt.error);
  launched = true;
  await run("docker", [
    "run",
    "--detach",
    "--name",
    container,
    "--label",
    `roughdraft-mounted-proof=${runId}`,
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    "256m",
    "--memory-swap",
    "256m",
    "--pids-limit",
    "64",
    "--user",
    "0:0",
    "--group-add",
    String(process.getgid()),
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=32m",
    "--workdir",
    "/documents",
    ...mounts,
    "--entrypoint",
    "node",
    image,
    "/proof-server.mjs",
  ]);
  await stage("server-readiness", async () => {
    const deadline = Date.now() + 15_000;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const ready = await api("/api/status");
        if (ready.status === 200) return;
      } catch (error) {
        lastError = error.message;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(
      `Temporary server did not become ready: ${lastError ?? "no HTTP 200"}; logs: ${await run("docker", ["logs", container])}`,
    );
  });
  let single;
  let frozen;
  const outside = "# Shared document\n\nNewer host replacement.\n";
  await stage("single-file-host-replacement-is-hidden", async () => {
    single = await open("/isolated/draft.md");
    assert.equal(
      single.disk.observation ?? single.disk.availability,
      "unobservable",
    );
    frozen = await readContainer("/isolated/draft.md");
    await fs.writeFile(`${hostSingle}.replacement`, outside, { mode: 0o660 });
    await fs.rename(`${hostSingle}.replacement`, hostSingle);
    assert.equal(await fs.readFile(hostSingle, "utf8"), outside);
    assert.deepEqual(await readContainer("/isolated/draft.md"), frozen);
    assert.notEqual((await fs.stat(hostSingle)).ino, frozen.inode);
    return {
      observation: "unobservable",
      staleMountedInode: frozen.inode,
      hostReplacementInode: (await fs.stat(hostSingle)).ino,
    };
  });
  const comment = {
    id: "mount-comment",
    changeId: "document",
    content: "Keep this feedback.",
    createdAt: "2026-12-02T23:00:00.000Z",
  };
  const draft = {
    ...single.draft,
    markdown: `${original}\nMy unsaved work.\n`,
    cleanMarkdown: `${original}\nMy unsaved work.\n`,
    reviewComments: [comment],
  };
  const uiDrafts = {
    comments: {
      reply: { value: "Unfinished reply", original: "", editing: true },
    },
  };
  await stage("single-file-reconcile-pauses-before-writing", async () => {
    const response = await api(
      `/api/comparisons/${single.review.id}/reconcile`,
      reconcile(single, draft),
    );
    const mountedAfter = await readContainer("/isolated/draft.md");
    log("single-file.write-result", {
      httpStatus: response.status,
      outcome: response.body.status,
      mountedBytesUnchanged: mountedAfter.text === original,
      hostBytesUnchanged: (await fs.readFile(hostSingle, "utf8")) === outside,
    });
    assert.equal(response.status, 200);
    assert.equal(
      response.body.status,
      "incoming-changed",
      "An unobservable file must reject writes even with busy-mount fallback enabled",
    );
    assert.deepEqual(mountedAfter, frozen);
    assert.equal(await fs.readFile(hostSingle, "utf8"), outside);
    assert.equal(response.body.state.review.savedText, original);
  });
  await stage("single-file-legacy-write-routes-refuse", async () => {
    const save = await api(`/api/comparisons/${single.review.id}/save`, {
      revision: single.revision,
      ...draft,
    });
    assert.equal(save.status, 409, JSON.stringify(save));
    const put = await api(
      "/api/markdown-file?projectPath=%2Fisolated&path=draft.md",
      { content: draft.cleanMarkdown },
      "PUT",
    );
    assert.equal(put.status, 409, JSON.stringify(put));
    assert.deepEqual(await readContainer("/isolated/draft.md"), frozen);
    assert.equal(await fs.readFile(hostSingle, "utf8"), outside);
    return { saveStatus: save.status, markdownPutStatus: put.status };
  });
  await stage("single-file-draft-and-unfinished-feedback-recover", async () => {
    const checkpoint = await api(
      `/api/comparisons/${single.review.id}/checkpoint`,
      {
        pageInstanceId: "mounted-file-proof",
        recoveryId: "mounted-file-pause",
        conflictId: "unobservable-source",
        generation: 1,
        workingDraft: draft,
        uiDrafts,
        reason: "The mounted original is not observable.",
      },
    );
    assert.equal(checkpoint.status, 200, JSON.stringify(checkpoint));
    const recovered = await api(
      `/api/comparisons/${single.review.id}/checkpoints/${checkpoint.body.checkpointId}`,
    );
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.body.workingDraft, draft);
    assert.deepEqual(recovered.body.uiDrafts, uiDrafts);
    return { fullDraftAndCommentRetained: true, unfinishedReplyRetained: true };
  });
  await stage("single-file-save-separately-stays-available", async () => {
    const current = (await api(`/api/comparisons/${single.review.id}/state`))
      .body;
    const copied = await api(`/api/comparisons/${single.review.id}/copy`, {
      ...operation(current),
      path: "/documents/separate.md",
      workingDraft: draft,
      uiDrafts,
      generation: 2,
      relativeLinksAcknowledged: true,
    });
    assert.equal(copied.status, 200, JSON.stringify(copied));
    assert.equal(copied.body.status, "committed", JSON.stringify(copied));
    assert.equal(
      await fs.readFile(path.join(documents, "separate.md"), "utf8"),
      draft.cleanMarkdown,
    );
    assert.deepEqual(copied.body.state.draft.reviewComments, [comment]);
    assert.deepEqual(await readContainer("/isolated/draft.md"), frozen);
    assert.equal(await fs.readFile(hostSingle, "utf8"), outside);
  });
  let folder;
  await stage("folder-mount-follows-host-atomic-replacement", async () => {
    folder = await open("/documents/draft.md");
    assert.equal(folder.disk.availability, "available");
    assert.equal(folder.disk.observation, undefined);
    await fs.writeFile(`${hostFolder}.replacement`, outside, { mode: 0o660 });
    await fs.rename(`${hostFolder}.replacement`, hostFolder);
    folder = await observed(
      folder.review.id,
      (value) => value.disk?.text === outside,
    );
    assert.equal(folder.disk.availability, "available");
    assert.equal((await readContainer("/documents/draft.md")).text, outside);
  });
  await stage("folder-mount-saves-to-current-host-path", async () => {
    const text = `${outside}\nCompatible local detail.\n`;
    const next = { ...folder.draft, markdown: text, cleanMarkdown: text };
    const saved = await api(
      `/api/comparisons/${folder.review.id}/reconcile`,
      reconcile(folder, next, "adopt"),
    );
    assert.equal(saved.status, 200, JSON.stringify(saved));
    assert.equal(saved.body.status, "committed", JSON.stringify(saved));
    assert.equal(await fs.readFile(hostFolder, "utf8"), text);
    assert.equal((await fs.stat(hostFolder)).mode & 0o777, 0o660);
    folder = saved.body.state;
  });
  await stage(
    "folder-mount-disappearance-pauses-and-recreation-is-observed",
    async () => {
      await fs.unlink(hostFolder);
      const missing = await observed(
        folder.review.id,
        (value) => value.disk?.availability === "missing",
      );
      const blocked = await api(
        `/api/comparisons/${folder.review.id}/reconcile`,
        reconcile(missing, {
          ...missing.draft,
          markdown: "Do not recreate silently.\n",
          cleanMarkdown: "Do not recreate silently.\n",
        }),
      );
      assert.equal(
        blocked.body.status,
        "incoming-changed",
        JSON.stringify(blocked),
      );
      await assert.rejects(fs.access(hostFolder));
      const restored = "# Restored by outside writer\n\nCurrent file.\n";
      await fs.writeFile(hostFolder, restored, { mode: 0o660 });
      const available = await observed(
        folder.review.id,
        (value) =>
          value.disk?.availability === "available" &&
          value.disk.text === restored,
      );
      const final = `${restored}\nLocal editing resumed.\n`;
      const saved = await api(
        `/api/comparisons/${folder.review.id}/reconcile`,
        reconcile(
          available,
          { ...available.draft, markdown: final, cleanMarkdown: final },
          "adopt",
        ),
      );
      assert.equal(saved.body.status, "committed", JSON.stringify(saved));
      assert.equal(await fs.readFile(hostFolder, "utf8"), final);
    },
  );
  receipt.status = "pass";
} catch (error) {
  receipt.status = "fail";
  receipt.error = error.message;
  log("proof.failed", { message: error.message }, "ERROR");
  process.exitCode = 1;
} finally {
  clearTimeout(overall);
  if (launched) {
    try {
      await run("docker", [
        "exec",
        container,
        "node",
        "--input-type=module",
        "-e",
        `
        import fs from "node:fs";
        function allowCleanup(directory) {
          fs.chmodSync(directory,0o777);
          for (const item of fs.readdirSync(directory,{withFileTypes:true}))
            if (item.isDirectory()) allowCleanup(directory+"/"+item.name);
            else if (item.isFile()) fs.chmodSync(directory+"/"+item.name,0o666);
        }
        allowCleanup("/state");
        allowCleanup("/documents");
        allowCleanup("/isolated");
      `,
      ]);
    } catch (error) {
      receipt.permissionCleanupError = error.message;
    }
    try {
      await fs.writeFile(
        serverLogPath,
        `${await run("docker", ["logs", container])}\n`,
      );
    } catch (error) {
      receipt.serverLogError = error.message;
    }
    try {
      await run("docker", ["rm", "--force", container]);
      launched = false;
    } catch (error) {
      receipt.cleanupError = error.message;
    }
  }
  await fs.rm(temporary, { recursive: true, force: true });
  const inspected = spawnSync(
    "docker",
    [
      "container",
      "ls",
      "-a",
      "--filter",
      `name=^${container}$`,
      "--format",
      "{{.ID}}",
    ],
    {
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  receipt.cleanup = {
    containerAbsent: inspected.status === 0 && inspected.stdout.trim() === "",
    temporaryDirectoryRemoved: true,
  };
  if (!receipt.cleanup.containerAbsent || receipt.cleanupError) {
    receipt.status = "fail";
    process.exitCode = 1;
  }
  receipt.finishedAt = new Date().toISOString();
  receipt.seconds = (Date.now() - started) / 1000;
  await fs.mkdir(results, { recursive: true });
  await fs.writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  log("proof.finished", {
    status: receipt.status,
    receipt: receiptPath,
    seconds: receipt.seconds,
  });
  await fs.writeFile(logPath, `${logs.join("\n")}\n`);
}
