#!/usr/bin/env node

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { marked } from "marked";

const execute = promisify(execFile);
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const runtimeVersion = 2;
const DEFAULT_SLOT = "default";
const DEFAULT_MAX_RETAINED_RELEASES = 3;
const STAGING_STALE_MS = 5 * 60 * 1000;
const LOCK_TIMEOUT_MS = 120 * 1000;
const LOCK_POLL_MS = 60;
const STALE_CORRUPT_LOCK_MS = 2000;

function logEvent(event, data, env = process.env, severity = "info") {
  if (!env.THOUGHTFUL_SLOG_FILE) return Promise.resolve();
  return fs
    .appendFile(
      env.THOUGHTFUL_SLOG_FILE,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        runId: env.THOUGHTFUL_SLOG_RUN_ID ?? "manual",
        source: "preview",
        severity,
        event,
        data,
      })}\n`,
    )
    .catch(() => {});
}

/** Validate and normalize a preview server slot name. */
export function sanitizeSlot(value) {
  if (typeof value !== "string") {
    throw new Error("Preview --slot must be a nonempty string.");
  }
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(normalized)) {
    throw new Error(
      `Invalid preview --slot "${value}": use 1-40 lowercase letters, digits, or interior hyphens.`,
    );
  }
  return normalized;
}

/** Resolve the runtime directory for a shared preview slot. */
export function resolveRuntimeDir(runtimeBaseDir, slot = DEFAULT_SLOT) {
  const normalized = sanitizeSlot(slot);
  return path.join(
    runtimeBaseDir,
    normalized === DEFAULT_SLOT
      ? "roughdraft-preview"
      : `roughdraft-preview-${normalized}`,
  );
}

/**
 * Strip leading YAML frontmatter before finding the first Markdown heading so
 * frontmatter metadata is never mistaken for a Setext heading title.
 */
export function extractDefaultTitle(
  documentPath,
  markdown,
  repoRoot = projectRoot,
) {
  if (path.resolve(documentPath) === path.join(repoRoot, "README.md")) {
    return "Review the Roughdraft Markdown editor";
  }
  const body = markdown.replace(
    /^\uFEFF?---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/,
    "",
  );
  const heading = marked.lexer(body).find((token) => token.type === "heading");
  const normalizedHeading = heading?.text
    ? heading.text.replace(/\s+/g, " ").trim()
    : "";
  return `Review ${normalizedHeading || path.basename(documentPath)}`;
}

/** Parse CLI flags for the shared preview command. */
export function parsePreviewArgs(argv, cwd = process.cwd()) {
  const options = {
    repoRoot: projectRoot,
    documentPath: path.join(projectRoot, "README.md"),
    autosave: "none",
    slot: DEFAULT_SLOT,
    fresh: false,
    json: false,
    noOpen: false,
  };
  const values = new Map([
    ["--document", "documentPath"],
    ["--before", "beforePath"],
    ["--before-ref", "beforeRef"],
    ["--title", "title"],
    ["--autosave", "autosave"],
    ["--slot", "slot"],
  ]);
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--json") options.json = true;
    else if (argument === "--no-open") options.noOpen = true;
    else if (argument === "--fresh") options.fresh = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else {
      const key = values.get(argument);
      if (!key) throw new Error(`Unknown preview option: ${argument}`);
      const value = argv[++index];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${argument}`);
      }
      options[key] = value;
    }
  }
  if (options.beforePath && options.beforeRef) {
    throw new Error("Use either --before FILE or --before-ref REF.");
  }
  options.slot = sanitizeSlot(options.slot);
  options.documentPath = path.resolve(cwd, options.documentPath);
  if (options.beforePath) {
    options.beforePath = path.resolve(cwd, options.beforePath);
  }
  if (options.autosave !== "none") {
    options.autosave = path.resolve(cwd, options.autosave);
  }
  return options;
}

async function command(program, args, options = {}) {
  try {
    return await execute(program, args, {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10 * 60 * 1000,
      ...options,
    });
  } catch (error) {
    const detail = [error.stderr?.trim(), error.stdout?.trim()]
      .filter(Boolean)
      .join("\n");
    throw new Error(
      `${program} ${args[0] ?? ""} failed${detail ? `:\n${detail}` : `: ${error.message}`}`,
      { cause: error },
    );
  }
}

