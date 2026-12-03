import crypto from "node:crypto";
import path from "node:path";
import { logServerEvent } from "./diagnostics.js";
import type { WatchedDocumentSnapshot } from "./document-watchers.js";
import {
  SourceFileClient,
  SourceFileRequestError,
  type SourceFileClientOptions,
  type SourceFileConnection,
} from "./source-file-client.js";
import type {
  SourceFileContent,
  SourceFileOutcome,
  SourceFileSnapshot,
} from "./source-file-protocol.js";

export interface SourcePathMapping {
  localPath: string;
  sourcePath: string;
  kind: "file" | "directory";
}
export interface RoutedSourceConnection extends SourceFileConnection {
  mappings: SourcePathMapping[];
}
export interface SourceReference {
  sourceId: string;
  originalPath: string;
  resolvedPath?: string;
}
export interface FileAccessSnapshot
  extends WatchedDocumentSnapshot,
    Omit<SourceReference, "resolvedPath"> {
  epoch: string | null;
  connection: "connected" | "disconnected" | "unprepared";
  device: number | null;
  inode: number | null;
  sourceResolvedPath: string | null;
}
export interface FileAccessOutcome extends Omit<SourceFileOutcome, "snapshot"> {
  snapshot?: FileAccessSnapshot;
}
export interface FilePublishRequest {
  operationId: string;
  expectedVersion: string | null;
  content: string;
  createOnly?: boolean;
  expiresAt?: number;
}
export interface RoutedFileAccessOptions extends SourceFileClientOptions {
  pollIntervalMs?: number;
  maxCachedPaths?: number;
  maxCachedBytes?: number;
  maxConcurrentRequests?: number;
}
interface Route {
  connection: RoutedSourceConnection;
  mapping: SourcePathMapping;
  localPath: string;
  sourcePath: string;
}
type Listener = (snapshot: FileAccessSnapshot) => void;
interface Entry {
  snapshot: FileAccessSnapshot;
  listeners: Set<Listener>;
  sequence: number;
  usedAt: number;
  bytes: number;
  pressureBytes?: number;
}
function within(base: string, filename: string): boolean {
  const relative = path.relative(base, filename);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}
function sourcePathApi(filename: string) {
  return path.win32.isAbsolute(filename) && !path.posix.isAbsolute(filename)
    ? path.win32
    : path.posix;
}
function joinSource(base: string, relative: string) {
  return sourcePathApi(base).join(base, ...relative.split(path.sep));
}
export function validateSourceConnections(
  value: unknown,
): RoutedSourceConnection[] {
  if (!Array.isArray(value)) throw new Error("File sources must be an array");
  const identities = new Set<string>();
  const mappings = new Set<string>();
  return value.map((connection) => {
    if (
      !connection ||
      typeof connection !== "object" ||
      typeof connection.sourceId !== "string" ||
      !connection.sourceId.trim() ||
      typeof connection.socketPath !== "string" ||
      !path.isAbsolute(connection.socketPath) ||
      !Array.isArray(connection.mappings) ||
      connection.mappings.length === 0
    )
      throw new Error(
        "Each file source needs an identity, absolute socket path, and path mappings",
      );
    if (identities.has(connection.sourceId))
      throw new Error("Duplicate file source identity");
    identities.add(connection.sourceId);
    return {
      sourceId: connection.sourceId,
      socketPath: connection.socketPath,
      mappings: connection.mappings.map((mapping: unknown) => {
        if (
          !mapping ||
          typeof mapping !== "object" ||
          !("localPath" in mapping) ||
          typeof mapping.localPath !== "string" ||
          !path.isAbsolute(mapping.localPath) ||
          !("sourcePath" in mapping) ||
          typeof mapping.sourcePath !== "string" ||
          !sourcePathApi(mapping.sourcePath).isAbsolute(mapping.sourcePath) ||
          !("kind" in mapping) ||
          (mapping.kind !== "file" && mapping.kind !== "directory")
        )
          throw new Error(
            "File source mappings require absolute paths and a file or directory kind",
          );
        const localPath = path.resolve(mapping.localPath);
        if (mappings.has(localPath))
          throw new Error("Ambiguous file source mapping");
        mappings.add(localPath);
        return {
          localPath,
          sourcePath: mapping.sourcePath,
          kind: mapping.kind,
        };
      }),
    };
  });
}
function sameSnapshot(a: FileAccessSnapshot, b: FileAccessSnapshot) {
  return (
    a.version === b.version &&
    a.resolvedPath === b.resolvedPath &&
    a.sourceResolvedPath === b.sourceResolvedPath &&
    a.availability === b.availability &&
    a.error === b.error &&
    a.epoch === b.epoch &&
    a.connection === b.connection
  );
}

