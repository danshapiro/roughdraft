import crypto from "node:crypto";
import fs from "node:fs";
import { createServer as createHttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractRoughdraftReviewIndex } from "@roughdraft/rfm";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { jsonCompression } from "./json-compression.js";
import { atomicWrite, FileChangedError } from "./atomic-write.js";
import { comparisonRouter } from "./comparisons.js";
import { logServerEvent } from "./diagnostics.js";
import {
  DocumentWatcherRegistry,
  type WatchedDocumentSnapshot,
} from "./document-watchers.js";
import {
  hasNonLoopbackHost,
  ROUGHDRAFT_DEFAULT_PORT,
  ROUGHDRAFT_PUBLIC_HOST,
  resolveBindHosts,
} from "./network.js";
import { resolveUpdateStatus } from "./update-status.js";
import { staticAssets } from "./static-assets.js";
import { SiteAssetResolver } from "./site-assets.js";
import {
  RoutedFileAccess,
  type RoutedSourceConnection,
  validateSourceConnections,
} from "./file-access.js";
import { SourceFileRequestError } from "./source-file-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.resolve(__dirname, "../../app/dist");
const defaultServerRoot = path.resolve(__dirname, "../../..");

interface AssetPayload {
  filename?: string;
  mimeType?: string;
  dataBase64?: string;
}

interface DirectoryEntry {
  name: string;
  path: string;
}

interface DirectoryListing {
  path: string;
  parentPath: string | null;
  directories: DirectoryEntry[];
}

interface FileSystemEntry {
  name: string;
  path: string;
  kind: "directory" | "file";
}

interface FileSystemListing {
  path: string;
  displayPath: string;
  parentPath: string | null;
  directories: FileSystemEntry[];
  files: FileSystemEntry[];
}

interface ProjectTreeListing {
  paths: string[];
}

interface CreateAppOptions {
  port?: number;
  projectDir?: string;
  assetRoot?: string;
  browserBasePath?: string | ((request: Request) => string);
  allowFileBindMountWrites?: boolean;
  serverRoot?: string;
  homeDir?: string;
  staticDirPath?: string;
  packageJsonPath?: string;
  fetchImpl?: typeof fetch;
  packageName?: string;
  remoteDocumentToken?: string;
  allowLocalFiles?: boolean;
  comparisonsDir?: string;
  publicUrl?: string | null;
  processStateDir?: string;
  displayName?: string;
  watchers?: DocumentWatcherRegistry;
  fileAccess?: RoutedFileAccess;
  sourceFiles?: RoutedSourceConnection[];
}

interface CreateAppResult {
  app: Express;
  port: number;
  /** Release app-owned watchers/timers when an in-process host shuts down. */
  dispose(): void;
}

function listMdFiles(projectDir: string): string[] {
  try {
    return fs
      .readdirSync(projectDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""));
  } catch {
    return [];
  }
}