async function jsonCommand(program, args, options) {
  const result = await command(program, args, options);
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    throw new Error(
      `${program} did not return valid JSON: ${result.stdout.trim()}`,
    );
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeFileAtomic(file, content, options = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, content, { ...options, flag: "wx" });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeFileIfChanged(file, content, options = {}) {
  try {
    const existing = await fs.readFile(file, "utf8");
    if (existing === content) {
      if (options.mode !== undefined) {
        await fs.chmod(file, options.mode);
      }
      return false;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await writeFileAtomic(file, content, options);
  return true;
}

async function writeJson(file, data) {
  await writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Serialize concurrent `runPreview` / runtime mutations on the same slot. */
async function withPreviewLock(runtimeDir, fn) {
  const stateDir = path.join(runtimeDir, "state");
  await fs.mkdir(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, ".preview.lock");
  const token = crypto.randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    acquiredAt: new Date().toISOString(),
  });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (true) {
    try {
      await fs.writeFile(lockPath, payload, { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const raw = await fs.readFile(lockPath, "utf8");
        const parsed = JSON.parse(raw);
        if (!isPidAlive(parsed?.pid)) {
          stale = true;
        }
      } catch (readError) {
        if (readError.code === "ENOENT") {
          continue;
        }
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > STALE_CORRUPT_LOCK_MS) {
            stale = true;
          }
        } catch {}
      }
      if (stale) {
        await fs.rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for shared preview lock at ${lockPath}.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = JSON.parse(await fs.readFile(lockPath, "utf8"));
      if (current?.token === token) {
        await fs.rm(lockPath, { force: true });
      }
    } catch {}
  }
}

async function treeFiles(directory, relative = "") {
  const entries = await fs.readdir(path.join(directory, relative), {
    withFileTypes: true,
  });
  const files = [];
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await treeFiles(directory, name)));
    } else {
      files.push({
        path: name,
        contents: await fs.readFile(path.join(directory, name)),
      });
    }
  }
  return files;
}