/** Routes authorized file names to their source host without a filesystem mirror. */
export class RoutedFileAccess {
  private readonly sources: RoutedSourceConnection[];
  private readonly clients = new Map<string, SourceFileClient>();
  private readonly epochs = new Map<string, string>();
  private readonly entries = new Map<string, Entry>();
  private readonly flights = new Map<string, Promise<FileAccessSnapshot>>();
  private readonly pollIntervalMs: number;
  private readonly maxCachedPaths: number;
  private readonly maxCachedBytes: number;
  private cachedBytes = 0;
  private readonly maxConcurrentRequests: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    connections: RoutedSourceConnection[],
    options: RoutedFileAccessOptions = {},
  ) {
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 1000);
    this.maxCachedPaths = Math.max(1, options.maxCachedPaths ?? 512);
    this.maxCachedBytes = Math.max(
      1,
      options.maxCachedBytes ?? 16 * 1024 * 1024,
    );
    this.maxConcurrentRequests = Math.max(
      1,
      options.maxConcurrentRequests ?? 4,
    );
    this.sources = validateSourceConnections(connections);
    for (const connection of this.sources) {
      this.clients.set(
        connection.sourceId,
        new SourceFileClient(connection, options),
      );
    }
  }

  private route(filename: string): Route | null {
    if (!path.isAbsolute(filename)) return null;
    const localPath = path.resolve(filename);
    let found: Route | null = null;
    for (const connection of this.sources)
      for (const mapping of connection.mappings) {
        if (
          mapping.localPath !== localPath &&
          (mapping.kind !== "directory" ||
            !within(mapping.localPath, localPath))
        )
          continue;
        if (found && found.mapping.localPath.length >= mapping.localPath.length)
          continue;
        found = {
          connection,
          mapping,
          localPath,
          sourcePath:
            mapping.kind === "file"
              ? mapping.sourcePath
              : joinSource(
                  mapping.sourcePath,
                  path.relative(mapping.localPath, localPath),
                ),
        };
      }
    return found;
  }
  private client(sourceId: string): SourceFileClient {
    const client = this.clients.get(sourceId);
    if (!client) throw new Error(`Unknown file source: ${sourceId}`);
    return client;
  }
  private requireRoute(filename: string): Route {
    const route = this.route(filename);
    if (!route) throw new Error(`No file source is configured for ${filename}`);
    return route;
  }
  get configured(): boolean {
    return this.sources.length > 0;
  }
  connections(): readonly RoutedSourceConnection[] {
    return this.sources.map((source) => ({
      ...source,
      mappings: source.mappings.map((mapping) => ({ ...mapping })),
    }));
  }
  manages(filename: string): boolean {
    return this.route(filename) !== null;
  }
  sourceFor(filename: string): SourceReference | undefined {
    const route = this.route(filename);
    if (!route) return undefined;
    const resolvedPath = this.entries.get(route.localPath)?.snapshot
      .sourceResolvedPath;
    return {
      sourceId: route.connection.sourceId,
      originalPath: route.sourcePath,
      ...(resolvedPath ? { resolvedPath } : {}),
    };
  }
  key(filename: string): string {
    const route = this.requireRoute(filename);
    return JSON.stringify([route.connection.sourceId, route.sourcePath]);
  }
  private unavailable(
    route: Route,
    error: string,
    connection: FileAccessSnapshot["connection"] = "disconnected",
  ): FileAccessSnapshot {
    return {
      path: route.localPath,
      resolvedPath: null,
      sourceResolvedPath: null,
      exists: false,
      text: null,
      version: null,
      hash: null,
      mode: null,
      device: null,
      inode: null,
      availability: "unreadable",
      error,
      generation: 0,
      observedAt: Date.now(),
      sourceId: route.connection.sourceId,
      originalPath: route.sourcePath,
      epoch: this.epochs.get(route.connection.sourceId) ?? null,
      connection,
    };
  }
  private entry(route: Route): Entry {
    let entry = this.entries.get(route.localPath);
    if (!entry) {
      entry = {
        snapshot: this.unavailable(
          route,
          "The original file has not been checked. File saving is paused.",
          "unprepared",
        ),
        listeners: new Set(),
        sequence: 0,
        usedAt: Date.now(),
        bytes: 0,
      };
      this.entries.set(route.localPath, entry);
      this.prune(route.localPath);
    }
    entry.usedAt = Date.now();
    return entry;
  }
  inspect(filename: string): FileAccessSnapshot {
    return this.entry(this.requireRoute(filename)).snapshot;
  }
  private prune(except?: string) {
    if (this.entries.size <= this.maxCachedPaths) return;
    const unused = [...this.entries.entries()]
      .filter(
        ([key, value]) =>
          key !== except && !value.listeners.size && !this.flights.has(key),
      )
      .sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [key] of unused) {
      if (this.entries.size <= this.maxCachedPaths) break;
      this.dropEntry(key);
    }
  }
  private dropEntry(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.cachedBytes -= entry.bytes;
    this.entries.delete(key);
  }
  private makeRoom(route: Route, bytes: number): boolean {
    const own = this.entries.get(route.localPath)?.bytes ?? 0;
    if (this.cachedBytes - own + bytes <= this.maxCachedBytes) return true;
    const unused = [...this.entries.entries()]
      .filter(
        ([key, entry]) =>
          key !== route.localPath &&
          !entry.listeners.size &&
          !this.flights.has(key),
      )
      .sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [key] of unused) {
      this.dropEntry(key);
      if (this.cachedBytes - own + bytes <= this.maxCachedBytes) return true;
    }
    return false;
  }
  private install(route: Route, next: FileAccessSnapshot): FileAccessSnapshot {
    const entry = this.entry(route);
    let bytes = next.text === null ? 0 : Buffer.byteLength(next.text);
    if (!this.makeRoom(route, bytes)) {
      entry.pressureBytes = bytes;
      next = this.unavailable(
        route,
        "The original-file cache memory budget is full. File saving is paused; close an unused review to resume.",
        "connected",
      );
      bytes = 0;
    } else delete entry.pressureBytes;
    this.cachedBytes += bytes - entry.bytes;
    entry.bytes = bytes;
    const changed = !sameSnapshot(entry.snapshot, next);
    next.generation = entry.snapshot.generation + (changed ? 1 : 0);
    entry.snapshot = next;
    if (changed)
      for (const listener of entry.listeners) {
        try {
          listener(next);
        } catch {
          logServerEvent(
            "server/file-access",
            "listener-failed",
            { sourceId: next.sourceId },
            "warn",
          );
        }
      }
    return next;
  }
  private rememberEpoch(sourceId: string, epoch: string, currentPath: string) {
    const previous = this.epochs.get(sourceId);
    this.epochs.set(sourceId, epoch);
    if (!previous || previous === epoch) return;
    for (const [filename, entry] of this.entries) {
      if (filename === currentPath || entry.snapshot.sourceId !== sourceId)
        continue;
      const route = this.requireRoute(filename);
      entry.sequence++;
      this.install(
        route,
        this.unavailable(
          route,
          "The file source restarted. A fresh check is required before saving.",
          "unprepared",
        ),
      );
    }
  }
  private mapSnapshot(
    route: Route,
    snapshot: SourceFileSnapshot,
    epoch: string,
  ): FileAccessSnapshot {
    if (
      !snapshot ||
      snapshot.path !== route.sourcePath ||
      !["available", "missing", "unreadable"].includes(snapshot.availability) ||
      (snapshot.text !== null && typeof snapshot.text !== "string") ||
      (snapshot.version !== null && typeof snapshot.version !== "string")
    )
      throw new SourceFileRequestError(
        "The original file response does not match the requested source.",
        { code: "SOURCE_PROTOCOL_ERROR" },
      );
    return {
      path: route.localPath,
      // The host's canonical identity belongs to the source namespace. It
      // must not be compared to a container-local path or initially authorized alias.
      resolvedPath: snapshot.resolvedPath === null ? null : route.localPath,
      sourceResolvedPath: snapshot.resolvedPath,
      exists: snapshot.exists,
      text: snapshot.text,
      version: snapshot.version,
      hash:
        snapshot.text === null
          ? null
          : crypto.createHash("sha256").update(snapshot.text).digest("hex"),
      mode: snapshot.mode,
      device: snapshot.device,
      inode: snapshot.inode,
      availability: snapshot.availability,
      ...(snapshot.message ? { error: snapshot.message } : {}),
      generation: 0,
      observedAt: Date.now(),
      sourceId: route.connection.sourceId,
      originalPath: route.sourcePath,
      epoch,
      connection: "connected",
    };
  }
  private refreshOne(filename: string): Promise<FileAccessSnapshot> {
    const route = this.requireRoute(filename);
    const existing = this.flights.get(route.localPath);
    if (existing) return existing;
    const entry = this.entry(route);
    // Retry memory-limited snapshots only once capacity can actually hold
    // them. Active watchers must not continuously download refused documents.
    if (entry.pressureBytes !== undefined) {
      if (!this.makeRoom(route, entry.pressureBytes))
        return Promise.resolve(entry.snapshot);
      delete entry.pressureBytes;
    }
    const sequence = ++entry.sequence;
    const flight = (async () => {
      try {
        const reply = await this.client(
          route.connection.sourceId,
        ).request<SourceFileSnapshot>({
          method: "inspect",
          path: route.sourcePath,
        });
        if (this.stopped) return entry.snapshot;
        this.rememberEpoch(
          route.connection.sourceId,
          reply.epoch,
          route.localPath,
        );
        const next = this.mapSnapshot(route, reply.result, reply.epoch);
        return entry.sequence === sequence
          ? this.install(route, next)
          : entry.snapshot;
      } catch (error) {
        if (this.stopped) return entry.snapshot;
        const message =
          error instanceof Error
            ? error.message
            : "The file source is unavailable. File saving is paused.";
        const connection =
          error instanceof SourceFileRequestError && !error.transport
            ? "connected"
            : "disconnected";
        return entry.sequence === sequence
          ? this.install(route, this.unavailable(route, message, connection))
          : entry.snapshot;
      } finally {
        this.flights.delete(route.localPath);
        this.prune();
      }
    })();
    this.flights.set(route.localPath, flight);
    return flight;
  }
  async refresh(
    paths: readonly string[] | string,
  ): Promise<FileAccessSnapshot[]> {
    if (this.stopped)
      throw new SourceFileRequestError("The file source client is stopped.", {
        code: "SOURCE_STOPPED",
      });
    const managed = [
      ...new Set(typeof paths === "string" ? [paths] : paths),
    ].filter((value) => this.manages(value));
    const results: FileAccessSnapshot[] = [];
    let cursor = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(this.maxConcurrentRequests, managed.length) },
        async () => {
          while (cursor < managed.length) {
            const filename = managed[cursor++];
            results.push(await this.refreshOne(filename));
          }
        },
      ),
    );
    return results;
  }
  prepare(paths: readonly string[] | string): Promise<FileAccessSnapshot[]> {
    return this.refresh(paths);
  }
  private async operation(
    filename: string,
    method: "publish" | "status" | "resolve" | "ack",
    operation: { operationId: string } & Partial<FilePublishRequest>,
  ): Promise<FileAccessOutcome> {
    const route = this.requireRoute(filename);
    const entry = this.entry(route);
    const sequence = ++entry.sequence;
    try {
      const reply = await this.client(
        route.connection.sourceId,
      ).request<SourceFileOutcome>({
        ...operation,
        method,
        path: route.sourcePath,
      });
      if (
        !reply.result ||
        reply.result.operationId !== operation.operationId ||
        !["committed", "rejected", "indeterminate", "not-received"].includes(
          reply.result.status,
        )
      )
        throw new SourceFileRequestError(
          "The file source returned an invalid save result.",
          {
            code: "SOURCE_PROTOCOL_ERROR",
            indeterminate: method === "publish",
          },
        );
      this.rememberEpoch(
        route.connection.sourceId,
        reply.epoch,
        route.localPath,
      );
      const mapped = reply.result.snapshot
        ? this.mapSnapshot(route, reply.result.snapshot, reply.epoch)
        : undefined;
      if (mapped && entry.sequence === sequence && !this.stopped)
        this.install(route, mapped);
      const { snapshot: _sourceSnapshot, ...outcome } = reply.result;
      return { ...outcome, ...(mapped ? { snapshot: mapped } : {}) };
    } catch (error) {
      if (entry.sequence === sequence && !this.stopped)
        this.install(
          route,
          this.unavailable(
            route,
            error instanceof Error
              ? error.message
              : "The file source save result is unavailable.",
          ),
        );
      throw error;
    }
  }
  async readBytes(
    filename: string,
  ): Promise<{ snapshot: FileAccessSnapshot; content: Buffer }> {
    const route = this.requireRoute(filename);
    const entry = this.entry(route);
    const sequence = ++entry.sequence;
    try {
      const reply = await this.client(
        route.connection.sourceId,
      ).request<SourceFileContent>({ method: "read", path: route.sourcePath });
      const snapshot = this.mapSnapshot(
        route,
        reply.result.snapshot,
        reply.epoch,
      );
      this.rememberEpoch(
        route.connection.sourceId,
        reply.epoch,
        route.localPath,
      );
      if (
        reply.result.contentBase64 === null ||
        snapshot.availability !== "available"
      ) {
        if (entry.sequence === sequence && !this.stopped)
          this.install(route, snapshot);
        throw new SourceFileRequestError(
          snapshot.error ?? "The original file is unavailable.",
          {
            code: "SOURCE_FILE_UNAVAILABLE",
            status: snapshot.availability === "missing" ? 404 : 503,
            transport: false,
          },
        );
      }
      if (
        typeof reply.result.contentBase64 !== "string" ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
          reply.result.contentBase64,
        )
      )
        throw new SourceFileRequestError(
          "The file source returned invalid bytes.",
          { code: "SOURCE_PROTOCOL_ERROR" },
        );
      const content = Buffer.from(reply.result.contentBase64, "base64");
      snapshot.hash = crypto.createHash("sha256").update(content).digest("hex");
      if (entry.sequence === sequence && !this.stopped)
        this.install(route, snapshot);
      return { snapshot, content };
    } catch (error) {
      if (
        entry.sequence === sequence &&
        !this.stopped &&
        !(
          error instanceof SourceFileRequestError &&
          error.code === "SOURCE_FILE_UNAVAILABLE"
        )
      )
        this.install(
          route,
          this.unavailable(
            route,
            error instanceof Error
              ? error.message
              : "The original file is unavailable.",
          ),
        );
      throw error;
    }
  }
  publish(
    filename: string,
    operation: FilePublishRequest,
  ): Promise<FileAccessOutcome> {
    return this.operation(filename, "publish", operation);
  }
  status(filename: string, operationId: string): Promise<FileAccessOutcome> {
    return this.operation(filename, "status", { operationId });
  }
  resolve(
    filename: string,
    operationId: string,
    expiresAt?: number,
  ): Promise<FileAccessOutcome> {
    return this.operation(filename, "resolve", { operationId, expiresAt });
  }
  ack(filename: string, operationId: string): Promise<FileAccessOutcome> {
    return this.operation(filename, "ack", { operationId });
  }
  subscribe(filename: string, listener: Listener): () => void {
    if (this.stopped)
      throw new SourceFileRequestError("The file source client is stopped.");
    const route = this.requireRoute(filename);
    const active = [...this.entries.values()].filter(
      (entry) => entry.listeners.size,
    ).length;
    if (
      !this.entries.get(route.localPath)?.listeners.size &&
      active >= this.maxCachedPaths
    )
      throw new SourceFileRequestError(
        "Too many original files are being observed. Close an unused review before opening another.",
        { code: "SOURCE_OBSERVATION_LIMIT", status: 429, transport: false },
      );
    const entry = this.entry(route);
    entry.listeners.add(listener);
    this.schedule();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      entry.listeners.delete(listener);
      if (
        ![...this.entries.values()].some((value) => value.listeners.size) &&
        this.timer
      ) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.prune();
    };
  }
  private schedule() {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const paths = [...this.entries]
        .filter(([, entry]) => entry.listeners.size)
        .map(([filename]) => filename);
      if (!paths.length) return;
      void this.refresh(paths)
        .catch(() => {})
        .finally(() => this.schedule());
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const client of this.clients.values()) client.stop();
    for (const entry of this.entries.values()) entry.listeners.clear();
  }
}
