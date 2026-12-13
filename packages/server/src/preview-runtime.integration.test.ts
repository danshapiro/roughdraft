import { type ChildProcess, execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  cliEnvironment,
  parsePreviewArgs,
  preparePreviewRuntime,
  runPreview,
} from "../../../scripts/preview.mjs";

const execute = promisify(execFile);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const roots: string[] = [];
const children: ChildProcess[] = [];
const managedPids: number[] = [];

async function isPidAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function stopPid(pid: number): Promise<void> {
  if (!(await isPidAlive(pid))) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!(await isPidAlive(pid))) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

async function fixture() {
  await fs.mkdir(path.join(repoRoot, ".test-tmp"), { recursive: true });
  const root = await fs.mkdtemp(path.join(repoRoot, ".test-tmp/preview-"));
  roots.push(root);
  const documentPath = path.join(root, "guide.md");
  const frontendDir = path.join(root, "frontend");
  await fs.mkdir(frontendDir);
  await fs.writeFile(
    path.join(frontendDir, "index.html"),
    '<!doctype html><html><head><title>Roughdraft</title></head><body><div id="root">Roughdraft fixture</div><script type="module" src="/app.js"></script></body></html>',
  );
  await fs.writeFile(
    documentPath,
    "# Guide\n\nReal document with **formatting**.\n",
  );
  return {
    root,
    documentPath,
    frontendDir,
    repoRoot,
    runtimeBaseDir: path.join(root, "runtimes"),
    title: "Guide review",
    autosave: "none",
  };
}

async function freePort() {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function start(runtime: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(runtime, "launch.mjs")], {
    cwd: runtime,
    env: { ...process.env, ...extraEnv, PORT: String(port) },
    stdio: "pipe",
  });
  children.push(child);
  let logs = "";
  child.stdout?.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr?.on("data", (chunk) => {
    logs += chunk;
  });
  const url = `http://127.0.0.1:${port}/`;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null)
      throw new Error(`Standalone server exited: ${logs}`);
    try {
      const response = await fetch(`${url}api/status`);
      if (response.ok) return { url, port };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Standalone server did not start: ${logs}`);
}

async function fakeDevservers(root: string, url: string) {
  const bin = path.join(root, "devservers.mjs");
  const callsFile = path.join(root, "managed-calls.jsonl");
  await fs.writeFile(
    bin,
    `#!/usr/bin/env node\nimport fs from 'node:fs';\nconst args=process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(callsFile)},JSON.stringify(args)+'\\n');\nconsole.log(JSON.stringify({id:'test-preview',url:${JSON.stringify(url)},state:'active',review:true,review_hold:true,expires_at:null,access:{state:'ready'}}));\n`,
    { mode: 0o755 },
  );
  return { bin, callsFile };
}

async function createFakeDevserversHarness(root: string) {
  const bin = path.join(root, "devservers-harness.mjs");
  const callsFile = path.join(root, "managed-calls.jsonl");
  const stateFile = path.join(root, "fake-devservers-state.json");
  const pidsFile = path.join(root, "fake-devservers-pids.jsonl");
  const logFile = path.join(root, "fake-devservers-child.log");

  const computeId = (cwd: string, name: string) => {
    const resolved = path.resolve(cwd);
    const slug =
      `${path.basename(resolved).toLowerCase()}-${name.toLowerCase()}`
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 34) || "preview";
    const hash = crypto
      .createHash("sha256")
      .update(JSON.stringify([resolved, name]))
      .digest("hex")
      .slice(0, 12);
    return `${slug}-${hash}`;
  };

  const script = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const callsFile = ${JSON.stringify(callsFile)};
const stateFile = ${JSON.stringify(stateFile)};
const pidsFile = ${JSON.stringify(pidsFile)};
const logFile = ${JSON.stringify(logFile)};

const rawArgs = process.argv.slice(2);
fs.appendFileSync(callsFile, JSON.stringify(rawArgs) + "\\n");

const sepIndex = rawArgs.indexOf("--");
const flags = sepIndex >= 0 ? rawArgs.slice(0, sepIndex) : rawArgs;
const launchArgv = sepIndex >= 0 ? rawArgs.slice(sepIndex + 1) : null;
const action = flags[0];

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return { servers: {} };
  }
}

function writeState(data) {
  fs.writeFileSync(stateFile, JSON.stringify(data, null, 2));
}

function computeId(cwd, name) {
  const resolved = path.resolve(cwd);
  const slug = (path.basename(resolved).toLowerCase() + "-" + name.toLowerCase())
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 34) || "preview";
  const hash = crypto
    .createHash("sha256")
    .update(JSON.stringify([resolved, name]))
    .digest("hex")
    .slice(0, 12);
  return slug + "-" + hash;
}