function inside(base, file) {
  const relative = path.relative(base, file);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function documentGraph(sourceDocument, load) {
  const files = new Map();
  async function visit(file) {
    if (files.has(file)) return;
    let contents;
    try {
      contents = await load(file);
    } catch (error) {
      throw new Error(
        `Cannot preserve local review resource ${file}: ${error.message}`,
        { cause: error },
      );
    }
    files.set(file, contents);
    if (path.extname(file).toLowerCase() !== ".md") return;
    const destinations = [];
    marked.walkTokens(marked.lexer(contents.toString("utf8")), (token) => {
      if (token.type === "link" || token.type === "image") {
        destinations.push(token.href);
      }
      if (token.type === "html") {
        for (const match of token.raw.matchAll(
          /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi,
        )) {
          destinations.push(match[1]);
        }
      }
    });
    for (const href of destinations) {
      if (!href || href.startsWith("#") || href.startsWith("//")) continue;
      if (/^file:/i.test(href) || path.isAbsolute(href)) {
        throw new Error(
          `Cannot preserve absolute local link ${href} in ${file}; use a relative file link for preview.`,
        );
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
      let relative;
      try {
        relative = decodeURIComponent(href.split(/[?#]/, 1)[0]);
      } catch {
        throw new Error(
          `Cannot decode local review resource ${href} in ${file}.`,
        );
      }
      if (!relative) continue;
      const target = path.resolve(path.dirname(file), relative);
      if (
        path.extname(target).toLowerCase() !== ".md" &&
        !inside(path.dirname(file), target)
      ) {
        throw new Error(
          `Cannot preview local asset ${href} in ${file}: Roughdraft serves assets beneath each document's folder. Place the asset inside that folder.`,
        );
      }
      await visit(target);
    }
  }
  await visit(sourceDocument);
  let root = path.dirname(sourceDocument);
  for (const file of files.keys()) {
    while (!inside(root, file)) root = path.dirname(root);
  }
  return {
    document: path.relative(root, sourceDocument),
    files: [...files]
      .map(([file, contents]) => ({
        path: path.relative(root, file),
        contents,
      }))
      .sort((left, right) => left.path.localeCompare(right.path)),
  };
}

async function reviewDocuments(options) {
  const current = await documentGraph(options.documentPath, (file) =>
    fs.readFile(file),
  );
  let before = null;
  if (options.beforePath) {
    before = await documentGraph(options.beforePath, (file) =>
      fs.readFile(file),
    );
  } else if (options.beforeRef) {
    before = await documentGraph(options.documentPath, async (file) => {
      if (!inside(options.repoRoot, file)) {
        throw new Error(
          "--before-ref requires all referenced files inside this repository; use --before FILE for other documents.",
        );
      }
      const relative = path
        .relative(options.repoRoot, file)
        .split(path.sep)
        .join("/");
      return (
        await command("git", ["show", `${options.beforeRef}:${relative}`], {
          cwd: options.repoRoot,
          encoding: "buffer",
        })
      ).stdout;
    });
  }
  return { current, before };
}

async function updateCurrentSymlink(runtimeDir, buildHash) {
  const target = path.join("releases", buildHash);
  const linkPath = path.join(runtimeDir, "current");
  try {
    const existing = await fs.readlink(linkPath);
    if (existing === target) return false;
  } catch {}
  const tempLink = path.join(runtimeDir, `.current-${crypto.randomUUID()}.tmp`);
  try {
    await fs.symlink(target, tempLink, "dir");
    await fs.rename(tempLink, linkPath);
  } catch (error) {
    await fs.rm(tempLink, { force: true }).catch(() => {});
    throw error;
  }
  return true;
}

async function ensureEntrypoints(runtimeDir) {
  const launchScript = `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const releaseDir = fs.realpathSync(path.join(root, "current"));
const buildHash = path.basename(releaseDir);
const stateDir = path.join(root, "state");
fs.mkdirSync(stateDir, { recursive: true });
const runningFile = path.join(stateDir, "running-release.json");
const temporary = \`\${runningFile}.\${crypto.randomUUID()}.tmp\`;
try {
  fs.writeFileSync(
    temporary,
    \`\${JSON.stringify({ buildHash, pid: process.pid, startedAt: new Date().toISOString() }, null, 2)}\\n\`,
    { flag: "wx" },
  );
  fs.renameSync(temporary, runningFile);
} catch (error) {
  try { fs.rmSync(temporary, { force: true }); } catch {}
  throw error;
}
process.env.ROUGHDRAFT_BIND_HOST = "127.0.0.1";
process.env.ROUGHDRAFT_COMPARISONS_DIR = path.join(stateDir, "comparisons");
process.env.ROUGHDRAFT_STATE_DIR = stateDir;
process.env.THOUGHTFUL_SLOG_FILE = path.join(stateDir, "runtime.jsonl");
process.env.THOUGHTFUL_SLOG_RUN_ID = \`preview-\${buildHash}\`;
const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Managed preview requires PORT.");
}
const serverEntry = path.join(releaseDir, "packages/server/dist/server.js");
const { createServer } = await import(pathToFileURL(serverEntry).href);
await createServer(port);
`;

  const cliScript = `import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

${withManagedHostBypass.toString()}

const binDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(binDir);
let saved;
try {
  saved = JSON.parse(fs.readFileSync(path.join(root, "state/server.json"), "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") {
    throw new Error("Cannot read this preview's saved connection: " + error.message);
  }
}
if (saved?.serverUrl !== undefined) {
  Object.assign(process.env, withManagedHostBypass(process.env, saved.serverUrl));
}
const releaseDir = fs.realpathSync(path.join(root, "current"));
const cliEntry = path.join(releaseDir, "packages/server/dist/cli.js");
const { runCli } = await import(pathToFileURL(cliEntry).href);
process.exitCode = await runCli(process.argv.slice(2));
`;

  await writeFileIfChanged(path.join(runtimeDir, "launch.mjs"), launchScript);
  await writeFileIfChanged(
    path.join(runtimeDir, "bin/roughdraft.mjs"),
    cliScript,
    {
      mode: 0o755,
    },
  );
}

async function stageRelease(runtimeDir, options) {
  const {
    buildHash,
    buildFingerprint,
    bundle,
    frontend,
    packageText,
    repoRoot,
  } = options;
  const releasesDir = path.join(runtimeDir, "releases");
  const releaseDir = path.join(releasesDir, buildHash);
  const existing = await readJson(path.join(releaseDir, "manifest.json"));
  if (existing) {
    if (existing.buildFingerprint !== buildFingerprint) {
      throw new Error(`Preview release identity conflict: ${releaseDir}`);
    }
    return { releaseDir, reused: true };
  }
  await fs.mkdir(releasesDir, { recursive: true });
  const staging = await fs.mkdtemp(path.join(releasesDir, ".preparing-"));
  try {
    await fs.mkdir(path.join(staging, "packages/server/dist"), {
      recursive: true,
    });
    await fs.mkdir(path.join(staging, "packages/app/dist"), {
      recursive: true,
    });
    await fs.writeFile(path.join(staging, "package.json"), packageText);
    await fs.writeFile(
      path.join(staging, "packages/server/package.json"),
      '{"type":"module","private":true}\n',
    );
    for (const file of bundle.outputFiles) {
      await fs.writeFile(
        path.join(staging, "packages/server/dist", path.basename(file.path)),
        file.contents,
      );
    }
    for (const file of frontend) {
      const destination = path.join(staging, "packages/app/dist", file.path);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, file.contents);
    }
    await fs.writeFile(
      path.join(staging, "manifest.json"),
      `${JSON.stringify(
        {
          runtimeVersion,
          buildHash,
          buildFingerprint,
          source: repoRoot,
          preparedAt: new Date().toISOString(),
          dependencyHandling:
            "Bundled server and CLI dependencies; copied frontend; no source-worktree runtime dependencies",
        },
        null,
        2,
      )}\n`,
    );
    try {
      await fs.rename(staging, releaseDir);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
      const concurrent = await readJson(path.join(releaseDir, "manifest.json"));
      if (concurrent?.buildFingerprint !== buildFingerprint) throw error;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
  return { releaseDir, reused: false };
}

async function stageDocumentSnapshot(runtimeDir, options) {
  const {
    docHash,
    docFingerprint,
    sourceDocument,
    beforeSource,
    current,
    before,
    fresh,
  } = options;
  const documentsDir = path.join(runtimeDir, "documents");
  const snapshotDir = path.join(documentsDir, docHash);
  const existing = await readJson(path.join(snapshotDir, "manifest.json"));
  if (existing && existing.docFingerprint !== docFingerprint) {
    throw new Error(`Preview document identity conflict: ${snapshotDir}`);
  }

  const writeGraphs = async (targetDir) => {
    for (const [namespace, graph] of [
      ["current", current],
      ["before", before],
    ]) {
      if (!graph) continue;
      for (const file of graph.files) {
        const destination = path.join(targetDir, namespace, file.path);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, file.contents);
      }
    }
  };

  let reused = Boolean(existing);
  if (!existing) {
    await fs.mkdir(documentsDir, { recursive: true });
    const staging = await fs.mkdtemp(path.join(documentsDir, ".preparing-"));
    try {
      await writeGraphs(staging);
      await fs.writeFile(
        path.join(staging, "manifest.json"),
        `${JSON.stringify(
          {
            runtimeVersion,
            docHash,
            docFingerprint,
            sourceDocument,
            beforeSource,
            document: current.document,
            before: before !== null,
            preparedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
      );
      try {
        await fs.rename(staging, snapshotDir);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
        const concurrent = await readJson(
          path.join(snapshotDir, "manifest.json"),
        );
        if (concurrent?.docFingerprint !== docFingerprint) throw error;
        reused = true;
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }

  if (!fresh) {
    return { snapshotDir, documentRoot: snapshotDir, reused };
  }

  // Stage an isolated copy inside the content-addressed snapshot dir when --fresh
  // is requested so single-document edits open a distinct server comparison record.
  const freshRoot = path.join(
    snapshotDir,
    `fresh-${crypto.randomUUID().slice(0, 8)}`,
  );
  await writeGraphs(freshRoot);
  return { snapshotDir, documentRoot: freshRoot, reused: false };
}

async function preparePreviewRuntimeUnlocked(options) {
  const repoRoot = options.repoRoot ?? projectRoot;
  const documentPath = options.documentPath ?? path.join(repoRoot, "README.md");
  const autosave = options.autosave ?? "none";
  const slot = sanitizeSlot(options.slot ?? DEFAULT_SLOT);
  if (path.extname(documentPath).toLowerCase() !== ".md") {
    throw new Error("Preview documents must have a .md extension.");
  }
  if (
    autosave !== "none" &&
    (!path.isAbsolute(autosave) ||
      path.extname(autosave).toLowerCase() !== ".md")
  ) {
    throw new Error(
      "Autosave must be none or an absolute Markdown destination.",
    );
  }
  const frontendDir =
    options.frontendDir ?? path.join(repoRoot, "packages/app/dist");
  const runtimeBaseDir =
    options.runtimeBaseDir ??
    path.join(os.homedir(), ".local/share/devservers/review-runtimes");
  const runtimeDir = resolveRuntimeDir(runtimeBaseDir, slot);

  const packageText = await fs.readFile(
    path.join(repoRoot, "package.json"),
    "utf8",
  );
  const { current, before } = await reviewDocuments({
    ...options,
    repoRoot,
    documentPath,
  });
  const mainDocument = current.files.find(
    (file) => file.path === current.document,
  );
  const title =
    options.title ??
    extractDefaultTitle(
      documentPath,
      mainDocument.contents.toString("utf8"),
      repoRoot,
    );
  const frontend = await treeFiles(frontendDir);
  if (!frontend.some((file) => file.path === "index.html")) {
    throw new Error("The built app is missing index.html; run pnpm build.");
  }
  const bundle = await build({
    absWorkingDir: repoRoot,
    entryPoints: {
      cli: "packages/server/src/cli.ts",
      child: "packages/server/src/child.ts",
      server: "packages/server/src/index.ts",
    },
    outdir: "preview-bundle",
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    write: false,
    logLevel: "silent",
    banner: {
      js: 'import { createRequire as __previewCreateRequire } from "node:module"; const require = __previewCreateRequire(import.meta.url);',
    },
  });

  const buildDigest = crypto
    .createHash("sha256")
    .update(JSON.stringify({ runtimeVersion }))
    .update(packageText)
    .update(await fs.readFile(fileURLToPath(import.meta.url)));
  for (const file of [...bundle.outputFiles, ...frontend]) {
    buildDigest.update(file.path).update(file.contents);
  }
  const buildFingerprint = buildDigest.digest("hex");
  const buildHash = buildFingerprint.slice(0, 16);

  const beforeSource = options.beforePath
    ? path.resolve(options.beforePath)
    : (options.beforeRef ?? null);
  const resolvedSourceDocument = path.resolve(documentPath);
  const docDigest = crypto.createHash("sha256").update(
    JSON.stringify({
      runtimeVersion,
      sourceDocument: resolvedSourceDocument,
      beforeSource,
      document: current.document,
      beforeDocument: before?.document ?? null,
    }),
  );
  for (const file of [...current.files, ...(before?.files ?? [])]) {
    docDigest.update(file.path).update(file.contents);
  }
  const docFingerprint = docDigest.digest("hex");
  const docHash = docFingerprint.slice(0, 16);

  const reviewKey = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        sourceDocument: resolvedSourceDocument,
        beforeSource,
        autosave,
        title,
        docHash,
      }),
    )
    .digest("hex")
    .slice(0, 24);

  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify({ buildFingerprint, docFingerprint, reviewKey }))
    .digest("hex");

  await fs.mkdir(path.join(runtimeDir, "state/comparisons"), {
    recursive: true,
  });
  let previousBuildHash = null;
  try {
    const existingTarget = await fs.readlink(path.join(runtimeDir, "current"));
    previousBuildHash = path.basename(existingTarget);
  } catch {}

  const releaseResult = await stageRelease(runtimeDir, {
    buildHash,
    buildFingerprint,
    bundle,
    frontend,
    packageText,
    repoRoot,
  });
  const docResult = await stageDocumentSnapshot(runtimeDir, {
    docHash,
    docFingerprint,
    sourceDocument: resolvedSourceDocument,
    beforeSource,
    current,
    before,
    fresh: Boolean(options.fresh),
  });
  await ensureEntrypoints(runtimeDir);
  await updateCurrentSymlink(runtimeDir, buildHash);

  const result = {
    runtimeDir,
    slot,
    releaseDir: releaseResult.releaseDir,
    cliPath: path.join(runtimeDir, "bin/roughdraft.mjs"),
    documentPath: path.join(
      docResult.documentRoot,
      "current",
      current.document,
    ),
    beforePath:
      before === null
        ? null
        : path.join(docResult.documentRoot, "before", before.document),
    title,
    autosave,
    buildHash,
    buildFingerprint,
    previousBuildHash,
    buildChanged: previousBuildHash !== null && previousBuildHash !== buildHash,
    docHash,
    docFingerprint,
    reviewKey,
    fingerprint,
  };

  await logEvent(
    releaseResult.reused && docResult.reused
      ? "runtime.reused"
      : "runtime.prepared",
    {
      runtimeDir,
      slot,
      buildHash,
      docHash,
      reviewKey,
      reusedRelease: releaseResult.reused,
      reusedDocument: docResult.reused,
    },
    options.env,
  );
  return result;
}

/**
 * Stage or reuse the shared preview runtime, release bundle, and immutable
 * document snapshot for the given options.
 */
export async function preparePreviewRuntime(options) {
  return preparePreviewRuntimeUnlocked(options);
}

async function removeStaleStagingDirs(parentDir, nowMs = Date.now()) {
  let entries;
  try {
    entries = await fs.readdir(parentDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const removed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(".preparing-")) {
      continue;
    }
    const target = path.join(parentDir, entry.name);
    try {
      const stat = await fs.stat(target);
      if (nowMs - stat.mtimeMs >= STAGING_STALE_MS) {
        await fs.rm(target, { recursive: true, force: true });
        removed.push(entry.name);
      }
    } catch {}
  }
  return removed;
}

/**
 * Remove older unused release bundles beyond `maxRetainedReleases` while
 * always preserving the active target build and currently running build.
 */
export async function pruneUnusedReleases(runtimeDir, options = {}) {
  const releasesDir = path.join(runtimeDir, "releases");
  const maxRetained = Math.max(
    1,
    Number(options.maxRetainedReleases ?? DEFAULT_MAX_RETAINED_RELEASES),
  );
  const removedStaging = await removeStaleStagingDirs(releasesDir);

  let entries;
  try {
    entries = await fs.readdir(releasesDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return { prunedReleases: [], removedStaging };
    throw error;
  }

  const protectedHashes = new Set(
    [options.activeBuildHash, options.runningBuildHash].filter(Boolean),
  );
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{16}$/.test(entry.name)) {
      continue;
    }
    const dir = path.join(releasesDir, entry.name);
    const manifest = await readJson(path.join(dir, "manifest.json")).catch(
      () => null,
    );
    const parsedTime = manifest?.preparedAt
      ? Date.parse(manifest.preparedAt)
      : NaN;
    const stat = await fs.stat(dir);
    candidates.push({
      hash: entry.name,
      dir,
      protected: protectedHashes.has(entry.name),
      sortTime: Number.isFinite(parsedTime) ? parsedTime : stat.mtimeMs,
    });
  }

  candidates.sort((left, right) => {
    if (left.protected !== right.protected) return left.protected ? -1 : 1;
    return right.sortTime - left.sortTime;
  });

  const keepCount = Math.max(
    maxRetained,
    candidates.filter((candidate) => candidate.protected).length,
  );
  const prunedReleases = [];
  for (const candidate of candidates.slice(keepCount)) {
    if (candidate.protected) continue;
    await fs.rm(candidate.dir, { recursive: true, force: true });
    prunedReleases.push(candidate.hash);
  }

  if (prunedReleases.length > 0 || removedStaging.length > 0) {
    await logEvent(
      "runtime.pruned",
      { runtimeDir, kind: "releases", prunedReleases, removedStaging },
      options.env,
    );
  }
  return { prunedReleases, removedStaging };
}

function collectDocHashesFromValue(value, targetSet) {
  if (typeof value === "string") {
    for (const match of value.matchAll(
      /documents[\\/]([a-f0-9]{16})(?:[\\/]|$)/g,
    )) {
      targetSet.add(match[1]);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Array.isArray(value) ? value : Object.values(value)) {
      collectDocHashesFromValue(item, targetSet);
    }
  }
}

/**
 * Prune unreferenced document snapshot directories only if every comparison and
 * review index file parses cleanly. Aborts cleanly on any unreadable/corrupt file.
 */
export async function pruneOrphanedDocuments(runtimeDir, options = {}) {
  const documentsDir = path.join(runtimeDir, "documents");
  const removedStaging = await removeStaleStagingDirs(documentsDir);

  let docEntries;
  try {
    docEntries = await fs.readdir(documentsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return { prunedDocuments: [], removedStaging };
    throw error;
  }

  const referenced = new Set();
  if (options.activeDocHash) referenced.add(options.activeDocHash);

  try {
    const reviewsState =
      options.reviewsState ??
      (await readJson(path.join(runtimeDir, "state/reviews.json")));
    for (const entry of Object.values(reviewsState?.entries ?? {})) {
      if (entry?.docHash) referenced.add(entry.docHash);
    }

    const comparisonsDir = path.join(runtimeDir, "state/comparisons");
    let comparisonEntries = [];
    try {
      comparisonEntries = await fs.readdir(comparisonsDir, {
        withFileTypes: true,
      });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    for (const entry of comparisonEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const raw = await fs.readFile(
        path.join(comparisonsDir, entry.name),
        "utf8",
      );
      const parsed = JSON.parse(raw);
      collectDocHashesFromValue(
        [
          parsed?.beforePath,
          parsed?.afterPath,
          parsed?.targetPath,
          parsed?.autosavePath,
          parsed?.baseOptions,
        ],
        referenced,
      );
    }
  } catch (error) {
    await logEvent(
      "runtime.prune_skipped",
      {
        runtimeDir,
        kind: "documents",
        reason: error.message,
      },
      options.env,
      "warn",
    );
    return { prunedDocuments: [], removedStaging, skipped: true };
  }

  const prunedDocuments = [];
  for (const entry of docEntries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{16}$/.test(entry.name)) {
      continue;
    }
    if (referenced.has(entry.name)) continue;
    await fs.rm(path.join(documentsDir, entry.name), {
      recursive: true,
      force: true,
    });
    prunedDocuments.push(entry.name);
  }

  if (prunedDocuments.length > 0 || removedStaging.length > 0) {
    await logEvent(
      "runtime.pruned",
      { runtimeDir, kind: "documents", prunedDocuments, removedStaging },
      options.env,
    );
  }
  return { prunedDocuments, removedStaging };
}

function withManagedHostBypass(env, serverUrl) {
  let selected;
  try {
    selected = new URL(serverUrl);
  } catch {
    throw new Error("The saved managed preview server URL is invalid.");
  }
  if (!["http:", "https:"].includes(selected.protocol)) {
    throw new Error(
      "The saved managed preview server URL must use HTTP or HTTPS.",
    );
  }
  // Scope the bypass to this managed hostname, preserving the process's
  // outbound proxy and its existing exclusions in either environment spelling.
  const hostname = selected.hostname;
  const upperBypass = env.NO_PROXY ?? env.no_proxy ?? "";
  const lowerBypass = env.no_proxy ?? env.NO_PROXY ?? "";
  const appendHostname = (existing) =>
    existing.split(",").some((entry) => entry.trim() === hostname)
      ? existing
      : [existing, hostname].filter(Boolean).join(",");
  return {
    ...env,
    NO_PROXY: appendHostname(upperBypass),
    no_proxy: appendHostname(lowerBypass),
  };
}

/** Build the child CLI environment bypassing proxy only for the selected preview host. */
export function cliEnvironment(env, runtimeDir, serverUrl) {
  const result = { ...env };
  for (const key of Object.keys(result)) {
    if (key.startsWith("ROUGHDRAFT_") || key === "DEVSERVERS_PUBLIC_URL") {
      delete result[key];
    }
  }
  return {
    ...withManagedHostBypass(result, serverUrl),
    ROUGHDRAFT_STATE_DIR: path.join(runtimeDir, "state"),
    ROUGHDRAFT_COMPARISONS_DIR: path.join(runtimeDir, "state/comparisons"),
    ROUGHDRAFT_PUBLIC_URL: serverUrl,
  };
}

function cliEvent(stdout) {
  const events = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const event = events.findLast((item) => item.event === "comparison.opened");
  if (!event?.url || !event.comparisonId) {
    throw new Error("Roughdraft did not return a verified review URL.");
  }
  return event;
}

function parseVerificationFailure(error) {
  return error.cause?.stdout
    ?.trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .findLast((event) => event?.event === "comparison.verification_failed");
}

function normalizeReviewsState(raw) {
  if (
    raw &&
    typeof raw === "object" &&
    raw.entries &&
    typeof raw.entries === "object"
  ) {
    return { version: 2, entries: { ...raw.entries } };
  }
  return { version: 2, entries: {} };
}

/**
 * Build, stage, start/reuse/upgrade the shared preview server for a slot,
 * open or reuse the document review, verify reachability, and prune stale state.
 */
export async function runPreview(options) {
  const repoRoot = options.repoRoot ?? projectRoot;
  const env = options.env ?? process.env;
  const slot = sanitizeSlot(options.slot ?? DEFAULT_SLOT);
  const runtimeBaseDir =
    options.runtimeBaseDir ??
    path.join(os.homedir(), ".local/share/devservers/review-runtimes");
  const runtimeDir = resolveRuntimeDir(runtimeBaseDir, slot);

  if (!options.skipBuild) {
    await logEvent("build.started", { repoRoot, slot }, env);
    await command("pnpm", ["build"], { cwd: repoRoot, env });
    await logEvent("build.completed", { repoRoot, slot }, env);
  }

  return withPreviewLock(runtimeDir, async () => {
    const runtime = await preparePreviewRuntimeUnlocked({
      ...options,
      slot,
      repoRoot,
      runtimeBaseDir,
      env,
    });
    const stateDir = path.join(runtime.runtimeDir, "state");
    const serverFile = path.join(stateDir, "server.json");
    const runningReleaseFile = path.join(stateDir, "running-release.json");
    const reviewsFile = path.join(stateDir, "reviews.json");

    const savedServer = await readJson(serverFile);
    const reviewsState = normalizeReviewsState(await readJson(reviewsFile));
    const devservers = options.devserversCommand ?? "devservers";
    const slotSuffix =
      runtime.slot === DEFAULT_SLOT ? "" : ` (slot: ${runtime.slot})`;
    const purpose = `Shared Roughdraft preview server${slotSuffix}`;
    const neededFor =
      "Persistent Roughdraft review and live document editing server";
    const reason = `Dan reviews documents on the shared Roughdraft preview server${slotSuffix}; preserve the runtime, documents, and saved reviews until accepted.`;

    const launchCommand = [
      process.execPath,
      path.join(runtime.runtimeDir, "launch.mjs"),
    ];
    let managed;
    let restartedServer = false;

    try {
      managed = await jsonCommand(
        devservers,
        [
          "start",
          "--cwd",
          runtime.runtimeDir,
          "--name",
          "review",
          "--no-repo",
          "--purpose",
          purpose,
          "--needed-for",
          neededFor,
          "--owner",
          "Dan / Roughdraft",
          "--review",
          "--reason",
          reason,
          "--health-url",
          "/api/status",
          "--json",
          "--",
          ...launchCommand,
        ],
        { cwd: repoRoot, env },
      );
    } catch (error) {
      const conflictMatch = error.message.match(
        /Conflicting recipe for ([^\s;]+)/,
      );
      const conflictId = conflictMatch?.[1] ?? savedServer?.devserverId;
      if (!conflictMatch || !conflictId) throw error;
      managed = await jsonCommand(
        devservers,
        ["update", conflictId, "--json", "--", ...launchCommand],
        { cwd: repoRoot, env },
      );
      restartedServer = true;
    }

    if (!managed?.id || !managed?.url || managed.state !== "active") {
      throw new Error(
        "devservers did not return an active managed preview and canonical URL.",
      );
    }
    const serverUrl = new URL(managed.url);
    if (!["http:", "https:"].includes(serverUrl.protocol)) {
      throw new Error("Managed preview URL must use HTTP or HTTPS.");
    }

    if (!restartedServer) {
      const runningRelease = await readJson(runningReleaseFile);
      const runningBuildMatches = runningRelease?.buildHash
        ? runningRelease.buildHash === runtime.buildHash
        : !savedServer?.activeBuildHash ||
          savedServer.activeBuildHash === runtime.buildHash;
      if (!runningBuildMatches) {
        const previousBuildHash =
          runningRelease?.buildHash ?? savedServer?.activeBuildHash ?? null;
        managed = await jsonCommand(
          devservers,
          ["restart", managed.id, "--json"],
          { cwd: repoRoot, env },
        );
        if (!managed?.id || !managed?.url || managed.state !== "active") {
          throw new Error(
            `devservers restart did not leave ${managed?.id ?? "preview"} active.`,
          );
        }
        restartedServer = true;
        await logEvent(
          "preview.server_restarted",
          {
            devserverId: managed.id,
            previousBuildHash,
            buildHash: runtime.buildHash,
          },
          env,
        );
      }
    }

    const reusedServer =
      savedServer?.devserverId === managed.id ||
      Boolean(
        managed.first_started_at &&
          managed.started_at &&
          managed.first_started_at !== managed.started_at,
      );

    await writeJson(serverFile, {
      devserverId: managed.id,
      serverUrl: managed.url,
      slot: runtime.slot,
      activeBuildHash: runtime.buildHash,
      updatedAt: new Date().toISOString(),
    });

    const kept = await jsonCommand(
      devservers,
      ["keep", managed.id, "--reason", reason, "--json"],
      { cwd: repoRoot, env },
    );
    if (kept.review_hold !== true || kept.expires_at !== null) {
      throw new Error(
        `devservers did not retain review ${managed.id}; inspect devservers status ${managed.id} --json.`,
      );
    }

    const checked = await jsonCommand(
      devservers,
      ["check", managed.id, "--json"],
      { cwd: repoRoot, env },
    );
    if (checked.access?.state !== "ready") {
      throw new Error(
        `Managed preview public access failed: ${checked.access?.error ?? checked.access?.state ?? "not verified"}. Inspect devservers status ${managed.id} --json and devservers logs ${managed.id}.`,
      );
    }

    const existingEntry = options.fresh
      ? null
      : (reviewsState.entries[runtime.reviewKey] ?? null);
    const existingTarget = existingEntry
      ? existingEntry.url && existingEntry.serverUrl === managed.url
        ? existingEntry.url
        : existingEntry.comparisonId
      : null;

    const args = existingTarget
      ? ["comparison", existingTarget]
      : runtime.beforePath
        ? ["review", runtime.documentPath, "--before", runtime.beforePath]
        : ["edit", runtime.documentPath];
    args.push("--server", managed.url, "--no-open", "--json");
    if (!existingTarget) {
      args.push("--title", runtime.title, "--autosave", runtime.autosave);
    }

    let opened;
    try {
      opened = await command(process.execPath, [runtime.cliPath, ...args], {
        cwd: runtime.runtimeDir,
        env: cliEnvironment(env, runtime.runtimeDir, managed.url),
      });
    } catch (error) {
      const partial = parseVerificationFailure(error);
      if (partial?.comparisonId) {
        const recovery = {
          comparisonId: partial.comparisonId,
          created: partial.created,
          serverUrl: managed.url,
          docHash: runtime.docHash,
          title: runtime.title,
          autosave: runtime.autosave,
          updatedAt: new Date().toISOString(),
        };
        reviewsState.entries[runtime.reviewKey] = recovery;
        await writeJson(reviewsFile, reviewsState);
        error.recovery = {
          ...recovery,
          devserverId: managed.id,
          runtimeDir: runtime.runtimeDir,
        };
        await logEvent(
          "preview.verification-failed",
          error.recovery,
          env,
          "error",
        );
      }
      throw error;
    }

    const review = cliEvent(opened.stdout);
    const updatedAt = new Date().toISOString();
    reviewsState.entries[runtime.reviewKey] = {
      comparisonId: review.comparisonId,
      url: review.url,
      serverUrl: managed.url,
      docHash: runtime.docHash,
      title: runtime.title,
      autosave: runtime.autosave,
      updatedAt,
    };
    await writeJson(reviewsFile, reviewsState);

    const latestRunning = await readJson(runningReleaseFile);
    await pruneUnusedReleases(runtime.runtimeDir, {
      activeBuildHash: runtime.buildHash,
      runningBuildHash: latestRunning?.buildHash ?? null,
      maxRetainedReleases: options.maxRetainedReleases,
      env,
    });
    await pruneOrphanedDocuments(runtime.runtimeDir, {
      activeDocHash: runtime.docHash,
      reviewsState,
      env,
    });

    const result = {
      event: "preview.ready",
      url: review.url,
      comparisonId: review.comparisonId,
      serverUrl: managed.url,
      devserverId: managed.id,
      slot: runtime.slot,
      runtimeDir: runtime.runtimeDir,
      releaseDir: runtime.releaseDir,
      buildHash: runtime.buildHash,
      docHash: runtime.docHash,
      reviewKey: runtime.reviewKey,
      documentPath: runtime.documentPath,
      title: runtime.title,
      autosave: runtime.autosave,
      reusedServer,
      restartedServer,
      reusedReview: Boolean(existingTarget),
      kept: true,
      readCommand: [
        process.execPath,
        runtime.cliPath,
        "comparison",
        review.url,
        "--read",
        "--json",
      ],
    };

    await logEvent(
      "preview.verified",
      {
        runtimeDir: runtime.runtimeDir,
        slot: runtime.slot,
        devserverId: managed.id,
        comparisonId: review.comparisonId,
        buildHash: runtime.buildHash,
        docHash: runtime.docHash,
        reusedServer,
        restartedServer,
        reusedReview: Boolean(existingTarget),
      },
      env,
    );

    if (!options.noOpen && !env.ROUGHDRAFT_NO_OPEN) {
      await command(
        process.execPath,
        [
          runtime.cliPath,
          "comparison",
          result.url,
          "--server",
          managed.url,
          "--json",
        ],
        {
          cwd: runtime.runtimeDir,
          env: cliEnvironment(env, runtime.runtimeDir, managed.url),
        },
      );
    }

    return result;
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  let options;
  try {
    options = parsePreviewArgs(process.argv.slice(2));
    if (options.help) {
      console.log(
        [
          "pnpm preview [--document FILE.md] [--before FILE.md | --before-ref REF] [--title TITLE] [--autosave FILE.md|none] [--slot NAME] [--fresh] [--json] [--no-open]",
          "Build and reuse one shared durable preview server per slot (default: 'default'); print a verified unified review URL.",
          "Additional documents reuse the running server without restarting; changed builds upgrade the slot in place while preserving saved reviews.",
          "The default document is README.md and autosave is none. --before-ref reads the same document at REF. --fresh starts a new comparison record.",
        ].join("\n"),
      );
    } else {
      const result = await runPreview(options);
      console.log(options.json ? JSON.stringify(result) : result.url);
    }
  } catch (error) {
    await logEvent(
      "preview.failed",
      { error: error.message },
      process.env,
      "error",
    );
    if (options?.json || process.argv.slice(2).includes("--json")) {
      console.error(
        JSON.stringify({
          event: "preview.failed",
          error: error.message,
          ...error.recovery,
        }),
      );
    } else {
      console.error(error.message);
    }
    process.exitCode = 1;
  }
}
