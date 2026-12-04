import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const packageRoot = "/usr/local/lib/node_modules/roughdraft";
const args = process.argv.slice(2);
function option(name) {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}
if (args.includes("--help") || !option("--image")) {
  console.log(
    "node scripts/verify-source-files.mjs --image IMAGE [--compiled] [--label NAME]\n" +
      "Exercise source-host file access with an existing Roughdraft Docker image.\n" +
      "Only the socket directory and private review data enter the container; originals stay on the host.\n" +
      "--compiled overlays this checkout's built server/RFM output.",
  );
  process.exit(args.includes("--help") ? 0 : 2);
}
const image = option("--image");
const compiled = args.includes("--compiled");
const label = option("--label") ?? (compiled ? "candidate" : "installed");
assert.match(label, /^[a-zA-Z0-9_-]{1,48}$/);
const runId = crypto.randomUUID();
const container = `roughdraft-source-proof-${runId}`;
const temporary = path.join(repo, ".test-tmp", container);
const runtime = path.join(
  os.homedir(),
  ".cache/roughdraft-source-proof",
  runId.slice(0, 12),
);
const socketPath = path.join(runtime, "source.sock");
assert(Buffer.byteLength(socketPath) <= 100, "Source socket path is too long");
const results = path.join(repo, "test-results/source-file-service");
const receiptPath = path.join(results, `container-${label}.json`);
const serverLogPath = path.join(results, `container-${label}-server.jsonl`);
const sourceLogPath = path.join(results, `container-${label}-source.jsonl`);
const proofLogPath = path.join(results, `container-${label}.jsonl`);
const originalDirectory = path.join(temporary, "originals", "nested 文書");
const hostFile = path.join(originalDirectory, "Release notes 文書.md");
const hostExact = path.join(
  temporary,
  "exact-original",
  "An arbitrary file.md",
);
const target = "/connected/library/Release notes 文書.md";
const exactTarget = "/connected/exact.md";
const privateState = path.join(temporary, "review-state");
const configPath = path.join(temporary, "source-config.json");
const sourceId = `proof-${runId}`;
const receipt = {
  status: "running",
  startedAt: new Date().toISOString(),
  image,
  compiled,
  nodeVersion: process.version,
  verifierSha256: crypto
    .createHash("sha256")
    .update(await fs.readFile(fileURLToPath(import.meta.url)))
    .digest("hex"),
  ownedContainer: container,
  ownedTemporaryDirectory: temporary,
  ownedExternalDirectory: runtime,
  stages: [],
};
const started = Date.now();
const logs = [];
let sourceLogs = "";
let source = null;
let launched = false;
const active = new Set();
let interrupted = false;
let sequence = 0;
function log(event, fields = {}, severity = "info") {
  const line = JSON.stringify({
    at: new Date().toISOString(),
    severity,
    event,
    ...fields,
  });
  logs.push(line);
  console.log(line);
}
function interrupt(signal) {
  interrupted = true;
  receipt.error = `Interrupted by ${signal}`;
  for (const child of active) child.kill("SIGKILL");
  source?.kill("SIGTERM");
}
process.once("SIGINT", () => interrupt("SIGINT"));
process.once("SIGTERM", () => interrupt("SIGTERM"));
const overall = setTimeout(() => interrupt("overall timeout"), 180_000);
function assertRunning() {
  if (interrupted) throw new Error(receipt.error);
}
function run(command, commandArgs, input, timeout = 20_000, onStdout) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    active.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      onStdout?.(stdout);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.once("error", (error) => {
      active.delete(child);
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      active.delete(child);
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
            `${command} exited ${code ?? signal}: ${stderr.trim() || stdout.trim()}`,
          ),
        );
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
async function stage(name, action) {
  assertRunning();
  const before = Date.now();
  log("stage.started", { stage: name });
  try {
    const details = (await action()) ?? {};
    receipt.stages.push({
      name,
      status: "pass",
      seconds: (Date.now() - before) / 1000,
      ...details,
    });
    log("stage.passed", { stage: name, ...details });
  } catch (error) {
    receipt.stages.push({ name, status: "fail", message: error.message });
    throw error;
  }
}
async function startSource() {
  assertRunning();
  const cli = path.join(repo, "packages/server/bin/roughdraft.mjs");
  const child = spawn(
    process.execPath,
    [cli, "source-service", "--config", configPath],
    {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: repo,
      env: { ...process.env, ROUGHDRAFT_UPDATE_CHECK: "0" },
    },
  );
  source = child;
  receipt.sourceProcessIds ??= [];
  receipt.sourceProcessIds.push(child.pid);
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      sourceLogs += chunk;
    });
  let launchError;
  child.once("error", (error) => {
    launchError = error;
  });
  await fs.writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    assertRunning();
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Source CLI exited early: ${output}`);
    const ready = output
      .split("\n")
      .find((line) => line.includes('"source-service.ready"'));
    if (ready) return JSON.parse(ready).epoch;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Source CLI did not become ready: ${output}`);
}
async function stopSource() {
  const child = source;
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    const closed = new Promise((resolve) => child.once("close", resolve));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
    await closed;
    clearTimeout(timer);
  }
  source = null;
}
async function execNode(sourceCode, input) {
  assertRunning();
  return run(
    "docker",
    ["exec", "-i", container, "node", "--input-type=module", "-e", sourceCode],
    JSON.stringify(input),
  );
}
async function api(
  route,
  body,
  method = body ? "POST" : "GET",
  binary = false,
) {
  return JSON.parse(
    await execNode(
      `
    import crypto from "node:crypto";
    let input="";for await(const chunk of process.stdin)input+=chunk;
    const {route,body,method,binary}=JSON.parse(input);
    const response=await fetch("http://127.0.0.1:7373"+route,{
      method,headers:{"Content-Type":"application/json","Connection":"close"},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(6000)
    });
    const bytes=Buffer.from(await response.arrayBuffer());
    let value=bytes.toString();try{value=JSON.parse(value)}catch{}
    console.log(JSON.stringify({status:response.status,...(binary?{length:bytes.length,sha256:crypto.createHash("sha256").update(bytes).digest("hex")}:{body:value})}));
  `,
      { route, body, method, binary },
    ),
  );
}
async function state(id) {
  const response = await api(`/api/comparisons/${id}/state`);
  assert.equal(response.status, 200, JSON.stringify(response));
  return response.body;
}
async function open(filename) {
  const response = await api("/api/comparisons/document", {
    targetPath: filename,
    autosave: filename,
    handoff: "chat",
  });
  assert.equal(response.status, 201, JSON.stringify(response));
  return state(response.body.id);
}
function reconcile(current, draft, reason = "sync") {
  return {
    operationId: crypto.randomUUID(),
    pageInstanceId: "source-file-proof",
    operationSequence: ++sequence,
    operationContext: current.operationContext,
    expectedRevision: current.revision,
    baseRevision: current.revision,
    baseSignature: current.signature,
    base: current.draft,
    draft,
    expectedDisk: current.disk,
    localGeneration: sequence,
    reason,
    writeFile: true,
  };
}
async function observed(id, accepts) {
  const deadline = Date.now() + 12_000;
  let current;
  do {
    current = await state(id);
    if (accepts(current)) return current;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline && !interrupted);
  throw new Error(
    `Expected source observation did not arrive: ${JSON.stringify(current?.disk)}`,
  );
}
async function observedOutsideEvent(id, initialVersion, action) {
  let announce;
  const ready = new Promise((resolve) => {
    announce = resolve;
  });
  const stream = run(
    "docker",
    [
      "exec",
      "-i",
      container,
      "node",
      "--input-type=module",
      "-e",
      `
    let input="";for await(const chunk of process.stdin)input+=chunk;
    const {id,initialVersion}=JSON.parse(input);
    const response=await fetch("http://127.0.0.1:7373/api/comparisons/events?protocol=1&ids="+encodeURIComponent(id),{signal:AbortSignal.timeout(12000)});
    if(response.status!==200)throw new Error("Event stream HTTP "+response.status);
    const reader=response.body.getReader();const decoder=new TextDecoder();let buffer="";let done=false;
    while(!done){
      const next=await reader.read();if(next.done)throw new Error("Event stream ended early");buffer+=decoder.decode(next.value,{stream:true});
      let boundary;
      while((boundary=buffer.indexOf("\\n\\n"))>=0){
        const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
        const line=frame.split("\\n").find(line=>line.startsWith("data: "));if(!line)continue;
        const event=JSON.parse(line.slice(6));
        if(event.reason==="initial")console.log(JSON.stringify({watchReady:true}));
        else if(event.diskVersion&&event.diskVersion!==initialVersion){console.log(JSON.stringify({event}));done=true;break;}
      }
    }
    await reader.cancel();
  `,
    ],
    JSON.stringify({ id, initialVersion }),
    15_000,
    (output) => {
      if (output.includes('"watchReady":true')) announce();
    },
  );
  // Attach a rejection handler before waiting for the initial stream frame.
  const earlyFailure = stream.then(() => {
    throw new Error("Event stream ended before its initial frame");
  });
  await Promise.race([ready, earlyFailure]);
  await action();
  const output = await stream;
  return JSON.parse(output.split("\n").at(-1)).event;
}
async function replace(text) {
  await fs.writeFile(`${hostFile}.replacement`, text, { mode: 0o640 });
  await fs.rename(`${hostFile}.replacement`, hostFile);
}
try {
  await fs.mkdir(results, { recursive: true });
  await fs.writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  for (const directory of [
    originalDirectory,
    path.dirname(hostExact),
    privateState,
    runtime,
  ])
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const original = "# Release notes\n\nA paragraph on the source host.\n";
  await fs.writeFile(hostFile, original, { mode: 0o640 });
  await fs.writeFile(
    hostExact,
    "# Exact-file grant\n\nIndependent original.\n",
    { mode: 0o600 },
  );
  const imageBytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082",
    "hex",
  );
  await fs.writeFile(path.join(originalDirectory, "picture.png"), imageBytes);
  await fs.writeFile(
    configPath,
    JSON.stringify({
      sourceId,
      socketPath,
      stateDirectory: path.join(temporary, "source-state"),
      grants: [
        { path: originalDirectory, kind: "directory" },
        { path: hostExact, kind: "file" },
      ],
    }),
  );
  let firstEpoch;
  await stage("actual-source-cli-ready", async () => {
    firstEpoch = await startSource();
    return { sourceId, epoch: firstEpoch };
  });
  const security = JSON.parse(
    await run("docker", ["info", "--format", "{{json .SecurityOptions}}"]),
  );
  const rootless = security.some((option) => option === "name=rootless");
  // Rootless container UID 0 maps to this host account. A numeric host UID
  // inside that user namespace maps to a different subordinate host account.
  const containerUser = rootless
    ? "0:0"
    : `${process.getuid()}:${process.getgid()}`;
  receipt.containerUser = containerUser;
  receipt.rootlessDocker = rootless;
  receipt.imageId = await run("docker", [
    "image",
    "inspect",
    image,
    "--format",
    "{{.Id}}",
  ]);
  const mounts = [
    "--mount",
    `type=bind,src=${runtime},dst=/source-runtime,readonly`,
    "--mount",
    `type=bind,src=${privateState},dst=/state`,
  ];
  if (compiled) {
    receipt.compiledHashes = {};
    for (const name of ["server", "rfm"]) {
      const directory = path.join(repo, `packages/${name}/dist`);
      await fs.access(path.join(directory, "index.js"));
      mounts.push(
        "--mount",
        `type=bind,src=${directory},dst=${packageRoot}/packages/${name}/dist,readonly`,
      );
    }
    for (const filename of [
      "packages/server/dist/index.js",
      "packages/server/dist/source-file-service.js",
      "packages/server/dist/file-access.js",
      "packages/rfm/dist/index.js",
    ])
      receipt.compiledHashes[filename] = crypto
        .createHash("sha256")
        .update(await fs.readFile(path.join(repo, filename)))
        .digest("hex");
  }
  await fs.writeFile(
    path.join(privateState, "server.mjs"),
    `
    import {createApp} from "${packageRoot}/packages/server/dist/index.js";
    const host=createApp({projectDir:"/connected",homeDir:"/state",comparisonsDir:"/state/reviews",processStateDir:"/state/process",
      sourceFiles:[{sourceId:${JSON.stringify(sourceId)},socketPath:"/source-runtime/source.sock",mappings:[
        {localPath:"/connected/library",sourcePath:${JSON.stringify(originalDirectory)},kind:"directory"},
        {localPath:${JSON.stringify(exactTarget)},sourcePath:${JSON.stringify(hostExact)},kind:"file"}
      ]}]
    });
    const server=host.app.listen(7373,"127.0.0.1",()=>console.log(JSON.stringify({severity:"info",event:"source-proof.ready"})));
    process.once("SIGTERM",()=>{host.dispose();server.close(()=>process.exit(0));});
  `,
  );
  launched = true;
  await run("docker", [
    "run",
    "--detach",
    "--name",
    container,
    "--label",
    `roughdraft-source-proof=${runId}`,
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
    containerUser,
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=32m",
    "--workdir",
    "/state",
    ...mounts,
    "--entrypoint",
    "node",
    image,
    "/state/server.mjs",
  ]);
  await stage("private-container-readiness-and-mount-boundary", async () => {
    const deadline = Date.now() + 15_000;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await api("/api/status");
        if (last.status === 200) break;
      } catch (error) {
        last = error.message;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(last?.status, 200, JSON.stringify(last));
    const inspection = JSON.parse(
      await run("docker", ["inspect", container]),
    )[0];
    const destinations = inspection.Mounts.filter(
      (mount) => mount.Type === "bind",
    ).map((mount) => mount.Destination);
    assert.deepEqual(
      destinations.sort(),
      [
        "/source-runtime",
        "/state",
        ...(compiled
          ? [
              `${packageRoot}/packages/server/dist`,
              `${packageRoot}/packages/rfm/dist`,
            ]
          : []),
      ].sort(),
    );
    const pathsAbsent = JSON.parse(
      await execNode(
        `import fs from "node:fs";let input="";for await(const chunk of process.stdin)input+=chunk;console.log(JSON.stringify(JSON.parse(input).every(p=>!fs.existsSync(p))));`,
        [hostFile, hostExact, target, exactTarget],
      ),
    );
    assert.equal(pathsAbsent, true);
    assert.equal(inspection.HostConfig.NetworkMode, "none");
    assert.equal(inspection.HostConfig.ReadonlyRootfs, true);
    assert.equal(inspection.HostConfig.Memory, 256 * 1024 * 1024);
    assert.equal(inspection.State.OOMKilled, false);
    assert.deepEqual(inspection.HostConfig.CapDrop, ["ALL"]);
    assert.deepEqual(inspection.HostConfig.PortBindings, {});
    return {
      originalsMounted: false,
      publicPorts: inspection.HostConfig.PortBindings,
      networkMode: inspection.HostConfig.NetworkMode,
      memoryLimitBytes: inspection.HostConfig.Memory,
      readOnlyRoot: inspection.HostConfig.ReadonlyRootfs,
      noOom: !inspection.State.OOMKilled,
    };
  });
  let current;
  await stage("open-unmounted-directory-and-exact-file-originals", async () => {
    current = await open(target);
    assert.equal(current.disk.text, original);
    assert.equal(current.review.sourceBindings[target].sourceId, sourceId);
    const exact = await open(exactTarget);
    assert.match(exact.disk.text, /Independent original/);
    const blocked = await api(
      `/api/source-files/inspect?path=${encodeURIComponent("/connected/not-granted.md")}`,
    );
    assert.equal(blocked.status, 200);
    assert.deepEqual(blocked.body, { managed: false });
    const unmapped = await api("/api/comparisons/document", {
      targetPath: "/connected/not-granted.md",
      autosave: "/connected/not-granted.md",
      handoff: "chat",
    });
    assert.notEqual(unmapped.status, 201);
    return {
      directoryMapping: true,
      exactFileMapping: true,
      unrelatedPathDenied: true,
    };
  });
  await stage("binary-relative-image-read", async () => {
    const imageResponse = await api(
      "/api/files?projectPath=%2Fconnected%2Flibrary&path=picture.png",
      undefined,
      "GET",
      true,
    );
    assert.equal(imageResponse.status, 200, JSON.stringify(imageResponse));
    assert.equal(imageResponse.length, imageBytes.length);
    assert.equal(
      imageResponse.sha256,
      crypto.createHash("sha256").update(imageBytes).digest("hex"),
    );
    return { bytes: imageBytes.length, sha256: imageResponse.sha256 };
  });
  const outside = "# Release notes\n\nOutside atomic replacement.\n";
  await stage("outside-atomic-replacement-and-stale-save-guard", async () => {
    const stale = current;
    const inode = (await fs.stat(hostFile)).ino;
    const event = await observedOutsideEvent(
      current.review.id,
      current.disk.version,
      () => replace(outside),
    );
    assert.equal(event.reviewId, current.review.id);
    assert.notEqual((await fs.stat(hostFile)).ino, inode);
    const rejected = await api(
      `/api/comparisons/${current.review.id}/reconcile`,
      reconcile(stale, {
        ...stale.draft,
        markdown: "Stale overwrite.\n",
        cleanMarkdown: "Stale overwrite.\n",
      }),
    );
    assert.equal(rejected.status, 200, JSON.stringify(rejected));
    assert.equal(
      rejected.body.status,
      "incoming-changed",
      JSON.stringify(rejected),
    );
    current = await observed(
      current.review.id,
      (value) => value.disk.text === outside,
    );
    assert.equal(await fs.readFile(hostFile, "utf8"), outside);
  });
  await stage(
    "guarded-save-writes-current-original-and-preserves-mode",
    async () => {
      const text = `${outside}\nA local compatible addition.\n`;
      const saved = await api(
        `/api/comparisons/${current.review.id}/reconcile`,
        reconcile(
          current,
          { ...current.draft, markdown: text, cleanMarkdown: text },
          "adopt",
        ),
      );
      assert.equal(saved.status, 200, JSON.stringify(saved));
      assert.equal(saved.body.status, "committed", JSON.stringify(saved));
      assert.equal(await fs.readFile(hostFile, "utf8"), text);
      assert.equal((await fs.stat(hostFile)).mode & 0o777, 0o640);
      current = saved.body.state;
    },
  );
  await stage(
    "disappearance-pauses-without-recreation-and-follows-return",
    async () => {
      await fs.unlink(hostFile);
      current = await observed(
        current.review.id,
        (value) => value.disk.availability === "missing",
      );
      const blocked = await api(
        `/api/comparisons/${current.review.id}/reconcile`,
        reconcile(current, {
          ...current.draft,
          markdown: "Unsaved during disappearance.\n",
          cleanMarkdown: "Unsaved during disappearance.\n",
        }),
      );
      assert.notEqual(
        blocked.body.status,
        "committed",
        JSON.stringify(blocked),
      );
      await assert.rejects(fs.access(hostFile));
      const returned = "# Recreated original\n\nCurrent source content.\n";
      await fs.writeFile(hostFile, returned, { mode: 0o640 });
      current = await observed(
        current.review.id,
        (value) =>
          value.disk.text === returned &&
          value.disk.availability === "available",
      );
    },
  );
  await stage(
    "service-outage-preserves-complete-draft-and-unfinished-feedback",
    async () => {
      await stopSource();
      const fresh = await state(current.review.id);
      assert.equal(fresh.disk.availability, "unreadable");
      const draft = {
        ...current.draft,
        markdown: "# Work preserved during outage\n",
        cleanMarkdown: "# Work preserved during outage\n",
        reviewComments: [
          {
            id: "source-comment",
            changeId: "document",
            content: "Preserve this comment.",
            createdAt: new Date().toISOString(),
          },
        ],
      };
      const attempted = await api(
        `/api/comparisons/${current.review.id}/reconcile`,
        reconcile(current, draft),
      );
      assert.notEqual(
        attempted.body.status,
        "committed",
        JSON.stringify(attempted),
      );
      const uiDrafts = {
        comments: {
          reply: { value: "Unfinished reply", original: "", editing: true },
        },
      };
      const checkpoint = await api(
        `/api/comparisons/${current.review.id}/checkpoint`,
        {
          pageInstanceId: "source-file-proof",
          recoveryId: "source-outage",
          conflictId: "source-unavailable",
          generation: 1,
          workingDraft: draft,
          uiDrafts,
          reason: "Source host unavailable.",
        },
      );
      assert.equal(checkpoint.status, 200, JSON.stringify(checkpoint));
      const recovered = await api(
        `/api/comparisons/${current.review.id}/checkpoints/${checkpoint.body.checkpointId}`,
      );
      assert.equal(recovered.status, 200);
      assert.deepEqual(recovered.body.workingDraft, draft);
      assert.deepEqual(recovered.body.uiDrafts, uiDrafts);
      assert.match(
        await fs.readFile(hostFile, "utf8"),
        /Current source content/,
      );
      return {
        fullDraftAndCommentRetained: true,
        unfinishedReplyRetained: true,
        fallbackWrite: false,
      };
    },
  );
  await stage(
    "socket-directory-reconnection-follows-new-service-epoch",
    async () => {
      await replace("# Source changed while disconnected\n\nFresh original.\n");
      const nextEpoch = await startSource();
      assert.notEqual(nextEpoch, firstEpoch);
      current = await observed(
        current.review.id,
        (value) =>
          value.disk.text?.includes("Fresh original.") &&
          value.disk.availability === "available",
      );
      const finalText = `${current.disk.text}\nEditing resumed after reconnection.\n`;
      const saved = await api(
        `/api/comparisons/${current.review.id}/reconcile`,
        reconcile(
          current,
          { ...current.draft, markdown: finalText, cleanMarkdown: finalText },
          "adopt",
        ),
      );
      assert.equal(saved.body.status, "committed", JSON.stringify(saved));
      assert.equal(await fs.readFile(hostFile, "utf8"), finalText);
      return {
        serviceEpochChanged: true,
        originalSourceIdentityUnchanged: true,
      };
    },
  );
  receipt.status = "pass";
} catch (error) {
  receipt.status = "fail";
  receipt.error = interrupted ? receipt.error : error.message;
  log("proof.failed", { message: receipt.error }, "error");
  process.exitCode = 1;
} finally {
  clearTimeout(overall);
  await stopSource();
  if (launched) {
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
  await fs.rm(runtime, { recursive: true, force: true });
  const inspect = spawnSync(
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
    { encoding: "utf8", timeout: 10_000 },
  );
  receipt.cleanup = {
    containerAbsent: inspect.status === 0 && inspect.stdout.trim() === "",
    sourceProcessStopped: source === null,
    temporaryDirectoryRemoved: true,
    externalSocketDirectoryRemoved: true,
  };
  if (!receipt.cleanup.containerAbsent || receipt.cleanupError) {
    receipt.status = "fail";
    process.exitCode = 1;
  }
  receipt.finishedAt = new Date().toISOString();
  receipt.seconds = (Date.now() - started) / 1000;
  await fs.mkdir(results, { recursive: true });
  await fs.writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  await fs.writeFile(sourceLogPath, sourceLogs);
  log("proof.finished", {
    status: receipt.status,
    receipt: receiptPath,
    seconds: receipt.seconds,
  });
  await fs.writeFile(proofLogPath, `${logs.join("\n")}\n`);
}