function flagValue(name) {
  const index = flags.indexOf(name);
  return index >= 0 ? flags[index + 1] : undefined;
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

async function stopPid(pid) {
  if (!isAlive(pid)) return;
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  try { process.kill(pid, "SIGKILL"); } catch {}
}

async function allocatePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function spawnServer(record) {
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(record.argv[0], record.argv.slice(1), {
    cwd: record.cwd,
    env: { ...process.env, PORT: String(record.port) },
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);
  fs.appendFileSync(pidsFile, String(child.pid) + "\\n");
  record.pid = child.pid;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (!isAlive(child.pid)) {
      throw new Error("Harness child exited early for " + record.id);
    }
    try {
      const response = await fetch(record.url + "api/status", {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for harness child " + record.id);
}

const state = readState();

if (action === "start") {
  const cwd = path.resolve(flagValue("--cwd") || process.cwd());
  const name = flagValue("--name") || "main";
  const id = computeId(cwd, name);
  const existing = state.servers[id];
  if (existing && JSON.stringify(existing.argv) !== JSON.stringify(launchArgv)) {
    process.stderr.write("Conflicting recipe for " + id + "; use devservers update " + id + " or --name\\n");
    process.exit(1);
  }
  const record = existing ?? {
    id,
    cwd,
    name,
    argv: launchArgv,
    port: await allocatePort(),
    pid: null,
  };
  record.url = "http://127.0.0.1:" + record.port + "/";
  if (!isAlive(record.pid)) {
    await spawnServer(record);
  }
  state.servers[id] = record;
  writeState(state);
  console.log(JSON.stringify({
    id,
    url: record.url,
    state: "active",
    main_pid: record.pid,
    review: true,
    review_hold: true,
    expires_at: null,
    access: { state: "ready" },
  }));
} else if (action === "restart" || action === "update") {
  const id = flags[1];
  const record = state.servers[id];
  if (!record) {
    process.stderr.write("Unknown preview: " + id + "\\n");
    process.exit(1);
  }
  if (action === "update" && launchArgv && launchArgv.length > 0) {
    record.argv = launchArgv;
  }
  await stopPid(record.pid);
  if (!record.port) record.port = await allocatePort();
  record.url = "http://127.0.0.1:" + record.port + "/";
  await spawnServer(record);
  state.servers[id] = record;
  writeState(state);
  console.log(JSON.stringify({
    id,
    url: record.url,
    state: "active",
    main_pid: record.pid,
    review: true,
    review_hold: true,
    expires_at: null,
  }));
} else if (action === "keep" || action === "check") {
  const id = flags[1];
  const record = state.servers[id];
  if (!record) {
    process.stderr.write("Unknown preview: " + id + "\\n");
    process.exit(1);
  }
  console.log(JSON.stringify({
    id,
    url: record.url,
    state: "active",
    main_pid: record.pid,
    review: true,
    review_hold: true,
    expires_at: null,
    access: { state: "ready" },
  }));
} else {
  process.stderr.write("Unsupported action: " + action + "\\n");
  process.exit(1);
}
`;
  await fs.writeFile(bin, script, { mode: 0o755 });

  return {
    bin,
    callsFile,
    stateFile,
    pidsFile,
    async calls(): Promise<string[][]> {
      const content = await fs.readFile(callsFile, "utf8").catch(() => "");
      return content
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    },
    async pids(): Promise<number[]> {
      const content = await fs.readFile(pidsFile, "utf8").catch(() => "");
      return content
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => Number(line))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
    },
    async seedConflictingRecipe(cwd: string, name = "review") {
      const id = computeId(cwd, name);
      const port = await freePort();
      let state: { servers: Record<string, unknown> } = { servers: {} };
      try {
        state = JSON.parse(await fs.readFile(stateFile, "utf8"));
      } catch {}
      state.servers[id] = {
        id,
        cwd: path.resolve(cwd),
        name,
        argv: ["/nonexistent/node", "/nonexistent/launch.mjs"],
        port,
        pid: null,
        url: `http://127.0.0.1:${port}/`,
      };
      await fs.writeFile(stateFile, JSON.stringify(state, null, 2));
      return id;
    },
  };
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    }
  }
  for (const root of roots) {
    try {
      const content = fsSync.readFileSync(
        path.join(root, "fake-devservers-pids.jsonl"),
        "utf8",
      );
      for (const line of content.split("\n").filter(Boolean)) {
        const pid = Number(line);
        if (Number.isInteger(pid) && pid > 0) managedPids.push(pid);
      }
    } catch {}
  }
  for (const pid of managedPids.splice(0)) {
    await stopPid(pid);
  }
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("durable preview", () => {
  it("parses explicit documents, before references, slots, and fresh flags cleanly", () => {
    expect(parsePreviewArgs([], repoRoot)).toMatchObject({
      documentPath: path.join(repoRoot, "README.md"),
      autosave: "none",
      slot: "default",
      fresh: false,
    });
    expect(
      parsePreviewArgs(
        [
          "--document",
          "README.md",
          "--before-ref",
          "main",
          "--title",
          "Read me",
          "--autosave",
          "saved.md",
          "--slot",
          "feature-x",
          "--fresh",
          "--json",
          "--no-open",
        ],
        repoRoot,
      ),
    ).toMatchObject({
      beforeRef: "main",
      title: "Read me",
      autosave: path.join(repoRoot, "saved.md"),
      slot: "feature-x",
      fresh: true,
      json: true,
      noOpen: true,
    });
    expect(() =>
      parsePreviewArgs(["--before", "a.md", "--before-ref", "main"], repoRoot),
    ).toThrow(/before/);
    expect(() => parsePreviewArgs(["--document"], repoRoot)).toThrow(
      /document/,
    );
    expect(() => parsePreviewArgs(["--slot", "../bad"], repoRoot)).toThrow(
      /slot/i,
    );
    expect(() => parsePreviewArgs(["--slot", "bad/slot"], repoRoot)).toThrow(
      /slot/i,
    );
    expect(() => parsePreviewArgs(["--slot", "bad slot"], repoRoot)).toThrow(
      /slot/i,
    );
  });

  it("preserves documents and standalone server/CLI dependencies after their original source is gone", async () => {
    const options = await fixture();
    await fs.appendFile(
      options.documentPath,
      "A long document keeps the CLI JSON output above the pipe buffer.\n".repeat(
        3000,
      ),
    );
    const beforePath = path.join(options.root, "before.md");
    await fs.writeFile(beforePath, "# Guide\n\nBefore.\n");
    const prepared = await preparePreviewRuntime({ ...options, beforePath });
    const movedRuntime = path.join(options.root, "preserved");
    await fs.rename(prepared.runtimeDir, movedRuntime);
    expect(await fs.readlink(path.join(movedRuntime, "current"))).toBe(
      path.join("releases", prepared.buildHash),
    );
    await fs.rm(options.documentPath);
    await fs.rm(options.frontendDir, { recursive: true });
    const guard = path.join(options.root, "runtime-guard.mjs");
    await fs.writeFile(
      guard,
      `import { registerHooks } from 'node:module';\nimport { fileURLToPath } from 'node:url';\nimport path from 'node:path';\nconst root=process.env.TEST_PRESERVED_RUNTIME;\nregisterHooks({resolve(specifier, context, next) { const resolved=next(specifier, context); if (resolved.url.startsWith('file:')) { const relative=path.relative(root,fileURLToPath(resolved.url)); if (relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)) throw new Error('Module resolved outside preserved runtime: '+resolved.url); } return resolved; }});\n`,
    );
    const guardedEnv = {
      ...process.env,
      NODE_OPTIONS: `--import=${guard}`,
      TEST_PRESERVED_RUNTIME: movedRuntime,
    };
    await expect(
      execute(
        process.execPath,
        ["--input-type=module", "-e", "await import('esbuild')"],
        { cwd: movedRuntime, env: guardedEnv },
      ),
    ).rejects.toThrow(/outside preserved runtime/);
    const { url } = await start(movedRuntime, guardedEnv);
    expect(await (await fetch(url)).text()).toContain("Roughdraft fixture");
    const cli = path.join(
      movedRuntime,
      path.relative(prepared.runtimeDir, prepared.cliPath),
    );
    const after = path.join(
      movedRuntime,
      path.relative(prepared.runtimeDir, prepared.documentPath),
    );
    const before = path.join(
      movedRuntime,
      path.relative(prepared.runtimeDir, prepared.beforePath),
    );
    const result = await execute(
      process.execPath,
      [
        cli,
        "review",
        after,
        "--before",
        before,
        "--server",
        url,
        "--autosave",
        "none",
        "--title",
        "Durable guide",
        "--no-open",
        "--json",
      ],
      { cwd: movedRuntime, env: guardedEnv, maxBuffer: 16 * 1024 * 1024 },
    );
    const opened = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    expect(opened.event).toBe("comparison.opened");
    expect(new URL(opened.url).origin).toBe(new URL(url).origin);
    const read = await execute(
      process.execPath,
      [cli, "comparison", opened.url, "--read", "--json"],
      { cwd: movedRuntime, env: guardedEnv, maxBuffer: 16 * 1024 * 1024 },
    );
    const feedback = JSON.parse(read.stdout.trim().split("\n").at(-1) ?? "");
    expect(JSON.stringify(feedback)).toContain(
      "Real document with **formatting**.",
    );
    expect(JSON.stringify(feedback)).toContain("Before.");
    expect(
      await fs.stat(
        path.join(
          movedRuntime,
          "state/comparisons",
          `${opened.comparisonId}.json`,
        ),
      ),
    ).toBeTruthy();
  }, 30000);

  it("reuses unchanged runtime and leaves existing documents and drafts untouched when source changes", async () => {
    const options = await fixture();
    const first = await preparePreviewRuntime(options);
    await fs.mkdir(path.join(first.runtimeDir, "state/comparisons"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(first.runtimeDir, "state/comparisons/saved.json"),
      '{"draft":"Keep my edits"}',
    );
    const repeat = await preparePreviewRuntime(options);
    expect(repeat.runtimeDir).toBe(first.runtimeDir);
    expect(repeat.buildHash).toBe(first.buildHash);
    expect(repeat.docHash).toBe(first.docHash);
    expect(repeat.reviewKey).toBe(first.reviewKey);
    expect(repeat.buildChanged).toBe(false);
    await fs.writeFile(options.documentPath, "# Changed source\n");
    const changed = await preparePreviewRuntime(options);
    expect(changed.runtimeDir).toBe(first.runtimeDir);
    expect(changed.buildHash).toBe(first.buildHash);
    expect(changed.buildChanged).toBe(false);
    expect(changed.docHash).not.toBe(first.docHash);
    expect(changed.reviewKey).not.toBe(first.reviewKey);
    expect(changed.documentPath).not.toBe(first.documentPath);
    expect(await fs.readFile(first.documentPath, "utf8")).toContain(
      "Real document",
    );
    expect(
      await fs.readFile(
        path.join(first.runtimeDir, "state/comparisons/saved.json"),
        "utf8",
      ),
    ).toContain("Keep my edits");
  }, 30000);

  it("starts and keeps a managed runtime, then reopens the exact saved URL without replacing a draft", async () => {
    const options = await fixture();
    const prepared = await preparePreviewRuntime(options);
    const { url } = await start(prepared.runtimeDir);
    const { bin, callsFile } = await fakeDevservers(options.root, url);
    const config = {
      ...options,
      skipBuild: true,
      noOpen: true,
      devserversCommand: bin,
    };
    const first = await runPreview(config);
    const comparisonFile = path.join(
      prepared.runtimeDir,
      "state/comparisons",
      `${first.comparisonId}.json`,
    );
    const review = JSON.parse(await fs.readFile(comparisonFile, "utf8"));
    review.comment = "Reviewer's existing notes";
    await fs.writeFile(comparisonFile, JSON.stringify(review));
    const repeated = await runPreview(config);
    expect(repeated.url).toBe(first.url);
    expect(repeated.runtimeDir).toBe(prepared.runtimeDir);
    expect(repeated.autosave).toBe("none");
    expect(repeated.reusedReview).toBe(true);
    expect(repeated.restartedServer).toBe(false);
    const saved = JSON.parse(await fs.readFile(comparisonFile, "utf8"));
    expect(saved.comment).toBe("Reviewer's existing notes");
    const calls = (await fs.readFile(callsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls.filter((args) => args[0] === "keep")).toHaveLength(2);
    expect(calls.filter((args) => args[0] === "check")).toHaveLength(2);
    expect(
      calls.some((args) =>
        ["stop", "replace", "update", "restart"].includes(args[0]),
      ),
    ).toBe(false);
    expect(await fs.readFile(options.documentPath, "utf8")).toContain(
      "Real document",
    );
  }, 30000);
  it("retains a partially created review and verifies that same review on retry", async () => {
    const options = await fixture();
    const prepared = await preparePreviewRuntime(options);
    const { url } = await start(prepared.runtimeDir);
    const { bin } = await fakeDevservers(options.root, url);
    const config = {
      ...options,
      skipBuild: true,
      noOpen: true,
      devserversCommand: bin,
    };
    const shellPath = path.join(
      prepared.releaseDir,
      "packages/app/dist/index.html",
    );
    const shell = await fs.readFile(shellPath);
    await fs.writeFile(shellPath, "<html>Temporary broken public route</html>");
    await expect(runPreview(config)).rejects.toThrow(/could not be verified/);
    const reviews = JSON.parse(
      await fs.readFile(
        path.join(prepared.runtimeDir, "state/reviews.json"),
        "utf8",
      ),
    );
    const partial = reviews.entries[prepared.reviewKey];
    expect(partial.created).toBe(true);
    expect(partial.comparisonId).toBeTruthy();
    expect(partial.url).toBeUndefined();
    await fs.writeFile(shellPath, shell);
    const recovered = await runPreview(config);
    expect(recovered.comparisonId).toBe(partial.comparisonId);
    expect(
      (
        await fs.readdir(path.join(prepared.runtimeDir, "state/comparisons"))
      ).filter((file) => file.endsWith(".json")),
    ).toEqual([`${partial.comparisonId}.json`]);
  }, 30000);

  it("preserves the same document's version from an actual git reference", async () => {
    const options = await fixture();
    const documentPath = path.join(repoRoot, "README.md");
    const prepared = await preparePreviewRuntime({
      ...options,
      documentPath,
      beforeRef: "HEAD",
    });
    const expected = await execute("git", ["show", "HEAD:README.md"], {
      cwd: repoRoot,
    });
    expect(await fs.readFile(prepared.beforePath, "utf8")).toBe(
      expected.stdout,
    );
    expect(await fs.readFile(prepared.documentPath, "utf8")).toBe(
      await fs.readFile(documentPath, "utf8"),
    );
  }, 30000);
  it("keeps referenced images and linked Markdown documents after the source folder disappears", async () => {
    const options = await fixture();
    const sources = path.join(options.root, "source");
    await fs.mkdir(path.join(sources, "images"), { recursive: true });
    await fs.mkdir(path.join(sources, "notes"));
    const documentPath = path.join(sources, "guide.md");
    await fs.writeFile(
      documentPath,
      "# Guide\n\n![Map][map]\n\n[Details](notes/details.md)\n\n[map]: images/map.svg\n",
    );
    await fs.writeFile(
      path.join(sources, "images/map.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Preserved map</title></svg>',
    );
    await fs.writeFile(
      path.join(sources, "notes/details.md"),
      "# Linked details\n\n![Detail](detail.svg)\n",
    );
    await fs.writeFile(
      path.join(sources, "notes/detail.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Detail</title></svg>',
    );
    const prepared = await preparePreviewRuntime({ ...options, documentPath });
    await fs.rm(sources, { recursive: true });
    const { url } = await start(prepared.runtimeDir);
    const projectPath = path.dirname(prepared.documentPath);
    const image = await fetch(
      `${url}api/files?${new URLSearchParams({ projectPath, path: "images/map.svg" })}`,
    );
    expect(image.status).toBe(200);
    expect(await image.text()).toContain("Preserved map");
    const linked = await fetch(
      `${url}api/markdown-file?${new URLSearchParams({ projectPath, path: "notes/details.md" })}`,
    );
    expect(linked.status).toBe(200);
    expect(JSON.stringify(await linked.json())).toContain("Linked details");
    const nestedImage = await fetch(
      `${url}api/files?${new URLSearchParams({ projectPath: path.join(projectPath, "notes"), path: "detail.svg" })}`,
    );
    expect(nestedImage.status).toBe(200);
  }, 30000);

  it("rejects a missing local resource before claiming that a review is ready", async () => {
    const options = await fixture();
    await fs.writeFile(
      options.documentPath,
      "# Missing image\n\n![Missing](images/missing.png)\n",
    );
    await expect(preparePreviewRuntime(options)).rejects.toThrow(/missing.png/);
  }, 30000);
  it("keeps identically named documents from different source folders in separate reviews on the shared server", async () => {
    const options = await fixture();
    const harness = await createFakeDevserversHarness(options.root);
    const another = path.join(options.root, "another", "guide.md");
    await fs.mkdir(path.dirname(another));
    await fs.copyFile(options.documentPath, another);
    const first = await preparePreviewRuntime(options);
    const second = await preparePreviewRuntime({
      ...options,
      documentPath: another,
    });
    expect(second.runtimeDir).toBe(first.runtimeDir);
    expect(second.docHash).not.toBe(first.docHash);
    expect(second.reviewKey).not.toBe(first.reviewKey);

    const runA = await runPreview({
      ...options,
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
    });
    const runB = await runPreview({
      ...options,
      documentPath: another,
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
    });
    expect(runB.runtimeDir).toBe(runA.runtimeDir);
    expect(runB.devserverId).toBe(runA.devserverId);
    expect(runB.serverUrl).toBe(runA.serverUrl);
    expect(runB.comparisonId).not.toBe(runA.comparisonId);
    expect(runB.restartedServer).toBe(false);
  }, 30000);

  it("prints a structured error for malformed JSON-mode invocations", async () => {
    let failed: { code?: number; stdout?: string; stderr?: string } | undefined;
    try {
      await execute(
        process.execPath,
        [
          path.join(repoRoot, "scripts/preview.mjs"),
          "--json",
          "--does-not-exist",
        ],
        { cwd: repoRoot },
      );
    } catch (error) {
      failed = error as typeof failed;
    }
    expect(failed?.code).toBe(1);
    expect(failed?.stdout).toBe("");
    expect(JSON.parse(failed?.stderr ?? "")).toMatchObject({
      event: "preview.failed",
      error: expect.stringContaining("--does-not-exist"),
    });
  });
  it("connects the CLI child directly to its selected server while preserving proxy settings and parent environment", async () => {
    const options = await fixture();
    const server = createHttpServer((_request, response) =>
      response.end("selected preview"),
    );
    const proxy = createHttpServer((_request, response) =>
      response.writeHead(502).end(),
    );
    proxy.on("connect", (_request, socket) =>
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"),
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const serverUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
      const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
      const original = {
        ...process.env,
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: "existing.example",
        no_proxy: "lower.example",
      };
      const beforeOriginal = { ...original };
      const beforeProcess = {
        NO_PROXY: process.env.NO_PROXY,
        no_proxy: process.env.no_proxy,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
      };
      const probe = `const response = await fetch(${JSON.stringify(serverUrl)}, {signal: AbortSignal.timeout(2000)}); if(response.status !== 200) throw new Error('Proxy intercepted selected preview: '+response.status); console.log(JSON.stringify({ text: await response.text(), NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy, HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY }));`;
      await expect(
        execute(process.execPath, ["--input-type=module", "-e", probe], {
          env: original,
        }),
      ).rejects.toThrow();
      const childEnv = cliEnvironment(original, options.root, serverUrl);
      const result = await execute(
        process.execPath,
        ["--input-type=module", "-e", probe],
        { env: childEnv },
      );
      expect(JSON.parse(result.stdout)).toEqual({
        text: "selected preview",
        NO_PROXY: "existing.example,127.0.0.1",
        no_proxy: "lower.example,127.0.0.1",
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
      });
      expect(original).toEqual(beforeOriginal);
      expect({
        NO_PROXY: process.env.NO_PROXY,
        no_proxy: process.env.no_proxy,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
      }).toEqual(beforeProcess);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => proxy.close(() => resolve())),
      ]);
    }
  }, 10000);
  it("reads preview feedback with its emitted durable command under the original proxy environment", async () => {
    const options = await fixture();
    const prepared = await preparePreviewRuntime(options);
    const { url } = await start(prepared.runtimeDir);
    const { bin } = await fakeDevservers(options.root, url);
    const proxy = createHttpServer((_request, response) =>
      response.writeHead(502).end(),
    );
    proxy.on("connect", (_request, socket) =>
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"),
    );
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
      const original = {
        ...process.env,
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: "existing.example",
        no_proxy: "lower.example",
      };
      const before = { ...original };
      const ready = await runPreview({
        ...options,
        skipBuild: true,
        noOpen: true,
        devserversCommand: bin,
        env: original,
      });
      const cli = path.join(ready.runtimeDir, "bin/roughdraft.mjs");
      const read = await execute(
        process.execPath,
        [cli, "comparison", ready.url, "--read", "--json"],
        { cwd: options.root, env: original },
      );
      expect(JSON.parse(read.stdout).comparison.id).toBe(ready.comparisonId);
      const emitted = await execute(
        ready.readCommand[0],
        ready.readCommand.slice(1),
        { cwd: options.root, env: original },
      );
      expect(JSON.parse(emitted.stdout).comparison.id).toBe(ready.comparisonId);
      expect(
        Object.keys(original).filter((key) => original[key] !== before[key]),
      ).toEqual([]);
      expect(original.NO_PROXY).toBe("existing.example");
      expect(original.no_proxy).toBe("lower.example");
      expect(original.HTTPS_PROXY).toBe(proxyUrl);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 15000);

  it("serves multiple documents on one shared preview server without starting a second server or restarting", async () => {
    const options = await fixture();
    const harness = await createFakeDevserversHarness(options.root);
    const docsDirA = path.join(options.root, "docs/a");
    const docsDirB = path.join(options.root, "docs/b");
    await fs.mkdir(path.join(docsDirA, "images"), { recursive: true });
    await fs.mkdir(path.join(docsDirB, "images"), { recursive: true });
    const docA = path.join(docsDirA, "guide.md");
    const docB = path.join(docsDirB, "notes.md");
    await fs.writeFile(
      docA,
      "# Document Alpha\n\n![Alpha][a]\n\n[a]: images/img-a.svg\n",
    );
    await fs.writeFile(
      path.join(docsDirA, "images/img-a.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Alpha asset</title></svg>',
    );
    await fs.writeFile(docB, "# Document Beta\n\n![Beta](images/img-b.svg)\n");
    await fs.writeFile(
      path.join(docsDirB, "images/img-b.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Beta asset</title></svg>',
    );

    const first = await runPreview({
      ...options,
      documentPath: docA,
      title: "Doc A",
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
    });
    const compFileA = path.join(
      first.runtimeDir,
      "state/comparisons",
      `${first.comparisonId}.json`,
    );
    const reviewA = JSON.parse(await fs.readFile(compFileA, "utf8"));
    reviewA.comment = "Alpha reviewer note";
    await fs.writeFile(compFileA, JSON.stringify(reviewA));

    const second = await runPreview({
      ...options,
      documentPath: docB,
      title: "Doc B",
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
    });

    expect(second.runtimeDir).toBe(first.runtimeDir);
    expect(second.devserverId).toBe(first.devserverId);
    expect(second.serverUrl).toBe(first.serverUrl);
    expect(second.reusedServer).toBe(true);
    expect(second.restartedServer).toBe(false);
    expect(second.comparisonId).not.toBe(first.comparisonId);

    const calls = await harness.calls();
    expect(
      calls.some((args) =>
        ["restart", "replace", "stop", "update"].includes(args[0]),
      ),
    ).toBe(false);
    expect(new Set(await harness.pids()).size).toBe(1);

    const readA = await execute(
      first.readCommand[0],
      first.readCommand.slice(1),
      {
        cwd: options.root,
      },
    );
    const readB = await execute(
      second.readCommand[0],
      second.readCommand.slice(1),
      { cwd: options.root },
    );
    expect(JSON.parse(readA.stdout).comparison).toMatchObject({
      id: first.comparisonId,
      comment: "Alpha reviewer note",
    });
    expect(JSON.parse(readB.stdout).comparison.id).toBe(second.comparisonId);

    const imageA = await fetch(
      `${first.serverUrl}api/files?${new URLSearchParams({
        projectPath: path.dirname(first.documentPath),
        path: "images/img-a.svg",
      })}`,
    );
    expect(imageA.status).toBe(200);
    expect(await imageA.text()).toContain("Alpha asset");

    const imageB = await fetch(
      `${second.serverUrl}api/files?${new URLSearchParams({
        projectPath: path.dirname(second.documentPath),
        path: "images/img-b.svg",
      })}`,
    );
    expect(imageB.status).toBe(200);
    expect(await imageB.text()).toContain("Beta asset");
  }, 30000);

  it("updates the shared preview server in place on a new build while preserving existing reviews and pruning old releases", async () => {
    const options = await fixture();
    const harness = await createFakeDevserversHarness(options.root);
    const docsDirA = path.join(options.root, "docs/a");
    const docsDirB = path.join(options.root, "docs/b");
    await fs.mkdir(docsDirA, { recursive: true });
    await fs.mkdir(docsDirB, { recursive: true });
    const docA = path.join(docsDirA, "doc-a.md");
    const docB = path.join(docsDirB, "doc-b.md");
    await fs.writeFile(docA, "# Doc A\n\n![A](img-a.svg)\n");
    await fs.writeFile(
      path.join(docsDirA, "img-a.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Doc A image</title></svg>',
    );
    await fs.writeFile(docB, "# Doc B\n\nSecond document.\n");

    const setFrontendVersion = (version: string) =>
      fs.writeFile(
        path.join(options.frontendDir, "index.html"),
        `<!doctype html><html><head><title>Roughdraft</title></head><body><div id="root">${version}</div><script type="module" src="/app.js"></script></body></html>`,
      );

    await setFrontendVersion("build-v1");
    const v1 = await runPreview({
      ...options,
      documentPath: docA,
      title: "Review Doc A",
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
      maxRetainedReleases: 2,
    });
    expect(await (await fetch(v1.serverUrl)).text()).toContain("build-v1");

    const compFileA = path.join(
      v1.runtimeDir,
      "state/comparisons",
      `${v1.comparisonId}.json`,
    );
    const savedA = JSON.parse(await fs.readFile(compFileA, "utf8"));
    savedA.comment = "Preserved across v1->v4 upgrades";
    await fs.writeFile(compFileA, JSON.stringify(savedA));

    await setFrontendVersion("build-v2");
    const v2 = await runPreview({
      ...options,
      documentPath: docB,
      title: "Review Doc B",
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
      maxRetainedReleases: 2,
    });
    expect(v2.devserverId).toBe(v1.devserverId);
    expect(v2.serverUrl).toBe(v1.serverUrl);
    expect(v2.reusedServer).toBe(true);
    expect(v2.restartedServer).toBe(true);
    expect(v2.buildHash).not.toBe(v1.buildHash);
    expect(await (await fetch(v2.serverUrl)).text()).toContain("build-v2");

    const callsAfterV2 = await harness.calls();
    expect(callsAfterV2.filter((args) => args[0] === "restart")).toHaveLength(
      1,
    );

    const readAAfterUpgrade = await execute(
      v1.readCommand[0],
      v1.readCommand.slice(1),
      { cwd: options.root },
    );
    expect(JSON.parse(readAAfterUpgrade.stdout).comparison).toMatchObject({
      id: v1.comparisonId,
      comment: "Preserved across v1->v4 upgrades",
    });

    const imageAAfterUpgrade = await fetch(
      `${v2.serverUrl}api/files?${new URLSearchParams({
        projectPath: path.dirname(v1.documentPath),
        path: "img-a.svg",
      })}`,
    );
    expect(imageAAfterUpgrade.status).toBe(200);
    expect(await imageAAfterUpgrade.text()).toContain("Doc A image");

    // Seed an unreferenced orphan doc directory to verify orphan cleanup too.
    const orphanDocDir = path.join(v1.runtimeDir, "documents/0000000000000000");
    await fs.mkdir(orphanDocDir, { recursive: true });
    await fs.writeFile(path.join(orphanDocDir, "orphan.md"), "# Orphan\n");

    await setFrontendVersion("build-v3");
    await runPreview({
      ...options,
      documentPath: docB,
      title: "Review Doc B",
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
      maxRetainedReleases: 2,
    });

    await setFrontendVersion("build-v4");
    const v4 = await runPreview({
      ...options,
      documentPath: docB,
      title: "Review Doc B",
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
      maxRetainedReleases: 2,
    });
    expect(await (await fetch(v4.serverUrl)).text()).toContain("build-v4");

    const releases = await fs.readdir(path.join(v4.runtimeDir, "releases"));
    expect(releases).toHaveLength(2);
    expect(releases).toContain(v4.buildHash);

    const docs = await fs.readdir(path.join(v4.runtimeDir, "documents"));
    expect(docs).toContain(v1.docHash);
    expect(docs).toContain(v2.docHash);
    expect(docs).not.toContain("0000000000000000");
  }, 45000);

  it("supports --slot for isolated parallel servers and --fresh for a new review record on the same document", async () => {
    const options = await fixture();
    const harness = await createFakeDevserversHarness(options.root);
    const defaultRun = await runPreview({
      ...options,
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
    });
    const slotRun = await runPreview({
      ...options,
      slot: "auth-rework",
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
    });
    expect(slotRun.runtimeDir).toBe(
      path.join(options.runtimeBaseDir, "roughdraft-preview-auth-rework"),
    );
    expect(slotRun.runtimeDir).not.toBe(defaultRun.runtimeDir);
    expect(slotRun.devserverId).not.toBe(defaultRun.devserverId);
    expect(slotRun.serverUrl).not.toBe(defaultRun.serverUrl);

    const freshRun = await runPreview({
      ...options,
      fresh: true,
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
    });
    expect(freshRun.runtimeDir).toBe(defaultRun.runtimeDir);
    expect(freshRun.devserverId).toBe(defaultRun.devserverId);
    expect(freshRun.comparisonId).not.toBe(defaultRun.comparisonId);
    expect(freshRun.reusedReview).toBe(false);

    const readOriginal = await execute(
      defaultRun.readCommand[0],
      defaultRun.readCommand.slice(1),
      { cwd: options.root },
    );
    const readFresh = await execute(
      freshRun.readCommand[0],
      freshRun.readCommand.slice(1),
      { cwd: options.root },
    );
    expect(JSON.parse(readOriginal.stdout).comparison.id).toBe(
      defaultRun.comparisonId,
    );
    expect(JSON.parse(readFresh.stdout).comparison.id).toBe(
      freshRun.comparisonId,
    );
  }, 30000);

  it("extracts a single-line default title after stripping YAML frontmatter", async () => {
    const options = await fixture();
    const docWithYaml = path.join(options.root, "yaml-doc.md");
    await fs.writeFile(
      docWithYaml,
      "---\ntitle: Roughdraft editing and comment review\nstatus: ready for review\nowner: Product team\n---\n\n# Real   Heading\n",
    );
    const preparedHeading = await preparePreviewRuntime({
      ...options,
      title: undefined,
      documentPath: docWithYaml,
    });
    expect(preparedHeading.title).toBe("Review Real Heading");
    expect(preparedHeading.title).not.toContain("\n");

    const docYamlOnlyNoHeading = path.join(options.root, "yaml-no-heading.md");
    await fs.writeFile(
      docYamlOnlyNoHeading,
      "---\ntitle: Internal frontmatter\nstatus: draft\n---\n\nJust body prose.\n",
    );
    const preparedFallback = await preparePreviewRuntime({
      ...options,
      title: undefined,
      documentPath: docYamlOnlyNoHeading,
    });
    expect(preparedFallback.title).toBe("Review yaml-no-heading.md");
    expect(preparedFallback.title).not.toContain("Internal frontmatter");
  }, 30000);

  it("recovers from a devservers recipe conflict via devservers update", async () => {
    const options = await fixture();
    const harness = await createFakeDevserversHarness(options.root);
    const prepared = await preparePreviewRuntime(options);
    const seededId = await harness.seedConflictingRecipe(
      prepared.runtimeDir,
      "review",
    );

    const result = await runPreview({
      ...options,
      skipBuild: true,
      noOpen: true,
      devserversCommand: harness.bin,
    });

    expect(result.devserverId).toBe(seededId);
    expect(result.restartedServer).toBe(true);
    const calls = await harness.calls();
    expect(
      calls.some((args) => args[0] === "update" && args[1] === seededId),
    ).toBe(true);
    const read = await execute(
      result.readCommand[0],
      result.readCommand.slice(1),
      { cwd: options.root },
    );
    expect(JSON.parse(read.stdout).comparison.id).toBe(result.comparisonId);
  }, 30000);
});