function titleFromContent(content: string, fallback: string): string {
  const firstLine = content.split("\n")[0] || "";
  return firstLine.replace(/^#*\s*/, "").trim() || fallback;
}

function fileVersionFromContent(
  stats: fs.Stats,
  content: string | Buffer,
): string {
  const contentHash = crypto.createHash("sha256").update(content).digest("hex");
  return `${stats.mtimeMs}:${stats.size}:${contentHash}`;
}

function fileVersionFromFile(filePath: string): string {
  const content = fs.readFileSync(filePath);
  const stats = fs.statSync(filePath);
  return fileVersionFromContent(stats, content);
}

function markdownPageFromFile(
  relativePath: string,
  absolutePath: string,
): {
  id: string;
  title: string;
  content: string;
  version: string;
} {
  const content = fs.readFileSync(absolutePath, "utf-8");
  const stats = fs.statSync(absolutePath);
  const fallbackTitle = path.basename(relativePath, ".md");

  return {
    id: pageIdFromRelativePath(relativePath),
    title: titleFromContent(content, fallbackTitle),
    content,
    version: fileVersionFromContent(stats, content),
  };
}

function pageIdFromRelativePath(relativePath: string): string {
  return relativePath.replace(/\.md$/i, "").split(path.sep).join("/");
}

function nextUntitledId(projectDir: string): string {
  const existing = listMdFiles(projectDir);
  let i = 1;
  while (existing.includes(`untitled-${i}`)) i++;
  return `untitled-${i}`;
}

function sanitizeFilename(filename: string): string {
  const trimmed = filename.trim() || "attachment";
  return trimmed.replace(/[^a-zA-Z0-9._-]/g, "-");
}

function ensureProjectPath(
  projectDir: string,
  relativePath: string,
): string | null {
  const normalized = relativePath.replace(/^\.?\//, "");
  const absolute = path.resolve(projectDir, normalized);
  const relative = path.relative(projectDir, absolute);

  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }

  return absolute;
}

function assetPathWithinRoot(
  projectDir: string,
  relativePath: string,
  assetRoot?: string,
): string | null {
  if (!assetRoot) return ensureProjectPath(projectDir, relativePath);

  const root = path.resolve(assetRoot);
  const absolute = path.resolve(projectDir, relativePath.replace(/^\.?\//, ""));
  const contains = (base: string, target: string) => {
    const relative = path.relative(base, target);
    return (
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  if (!contains(root, absolute)) return null;

  try {
    const realRoot = fs.realpathSync(root);
    const realAsset = fs.realpathSync(absolute);
    if (!contains(realRoot, realAsset) || !fs.statSync(realAsset).isFile()) {
      return null;
    }
    return realAsset;
  } catch {
    return null;
  }
}

function pageFilePathFromId(projectDir: string, id: string): string | null {
  return ensureProjectPath(projectDir, `${id}.md`);
}

function nextAssetPath(projectDir: string, filename: string): string {
  const assetsDir = path.join(projectDir, ".roughdraft-assets");
  fs.mkdirSync(assetsDir, { recursive: true });

  const safeName = sanitizeFilename(filename);
  const extensionIndex = safeName.lastIndexOf(".");
  const basename =
    extensionIndex > 0 ? safeName.slice(0, extensionIndex) : safeName;
  const extension = extensionIndex > 0 ? safeName.slice(extensionIndex) : "";

  let counter = 0;
  while (true) {
    const suffix = counter === 0 ? "" : `-${counter}`;
    const relativePath = `.roughdraft-assets/${basename}${suffix}${extension}`;
    const absolutePath = path.join(projectDir, relativePath);
    if (!fs.existsSync(absolutePath)) {
      return relativePath;
    }
    counter += 1;
  }
}

function ensureDirectoryExists(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function isExistingDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function listDirectories(dir: string): DirectoryListing {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      path: path.join(dir, entry.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const parentPath = path.dirname(dir);

  return {
    path: dir,
    parentPath: parentPath === dir ? null : parentPath,
    directories: entries,
  };
}

function formatDisplayPath(targetPath: string, homeDir: string): string {
  const normalizedHome = path.resolve(homeDir);
  const normalizedTarget = path.resolve(targetPath);

  if (normalizedTarget === normalizedHome) {
    return "~";
  }

  const relativeToHome = path.relative(normalizedHome, normalizedTarget);
  if (!relativeToHome.startsWith("..") && !path.isAbsolute(relativeToHome)) {
    return `~/${relativeToHome.split(path.sep).join("/")}`;
  }

  return normalizedTarget;
}

function listFileSystem(dir: string, homeDir: string): FileSystemListing {
  const normalizedDir = path.resolve(dir);
  const normalizedHome = path.resolve(homeDir);

  let rawEntries: fs.Dirent[];
  try {
    rawEntries = fs.readdirSync(normalizedDir, { withFileTypes: true });
  } catch (error) {
    const errorCode = (error as NodeJS.ErrnoException).code;
    if (errorCode === "EACCES" || errorCode === "EPERM") {
      throw new Error("Directory is not readable.");
    }
    throw error;
  }

  const directories = rawEntries
    .filter((entry) => entry.isDirectory())
    .map<FileSystemEntry>((entry) => ({
      name: entry.name,
      path: path.join(normalizedDir, entry.name),
      kind: "directory",
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const files = rawEntries
    .filter(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"),
    )
    .map<FileSystemEntry>((entry) => ({
      name: entry.name,
      path: path.join(normalizedDir, entry.name),
      kind: "file",
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  return {
    path: normalizedDir,
    displayPath: formatDisplayPath(normalizedDir, normalizedHome),
    parentPath:
      normalizedDir === normalizedHome ? null : path.dirname(normalizedDir),
    directories,
    files,
  };
}

function toCanonicalRelativePath(
  projectDir: string,
  absolutePath: string,
  isDirectory: boolean,
): string {
  const relativePath = path.relative(projectDir, absolutePath);
  const canonicalPath = relativePath.split(path.sep).join("/");
  return isDirectory ? `${canonicalPath}/` : canonicalPath;
}

function listProjectTree(projectDir: string): ProjectTreeListing {
  const paths: string[] = [];

  const visitDirectory = (dir: string) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .slice()
      .sort((left, right) => {
        if (left.isDirectory() !== right.isDirectory()) {
          return left.isDirectory() ? -1 : 1;
        }
        return left.name.localeCompare(right.name, undefined, {
          numeric: true,
        });
      });

    for (const entry of entries) {
      const absolutePath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        paths.push(toCanonicalRelativePath(projectDir, absolutePath, true));
        visitDirectory(absolutePath);
        continue;
      }

      if (entry.isFile()) {
        paths.push(toCanonicalRelativePath(projectDir, absolutePath, false));
      }
    }
  };

  visitDirectory(projectDir);

  return { paths };
}

function configuredPublicUrl(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("Invalid public address");
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url.toString();
  } catch {
    throw new Error(
      "The public URL must be an absolute HTTP(S) address without credentials, query parameters, or a fragment.",
    );
  }
}

export function createApp(options: CreateAppOptions = {}): CreateAppResult {
  const port = options.port ?? ROUGHDRAFT_DEFAULT_PORT;
  const homeDir = options.homeDir ?? os.homedir();
  const serverRoot = path.resolve(options.serverRoot ?? defaultServerRoot);
  const staticDirPath = options.staticDirPath ?? staticDir;
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowLocalFiles = options.allowLocalFiles !== false;
  const fileAccess =
    options.fileAccess ??
    (options.sourceFiles !== undefined
      ? new RoutedFileAccess(options.sourceFiles)
      : undefined);
  const watchers =
    options.watchers ?? new DocumentWatcherRegistry({ fileAccess });
  const observableFileWrite = (filename: string, res: Response): boolean => {
    const snapshot = watchers.get(filename);
    if (snapshot.availability !== "unobservable") return true;
    logServerEvent(
      "server",
      "file-write-paused",
      { path: filename, reason: "unobservable" },
      "warn",
    );
    res
      .status(409)
      .json({ error: snapshot.error, observation: "unobservable" });
    return false;
  };
  const instanceId = crypto.randomUUID();
  const publicUrl = configuredPublicUrl(
    options.publicUrl !== undefined
      ? options.publicUrl
      : process.env.ROUGHDRAFT_PUBLIC_URL?.trim() ||
          process.env.DEVSERVERS_PUBLIC_URL,
  );
  logServerEvent("server", "instance.ready", {
    instanceId,
    serverRoot,
    publicUrl,
    fileComparisons: allowLocalFiles,
  });
  const remoteDocumentToken =
    typeof options.remoteDocumentToken === "string" &&
    options.remoteDocumentToken.length > 0
      ? options.remoteDocumentToken
      : null;
  const app = express();
  app.use("/api", jsonCompression());

  function isAuthorizedRemoteDocumentRequest(req: Request): boolean {
    if (!remoteDocumentToken) return true;

    const header =
      typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : "";
    if (header.startsWith("Bearer ")) {
      const supplied = header.slice("Bearer ".length).trim();
      if (supplied === remoteDocumentToken) return true;
    }

    const acceptsQueryToken =
      req.method === "GET" &&
      req.path.startsWith("/api/remote-document/") &&
      req.path.endsWith("/events");
    const queryToken =
      acceptsQueryToken && typeof req.query.token === "string"
        ? req.query.token
        : "";
    return queryToken === remoteDocumentToken;
  }

  function rejectUnauthorizedRemoteDocumentRequest(res: Response): void {
    res.status(401).json({
      error:
        "Legacy remote document requests still require a valid token. The inline review workflow has been removed; use roughdraft edit and roughdraft comparison --read for saved editor reviews.",
    });
  }

  const retiredInlineWorkflow = (req: Request, res: Response) => {
    logServerEvent("server", "inline-workflow.retired", {
      method: req.method,
      path: req.path,
    });
    res.status(410).json({
      error:
        'The inline review workflow has been removed. Use `roughdraft edit FILE --autosave FILE` to edit a file, or `--autosave none` to keep a saved review without writing its source. Read saved feedback with `roughdraft comparison "FULL_REVIEW_URL" --read --json`. Existing files and saved editor reviews remain available.',
    });
  };
  // Retired routes finish before any file access, queue registration, or body
  // handling. Keep their remote token boundary while preserving local API guards.
  app.all(/^\/api\/remote-document(?:\/|$)/, (req, res) => {
    if (!isAuthorizedRemoteDocumentRequest(req)) {
      rejectUnauthorizedRemoteDocumentRequest(res);
      return;
    }
    retiredInlineWorkflow(req, res);
  });
  app.all(
    /^\/api\/(?:review-events|open-requests?)(?:\/|$)/,
    retiredInlineWorkflow,
  );

  app.use("/api", (req, res, next) => {
    if (
      allowLocalFiles ||
      req.path === "/status" ||
      req.path === "/update-status"
    ) {
      next();
      return;
    }

    logServerEvent(
      "server",
      "local-api.denied",
      { method: req.method, path: req.path },
      "warn",
    );
    res.status(403).json({
      error:
        "Local file APIs are disabled on network-bound servers. Use a loopback-only server with access to the source files.",
    });
  });

  app.use(express.json({ limit: "50mb" }));
  app.use(
    "/api/comparisons",
    comparisonRouter(
      options.comparisonsDir ??
        process.env.ROUGHDRAFT_COMPARISONS_DIR ??
        path.join(homeDir, ".roughdraft", "comparisons"),
      {
        allowFileBindMountWrites: options.allowFileBindMountWrites,
        documentRoot: options.assetRoot,
        homeDir,
        projectDir: options.projectDir ?? process.cwd(),
        processStateDir:
          options.processStateDir ??
          (options.homeDir !== undefined
            ? path.join(homeDir, ".roughdraft")
            : (process.env.ROUGHDRAFT_STATE_DIR ??
              (process.env.ROUGHDRAFT_STATE_FILE
                ? path.dirname(process.env.ROUGHDRAFT_STATE_FILE)
                : path.join(homeDir, ".roughdraft")))),
        displayName:
          options.displayName ??
          (publicUrl ? new URL(publicUrl).hostname : undefined),
        browserBasePath: options.browserBasePath,
        watchers,
        fileAccess,
      },
    ),
  );

  app.get("/api/source-files/inspect", async (req, res) => {
    const filename = typeof req.query.path === "string" ? req.query.path : "";
    if (!filename || !path.isAbsolute(filename)) {
      res.status(400).json({ error: "An absolute file path is required" });
      return;
    }
    if (!fileAccess?.manages(filename)) {
      res.json({ managed: false });
      return;
    }
    await fileAccess.refresh([filename]);
    res.json({
      managed: true,
      source: fileAccess.sourceFor(filename),
      snapshot: fileAccess.inspect(filename),
    });
  });
  app.use("/api", (req, res, next) => {
    if (
      !fileAccess ||
      !/^\/(?:pages(?:\/|$)|markdown-file(?:\/|$)|review-index$|directories$|fs\/list$|file-tree$|project\/(?:open|create)$|files$|assets$)/.test(
        req.path,
      )
    ) {
      next();
      return;
    }
    const fields = [req.query, req.body ?? {}];
    for (const fieldsFrom of fields)
      for (const key of ["path", "absolutePath", "projectPath"])
        if (
          fieldsFrom[key] !== undefined &&
          typeof fieldsFrom[key] !== "string"
        ) {
          res.status(400).json({ error: `${key} must be a string` });
          return;
        }
    const values = (key: string) =>
      fields
        .map((fieldsFrom) => fieldsFrom[key] as string | undefined)
        .filter(
          (value): value is string =>
            typeof value === "string" && value.length > 0,
        );
    const projects = values("projectPath").map((value) =>
      path.resolve(value.trim()),
    );
    const requestedPaths = values("path");
    const absolutePaths = values("absolutePath").map((value) =>
      path.resolve(value),
    );
    const project = projects[0] ?? "";
    const requested = requestedPaths[0] ?? "";
    const candidate =
      requested && fileAccess.manages(requested)
        ? path.resolve(requested)
        : project
          ? ensureProjectPath(project, requested)
          : null;
    const containsPath = (directory: string, filename: string) => {
      const relative = path.relative(directory, filename);
      return (
        relative === "" ||
        (relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative))
      );
    };
    // Native enumeration or site-asset lookup must not walk through a routed
    // descendant and silently use its obsolete mounted representation.
    const mappings = fileAccess
      .connections()
      .flatMap((connection) => connection.mappings);
    const intersectsMapping = (filename: string, descendants: boolean) =>
      fileAccess.manages(filename) ||
      (descendants &&
        mappings.some((mapping) => containsPath(filename, mapping.localPath)));
    const intersectsSource = (filename: string, descendants: boolean) => {
      if (intersectsMapping(filename, descendants)) return true;
      // A native alias may lead back into a routed mount. Resolve the nearest
      // existing ancestor too, so creation through an alias cannot bypass routing.
      const missing: string[] = [];
      let current = filename;
      while (true) {
        try {
          return intersectsMapping(
            path.resolve(fs.realpathSync(current), ...missing),
            descendants,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
          const parent = path.dirname(current);
          if (parent === current) return false;
          missing.unshift(path.basename(current));
          current = parent;
        }
      }
    };
    const targets = [...projects, ...absolutePaths];
    const directoryRoots = [
      "/pages",
      "/file-tree",
      "/directories",
      "/fs/list",
      "/project/open",
      "/project/create",
    ].includes(req.path)
      ? [...projects]
      : [];
    const standaloneDirectory = [
      "/directories",
      "/fs/list",
      "/project/open",
      "/project/create",
    ].includes(req.path);
    for (const filename of requestedPaths) {
      if (standaloneDirectory) {
        const resolved = path.resolve(
          req.path.startsWith("/project/") ? filename.trim() : filename,
        );
        directoryRoots.push(resolved);
      } else if (path.isAbsolute(filename))
        targets.push(path.resolve(filename));
      for (const base of projects) {
        const relative = ensureProjectPath(base, filename);
        if (relative) targets.push(relative);
      }
    }
    if (/^\/pages\//.test(req.path)) {
      let id: string;
      try {
        id = decodeURIComponent(req.path.slice("/pages/".length));
      } catch {
        res.status(400).json({ error: "Invalid page ID" });
        return;
      }
      for (const base of projects) {
        const target = pageFilePathFromId(base, id);
        if (target) targets.push(target);
      }
    }
    if (req.path === "/assets")
      for (const base of projects)
        directoryRoots.push(path.join(base, ".roughdraft-assets"));
    if (
      ["/directories", "/fs/list"].includes(req.path) &&
      !requestedPaths.length
    )
      directoryRoots.push(homeDir);
    if (
      !targets.some((filename) => intersectsSource(filename, false)) &&
      !directoryRoots.some((filename) => intersectsSource(filename, true))
    ) {
      next();
      return;
    }
    const refuse = () => {
      logServerEvent(
        "server/file-access",
        "native-operation-refused",
        {
          method: req.method,
          route: req.path,
        },
        "warn",
      );
      res.status(409).json({
        error:
          "This file-source operation is unavailable here. Use the unified document editor; no mounted copy was read or changed.",
      });
    };
    const unambiguous =
      new Set(projects).size <= 1 &&
      new Set(requestedPaths).size <= 1 &&
      absolutePaths.every((filename) => filename === candidate);
    if (
      (req.path === "/markdown-file" || req.path === "/files") &&
      req.method === "GET" &&
      candidate &&
      fileAccess.manages(candidate) &&
      unambiguous
    ) {
      void (async () => {
        if (req.path === "/files") {
          const value = await fileAccess.readBytes(candidate);
          res.type(path.extname(candidate)).send(value.content);
          return;
        }
        if (!candidate.toLowerCase().endsWith(".md")) {
          res.status(404).json({ error: "Markdown file not found" });
          return;
        }
        await fileAccess.refresh([candidate]);
        const snapshot = fileAccess.inspect(candidate);
        if (
          !snapshot.exists ||
          snapshot.text === null ||
          snapshot.availability !== "available"
        ) {
          res.status(snapshot.availability === "missing" ? 404 : 503).json({
            error: snapshot.error ?? "The original file is unavailable.",
          });
          return;
        }
        res.json({
          id: requested,
          path: requested,
          title: titleFromContent(snapshot.text, path.basename(candidate)),
          content: snapshot.text,
          version: snapshot.version,
        });
      })().catch((error) =>
        res
          .status(error instanceof SourceFileRequestError ? error.status : 503)
          .json({
            error:
              error instanceof Error
                ? error.message
                : "The original file source is unavailable.",
          }),
      );
      return;
    }
    refuse();
  });

  function requestedProjectPath(req: Request): string | null {
    const queryPath =
      typeof req.query.projectPath === "string"
        ? req.query.projectPath.trim()
        : "";
    const bodyPath =
      typeof req.body?.projectPath === "string"
        ? req.body.projectPath.trim()
        : "";
    const nextPath = queryPath || bodyPath;
    return nextPath.length > 0 ? nextPath : null;
  }

  function projectDirFromRequest(
    req: Request,
    res: Response,
    options?: { mustExist?: boolean },
  ): string | null {
    const nextProjectPath = requestedProjectPath(req);
    if (!nextProjectPath) {
      res.status(400).json({ error: "projectPath is required" });
      return null;
    }

    const resolvedProjectDir = path.resolve(nextProjectPath);
    const mustExist = options?.mustExist ?? true;

    if (mustExist && !isExistingDirectory(resolvedProjectDir)) {
      res.status(404).json({ error: "Project directory not found" });
      return null;
    }

    return resolvedProjectDir;
  }

  function markdownPathFromRequest(
    req: Request,
    res: Response,
  ): { relativePath: string; absolutePath: string; projectDir: string } | null {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return null;

    const relativePath =
      typeof req.query.path === "string"
        ? req.query.path
        : typeof req.body?.path === "string"
          ? req.body.path
          : "";
    const absolutePath = ensureProjectPath(projectDir, relativePath);

    if (!absolutePath?.toLowerCase().endsWith(".md")) {
      res.status(404).json({ error: "Markdown file not found" });
      return null;
    }

    if (!fs.existsSync(absolutePath)) {
      res.status(404).json({ error: "Markdown file not found" });
      return null;
    }

    return { relativePath, absolutePath, projectDir };
  }

  // --- API routes ---

  app.get("/api/pages", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const ids = listMdFiles(projectDir);
    // Unlike directory trees, this legacy aggregate follows Markdown symlinks.
    // Check every target before reading any page contents.
    if (
      fileAccess &&
      ids.some((id) => {
        const filename = path.join(projectDir, `${id}.md`);
        return (
          fileAccess.manages(filename) ||
          fileAccess.manages(fs.realpathSync(filename))
        );
      })
    ) {
      logServerEvent(
        "server/file-access",
        "native-operation-refused",
        {
          method: req.method,
          route: req.path,
        },
        "warn",
      );
      res.status(409).json({
        error:
          "This page listing includes a file source. No mounted copy was read.",
      });
      return;
    }
    const pages = ids.map((id) => {
      const content = fs.readFileSync(
        path.join(projectDir, `${id}.md`),
        "utf-8",
      );
      return { id, title: titleFromContent(content, id), content };
    });
    res.json(pages);
  });

  app.get("/api/pages/:id", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const id = req.params.id;
    const filePath = pageFilePathFromId(projectDir, id);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: "Page not found" });
      return;
    }
    const content = fs.readFileSync(filePath, "utf-8");
    res.json({ id, title: titleFromContent(content, id), content });
  });

  app.get("/api/markdown-file", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const relativePath =
      typeof req.query.path === "string" ? req.query.path : "";
    const absolutePath = ensureProjectPath(projectDir, relativePath);

    if (!absolutePath?.toLowerCase().endsWith(".md")) {
      res.status(404).json({ error: "Markdown file not found" });
      return;
    }

    if (!fs.existsSync(absolutePath)) {
      res.status(404).json({ error: "Markdown file not found" });
      return;
    }

    res.json(markdownPageFromFile(relativePath, absolutePath));
  });

  app.get("/api/markdown-file/events", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const relativePath =
      typeof req.query.path === "string" ? req.query.path : "";
    const absolutePath = ensureProjectPath(projectDir, relativePath);

    if (!absolutePath?.toLowerCase().endsWith(".md")) {
      res.status(404).json({ error: "Markdown file not found" });
      return;
    }

    if (!fs.existsSync(absolutePath)) {
      res.status(404).json({ error: "Markdown file not found" });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write("retry: 1000\n\n");

    const sendChange = (snapshot: WatchedDocumentSnapshot) => {
      // Keep the legacy endpoint's version contract while reusing the shared read/hash.
      const version =
        snapshot.exists &&
        snapshot.hash &&
        snapshot.mtimeMs !== undefined &&
        snapshot.size !== undefined
          ? `${snapshot.mtimeMs}:${snapshot.size}:${snapshot.hash}`
          : null;
      res.write(
        `event: change\ndata: ${JSON.stringify({ path: relativePath, exists: snapshot.exists, version, availability: snapshot.availability })}\n\n`,
      );
    };
    const unsubscribe = watchers.subscribe([absolutePath], (event) =>
      sendChange(event.snapshot),
    );
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15_000);
    heartbeat.unref?.();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      clearInterval(heartbeat);
    };
    req.once("close", close);
    res.once("close", close);
  });

  app.get("/api/review-index", (req, res) => {
    const target = markdownPathFromRequest(req, res);
    if (!target) return;

    const markdown = fs.readFileSync(target.absolutePath, "utf-8");
    res.json({
      documentPath: target.absolutePath,
      projectPath: target.projectDir,
      relativePath: target.relativePath,
      fileVersion: fileVersionFromFile(target.absolutePath),
      ...extractRoughdraftReviewIndex(markdown),
    });
  });

  app.put("/api/pages/:id", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const id = req.params.id;
    const filePath = pageFilePathFromId(projectDir, id);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: "Page not found" });
      return;
    }
    const { content } = req.body as { content: string };
    if (!observableFileWrite(filePath, res)) return;
    atomicWrite(filePath, content, {
      allowBusyFallback: options.allowFileBindMountWrites,
    });
    res.json({ id, title: titleFromContent(content, id), content });
  });

  app.put("/api/markdown-file", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const relativePath =
      typeof req.query.path === "string" ? req.query.path : "";
    const absolutePath = ensureProjectPath(projectDir, relativePath);

    if (!absolutePath?.toLowerCase().endsWith(".md")) {
      res.status(404).json({ error: "Markdown file not found" });
      return;
    }

    if (!fs.existsSync(absolutePath)) {
      res.status(404).json({ error: "Markdown file not found" });
      return;
    }

    const { content, expectedVersion } = req.body as {
      content: string;
      expectedVersion?: string;
    };
    const currentVersion = fileVersionFromFile(absolutePath);

    if (expectedVersion && expectedVersion !== currentVersion) {
      res.status(409).json({
        error: "Markdown file changed on disk",
        current: markdownPageFromFile(relativePath, absolutePath),
      });
      return;
    }

    try {
      if (!observableFileWrite(absolutePath, res)) return;
      atomicWrite(absolutePath, content, {
        allowBusyFallback: options.allowFileBindMountWrites,
        beforePublish: () => {
          if (fileVersionFromFile(absolutePath) !== currentVersion)
            throw new FileChangedError();
        },
      });
    } catch (error) {
      if (!(error instanceof FileChangedError)) throw error;
      res.status(409).json({
        error: "Markdown file changed on disk",
        current: markdownPageFromFile(relativePath, absolutePath),
      });
      return;
    }
    res.json(markdownPageFromFile(relativePath, absolutePath));
  });

  app.post("/api/pages", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const { title, content: bodyContent } = req.body as {
      title?: string;
      content?: string;
    };
    const id = nextUntitledId(projectDir);
    const content = bodyContent || `# ${title || "Untitled"}\n`;
    const filePath = path.join(projectDir, `${id}.md`);
    atomicWrite(filePath, content, {
      allowBusyFallback: options.allowFileBindMountWrites,
    });

    res.status(201).json(markdownPageFromFile(`${id}.md`, filePath));
  });

  app.delete("/api/pages/:id", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const id = req.params.id;
    const filePath = pageFilePathFromId(projectDir, id);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: "Page not found" });
      return;
    }
    fs.unlinkSync(filePath);

    res.json({ ok: true });
  });

  app.get("/api/status", (_req, res) => {
    res.json({
      backend: "local-files",
      instanceId,
      publicUrl,
      pid: process.pid,
      port,
      projectDir: options.projectDir
        ? path.resolve(options.projectDir)
        : undefined,
      serverRoot,
      stateless: true,
      capabilities: {
        projectPathRequired: allowLocalFiles,
        fileSystemBrowsing: allowLocalFiles,
        fileComparisons: allowLocalFiles,
        remoteDocuments: false,
      },
    });
  });

  app.get("/api/update-status", async (_req, res) => {
    const updateStatus = await resolveUpdateStatus({
      fetchImpl,
      packageJsonPath: options.packageJsonPath,
      packageName: options.packageName,
    });
    res.json(updateStatus);
  });

  app.get("/api/directories", (req, res) => {
    const requestedPath =
      typeof req.query.path === "string" && req.query.path.trim().length > 0
        ? path.resolve(req.query.path)
        : homeDir;

    if (!isExistingDirectory(requestedPath)) {
      res.status(404).json({ error: "Directory not found" });
      return;
    }

    res.json(listDirectories(requestedPath));
  });

  app.get("/api/fs/list", (req, res) => {
    const requestedPath =
      typeof req.query.path === "string" && req.query.path.trim().length > 0
        ? path.resolve(req.query.path)
        : homeDir;

    if (!fs.existsSync(requestedPath)) {
      res.status(404).json({ error: "Directory not found" });
      return;
    }

    if (!isExistingDirectory(requestedPath)) {
      res.status(400).json({ error: "Path is not a directory" });
      return;
    }

    try {
      res.json(listFileSystem(requestedPath, homeDir));
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to read directory listing";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/file-tree", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    res.json(listProjectTree(projectDir));
  });

  app.post("/api/project/open", (req, res) => {
    const requestedPath =
      typeof req.body?.path === "string" ? req.body.path.trim() : "";
    if (!requestedPath) {
      res.status(400).json({ error: "path is required" });
      return;
    }

    const absolutePath = path.resolve(requestedPath);
    if (!isExistingDirectory(absolutePath)) {
      res.status(404).json({ error: "Directory not found" });
      return;
    }

    res.json({
      backend: "local-files",
      projectDir: absolutePath,
      port,
    });
  });

  app.post("/api/project/create", (req, res) => {
    const requestedPath =
      typeof req.body?.path === "string" ? req.body.path.trim() : "";
    if (!requestedPath) {
      res.status(400).json({ error: "path is required" });
      return;
    }

    const absolutePath = path.resolve(requestedPath);
    ensureDirectoryExists(absolutePath);

    res.status(201).json({
      backend: "local-files",
      projectDir: absolutePath,
      port,
    });
  });

  const siteAssets = new SiteAssetResolver((filename) => {
    if (fileAccess?.manages(filename))
      throw new SourceFileRequestError(
        "Site URL resolution is unavailable for this file source. No mounted copy was read.",
        {
          code: "SOURCE_SITE_LOOKUP_UNAVAILABLE",
          status: 409,
          transport: false,
        },
      );
  });
  app.get("/api/files", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const relativePath =
      typeof req.query.path === "string" ? req.query.path : "";
    let siteAsset: string | null | undefined;
    try {
      siteAsset = siteAssets.resolve(
        projectDir,
        relativePath,
        options.assetRoot,
      );
    } catch (error) {
      if (!(error instanceof SourceFileRequestError)) throw error;
      logServerEvent(
        "server/file-access",
        "native-site-lookup-refused",
        {
          method: req.method,
          route: req.path,
        },
        "warn",
      );
      res.status(error.status).json({ error: error.message });
      return;
    }
    const absolutePath =
      siteAsset === undefined
        ? assetPathWithinRoot(projectDir, relativePath, options.assetRoot)
        : siteAsset;

    if (!absolutePath || !fs.existsSync(absolutePath)) {
      res.status(404).json({ error: "File not found" });
      return;
    }

    // Project-path validation above also permits Roughdraft's own hidden asset
    // directory and projects inside .worktrees.
    res.sendFile(absolutePath, { dotfiles: "allow" });
  });

  app.post("/api/assets", (req, res) => {
    const projectDir = projectDirFromRequest(req, res);
    if (!projectDir) return;

    const payload = req.body as AssetPayload;
    if (!payload.filename || !payload.dataBase64) {
      res.status(400).json({ error: "filename and dataBase64 are required" });
      return;
    }

    const relativePath = nextAssetPath(projectDir, payload.filename);
    const absolutePath = ensureProjectPath(projectDir, relativePath);
    if (!absolutePath) {
      res.status(400).json({ error: "Invalid asset path" });
      return;
    }

    const buffer = Buffer.from(payload.dataBase64, "base64");
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    atomicWrite(absolutePath, buffer, {
      allowBusyFallback: options.allowFileBindMountWrites,
    });

    res.status(201).json({
      markdownPath: `./${relativePath}`,
      previewUrl: `/api/files?projectPath=${encodeURIComponent(projectDir)}&path=${encodeURIComponent(relativePath)}`,
      mimeType: payload.mimeType || "application/octet-stream",
    });
  });

  // --- Static files & SPA fallback ---

  const sendIndex = (req: Request, res: Response, next: NextFunction) => {
    const configured =
      typeof options.browserBasePath === "function"
        ? options.browserBasePath(req)
        : (options.browserBasePath ??
          (publicUrl ? new URL(publicUrl).pathname : "/"));
    if (
      !configured.startsWith("/") ||
      configured.startsWith("//") ||
      /[\\"'<>?#\s]/.test(configured)
    ) {
      next(new Error("Browser base path must be an absolute URL path"));
      return;
    }
    const base = configured.endsWith("/") ? configured : `${configured}/`;
    fs.readFile(
      path.join(staticDirPath, "index.html"),
      "utf8",
      (error, html) => {
        if (error) {
          next(error);
          return;
        }
        res
          .type("html")
          .set("Cache-Control", "no-cache")
          .send(html.replace(/<head>/i, `<head><base href="${base}">`));
      },
    );
  };
  app.get(["/", "/index.html"], sendIndex);
  app.use(staticAssets(staticDirPath));
  app.use("/assets", (_request, response) => response.sendStatus(404));
  app.get("/{*splat}", sendIndex);

  return {
    app,
    port,
    dispose: () => {
      if (!options.watchers) watchers.close();
      if (!options.fileAccess) fileAccess?.stop();
    },
  };
}

export const ROUGHDRAFT_TOKEN_ENV = "ROUGHDRAFT_TOKEN";

export function loadSourceFilesConfig(
  filename: string,
): RoutedSourceConnection[] {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(filename, "utf8"));
  } catch {
    throw new Error("The file source configuration could not be read as JSON");
  }
  if (!value || typeof value !== "object" || !("sources" in value))
    throw new Error(
      "The file source configuration must contain a sources array",
    );
  return validateSourceConnections(value.sources);
}

export async function createServer(
  port = ROUGHDRAFT_DEFAULT_PORT,
  projectDir?: string,
): Promise<void> {
  const bindHosts = resolveBindHosts();
  const remoteDocumentToken = process.env[ROUGHDRAFT_TOKEN_ENV] ?? "";

  if (hasNonLoopbackHost(bindHosts) && remoteDocumentToken.length === 0) {
    throw new Error(
      [
        `Roughdraft refuses to bind ${bindHosts.join(", ")} without a token.`,
        "The configured network binding still requires ROUGHDRAFT_TOKEN.",
        "Local file APIs remain disabled on network-bound servers. Set the token",
        "before retrying,",
        "or remove ROUGHDRAFT_BIND_HOST to keep loopback-only.",
      ].join(" "),
    );
  }

  const { app } = createApp({
    port,
    projectDir,
    sourceFiles: process.env.ROUGHDRAFT_FILE_SOURCES
      ? loadSourceFilesConfig(process.env.ROUGHDRAFT_FILE_SOURCES)
      : undefined,
    // Do not infer trust from socket addresses: reverse proxies also arrive
    // through loopback. Network bindings must keep local file APIs unavailable.
    allowLocalFiles: !hasNonLoopbackHost(bindHosts),
    allowFileBindMountWrites:
      process.env.ROUGHDRAFT_ALLOW_FILE_BIND_MOUNT_WRITES === "1",
    remoteDocumentToken:
      remoteDocumentToken.length > 0 ? remoteDocumentToken : undefined,
  });
  const listeningHosts: string[] = [];

  await Promise.all(
    bindHosts.map(
      (host) =>
        new Promise<void>((resolve, reject) => {
          const server = createHttpServer(app);

          server.once("error", (error: NodeJS.ErrnoException) => {
            if (
              error.code === "EAFNOSUPPORT" ||
              error.code === "EADDRNOTAVAIL"
            ) {
              resolve();
              return;
            }

            reject(error);
          });

          server.listen(port, host, () => {
            listeningHosts.push(host);
            resolve();
          });
        }),
    ),
  );

  if (listeningHosts.length === 0) {
    throw new Error(
      `Roughdraft could not bind to any host (tried: ${bindHosts.join(", ")}).`,
    );
  }

  console.log(
    `\n  Roughdraft running at http://${ROUGHDRAFT_PUBLIC_HOST}:${port}`,
  );
  console.log("  No active project is stored on the server.\n");
}
