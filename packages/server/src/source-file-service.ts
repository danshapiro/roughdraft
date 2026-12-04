import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  atomicWrite,
  FileChangedError,
  syncDirectory,
  syncExistingFile,
} from "./atomic-write.js";
import { logServerEvent } from "./diagnostics.js";
import {
  SOURCE_FILE_PROTOCOL,
  type SourceFileGrant,
  type SourceFileIdentity,
  type SourceFileOutcome,
  type SourceFileRequest,
  type SourceFileResponse,
  type SourceFileResult,
  type SourceFileSnapshot,
} from "./source-file-protocol.js";

export interface SourceFileServiceConfig {
  sourceId: string;
  stateDirectory: string;
  socketPath: string;
  grants: SourceFileGrant[];
  maxRequestBytes?: number;
  requestTimeoutMs?: number;
  maxOperations?: number;
  acknowledgedRetentionMs?: number;
}
interface StoredOperation {
  operationId: string;
  fingerprint: string | null;
  path?: string;
  payloadHash?: string;
  expectedVersion?: string | null;
  createOnly?: boolean;
  phase: "running" | "prepared" | "done";
  createdAt: number;
  expiresAt?: number;
  stagePath?: string;
  preparedVersion?: string;
  witness?: { path: string; device: number; inode: number; stagedPath: string };
  outcome?: SourceFileOutcome;
  acknowledgedAt?: number;
}
class SourceFileError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
function digest(value: string | Buffer) {
  return crypto.createHash("sha256").update(value).digest("hex");
}
function contained(root: string, filename: string) {
  const relative = path.relative(root, filename);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}
function version(
  sourceId: string,
  resolved: string,
  stat: fs.Stats,
  bytes: Buffer,
) {
  return `${sourceId}:${digest(resolved)}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.mode & 0o7777}:${digest(bytes)}`;
}
function statIdentity(stat: fs.Stats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}
function resolveMissingPath(filename: string): string {
  try {
    return fs.realpathSync(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A dangling or retargeted alias is not a missing ordinary filename.
    if (fs.lstatSync(filename, { throwIfNoEntry: false }))
      throw new SourceFileError(
        "retargeted",
        "The source alias no longer resolves to its authorized target.",
        409,
      );
    const parent = path.dirname(filename);
    if (parent === filename) throw error;
    return path.join(resolveMissingPath(parent), path.basename(filename));
  }
}
function log(
  event: string,
  data: Record<string, unknown>,
  severity: "info" | "warn" | "error" = "info",
) {
  logServerEvent("server/source-file-service", event, data, severity);
  console.info(
    JSON.stringify({
      severity,
      component: "source-file-service",
      event,
      ...data,
    }),
  );
}

export async function startSourceFileService(
  config: SourceFileServiceConfig,
): Promise<{
  close(): Promise<void>;
  sourceId: string;
  socketPath: string;
  epoch: string;
}> {
  if (
    !config.sourceId ||
    !path.isAbsolute(config.stateDirectory) ||
    !path.isAbsolute(config.socketPath)
  )
    throw new SourceFileError(
      "invalid-config",
      "A source identity and absolute state/socket paths are required.",
    );
  if (!Array.isArray(config.grants) || !config.grants.length)
    throw new SourceFileError(
      "invalid-config",
      "At least one source file or directory grant is required.",
    );
  const stateDirectory = path.resolve(config.stateDirectory);
  const socketPath = path.resolve(config.socketPath);
  if (Buffer.byteLength(socketPath) > 100)
    throw new SourceFileError(
      "invalid-config",
      "Choose a shorter source-service socket path.",
    );
  fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  fs.chmodSync(stateDirectory, 0o700);
  const identityPath = path.join(stateDirectory, "source-identity.json");
  if (fs.existsSync(identityPath)) {
    const stored = JSON.parse(fs.readFileSync(identityPath, "utf8"));
    if (stored.sourceId !== config.sourceId)
      throw new SourceFileError(
        "source-mismatch",
        "The stored source identity differs from the configured source.",
        409,
      );
    if (stored.socketPath && stored.socketPath !== socketPath)
      throw new SourceFileError(
        "source-mismatch",
        "This source state belongs to a different service socket.",
        409,
      );
  } else
    atomicWrite(
      identityPath,
      JSON.stringify({ sourceId: config.sourceId, socketPath }),
      {
        mode: 0o600,
      },
    );
  const operations = path.join(stateDirectory, "operations");
  fs.mkdirSync(operations, { recursive: true, mode: 0o700 });
  const epoch = crypto.randomUUID();
  const maxRequestBytes = config.maxRequestBytes ?? 16 * 1024 * 1024;
  const maxOperations = config.maxOperations ?? 10_000;
  for (const [name, value] of Object.entries({
    maxRequestBytes,
    maxOperations,
    requestTimeoutMs: config.requestTimeoutMs ?? 10_000,
  }))
    if (!Number.isSafeInteger(value) || value < 1)
      throw new SourceFileError(
        "invalid-config",
        `${name} must be a positive integer.`,
      );
  const grantsPath = path.join(stateDirectory, "source-grants.json");
  const previousGrants = fs.existsSync(grantsPath)
    ? (JSON.parse(fs.readFileSync(grantsPath, "utf8")) as Array<
        SourceFileGrant & { resolved: string }
      >)
    : [];
  const grants = config.grants.map((grant) => {
    if (
      !path.isAbsolute(grant.path) ||
      !["file", "directory"].includes(grant.kind) ||
      (grant.writable !== undefined && typeof grant.writable !== "boolean")
    )
      throw new SourceFileError(
        "invalid-config",
        "Source grants must name absolute files or directories.",
      );
    const requested = path.resolve(grant.path);
    const previous = previousGrants.find(
      (item) => item.path === requested && item.kind === grant.kind,
    );
    const resolved = previous?.resolved ?? resolveMissingPath(requested);
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (
      stat &&
      ((grant.kind === "file" && !stat.isFile()) ||
        (grant.kind === "directory" && !stat.isDirectory()))
    )
      throw new SourceFileError(
        "invalid-config",
        "A source grant has the wrong filesystem kind.",
      );
    return { ...grant, path: requested, resolved };
  });
  atomicWrite(grantsPath, JSON.stringify(grants), { mode: 0o600 });
  const authorized = (
    filename: string,
    write = false,
  ): { requested: string; resolved: string } => {
    if (!path.isAbsolute(filename))
      throw new SourceFileError(
        "invalid-path",
        "Source file paths must be absolute.",
      );
    const requested = path.resolve(filename);
    const resolved = resolveMissingPath(requested);
    const grant = grants.find((item) =>
      item.kind === "file"
        ? requested === item.path && resolved === item.resolved
        : contained(item.path, requested) && contained(item.resolved, resolved),
    );
    if (!grant || (write && grant.writable === false))
      throw new SourceFileError(
        "denied",
        "This source file is not authorized for the requested operation.",
        403,
      );
    return { requested, resolved };
  };
  const inspect = (
    filename: string,
    binary = false,
    onBytes?: (bytes: Buffer) => void,
  ): SourceFileSnapshot => {
    const { requested, resolved } = authorized(filename);
    try {
      const before = fs.statSync(resolved);
      if (!before.isFile())
        throw new SourceFileError(
          "not-file",
          "The source path is not a regular file.",
        );
      if (before.size > maxRequestBytes)
        throw new SourceFileError(
          "too-large",
          "The source file exceeds this installation's size limit.",
          413,
        );
      const bytes = fs.readFileSync(resolved);
      const after = fs.statSync(resolved);
      if (statIdentity(before) !== statIdentity(after))
        throw new SourceFileError(
          "changing",
          "The source file changed while it was being read.",
          409,
        );
      const text = bytes.toString("utf8");
      if (!binary && !Buffer.from(text).equals(bytes))
        throw new SourceFileError(
          "unsupported-encoding",
          "The source is not UTF-8 text.",
        );
      onBytes?.(bytes);
      return {
        path: requested,
        resolvedPath: resolved,
        text: binary ? null : text,
        version: version(config.sourceId, resolved, after, bytes),
        mode: after.mode & 0o7777,
        device: after.dev,
        inode: after.ino,
        exists: true,
        availability: "available",
      };
    } catch (error) {
      if (error instanceof SourceFileError) throw error;
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      return {
        path: requested,
        resolvedPath: resolved,
        text: null,
        version: null,
        mode: null,
        device: null,
        inode: null,
        exists: !missing,
        availability: missing ? "missing" : "unreadable",
        ...(missing ? {} : { message: "The source file cannot be read." }),
      };
    }
  };
  const operationPath = (id: string) =>
    path.join(operations, `${digest(id)}.json`);
  const readOperation = (id: string): StoredOperation | null => {
    try {
      return JSON.parse(fs.readFileSync(operationPath(id), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const saveOperation = (record: StoredOperation) =>
    atomicWrite(
      operationPath(record.operationId),
      `${JSON.stringify(record)}\n`,
      { mode: 0o600 },
    );
  const cleanupStage = (record: StoredOperation): void => {
    const stage = record.stagePath ?? record.witness?.stagedPath;
    if (!stage || !record.path) return;
    const original = authorized(record.path).resolved;
    const name = path.basename(stage);
    if (
      path.dirname(stage) !== path.dirname(original) ||
      !(
        (name.startsWith(`.${path.basename(original)}.`) ||
          name.startsWith(".roughdraft-source-")) &&
        /[a-f0-9-]{36}\.tmp$/.test(name)
      )
    )
      throw new SourceFileError(
        "stage-changed",
        "The recorded source stage is no longer an owned temporary file.",
        409,
      );
    const stat = fs.lstatSync(stage, { throwIfNoEntry: false });
    if (!stat) return;
    if (
      !stat.isFile() ||
      (record.witness &&
        (record.witness.device !== stat.dev ||
          record.witness.inode !== stat.ino))
    )
      throw new SourceFileError(
        "stage-changed",
        "The recorded source stage was replaced; its newer content was preserved.",
        409,
      );
    fs.unlinkSync(stage);
    syncDirectory(path.dirname(stage));
  };
  const cleanupWitness = (record: StoredOperation): void => {
    const witness = record.witness;
    if (!witness) return;
    const stat = fs.lstatSync(witness.path, { throwIfNoEntry: false });
    if (!stat) return;
    if (
      !stat.isFile() ||
      stat.dev !== witness.device ||
      stat.ino !== witness.inode
    )
      throw new SourceFileError(
        "stage-changed",
        "The recorded source witness was replaced; its newer content was preserved.",
        409,
      );
    fs.unlinkSync(witness.path);
    syncDirectory(path.dirname(witness.path));
  };
  let lastSweep = 0;
  let sweepCursor = "";
  const maintain = (pressure = false) => {
    if (!pressure && Date.now() - lastSweep < 60_000) return;
    lastSweep = Date.now();
    const cutoff =
      Date.now() - (config.acknowledgedRetentionMs ?? 24 * 60 * 60 * 1000);
    const names = fs
      .readdirSync(operations)
      .filter((name) => name.endsWith(".json"))
      .sort();
    const after = names.findIndex((name) => name > sweepCursor);
    const ordered =
      after < 0 ? names : [...names.slice(after), ...names.slice(0, after)];
    for (const name of ordered.slice(0, pressure ? maxOperations : 1000)) {
      sweepCursor = name;
      const file = path.join(operations, name);
      const record = JSON.parse(
        fs.readFileSync(file, "utf8"),
      ) as StoredOperation;
      if (
        record.phase !== "done" ||
        !record.acknowledgedAt ||
        record.acknowledgedAt > cutoff ||
        !record.expiresAt ||
        record.expiresAt > Date.now()
      )
        continue;
      cleanupWitness(record);
      fs.unlinkSync(file);
    }
  };
  const snapshotOutcome = (record: StoredOperation): SourceFileOutcome => {
    const outcome: SourceFileOutcome = record.outcome ?? {
      operationId: record.operationId,
      status: "indeterminate",
      payloadHash: record.payloadHash,
      message: "The source publication has not been resolved.",
    };
    if (!record.path) return outcome;
    return {
      ...outcome,
      snapshot: inspect(record.path),
      ...(record.acknowledgedAt ? { acknowledged: true } : {}),
    };
  };
  const ensureCapacity = () => {
    maintain();
    if (fs.readdirSync(operations).length >= maxOperations) maintain(true);
    if (fs.readdirSync(operations).length >= maxOperations)
      throw new SourceFileError(
        "storage-pressure",
        "Unresolved source outcomes must be preserved before more files can be published.",
        507,
      );
  };
  const resolve = (
    id: string,
    filename?: string,
    expiresAt?: number,
  ): SourceFileOutcome => {
    let record = readOperation(id);
    if (!record) {
      ensureCapacity();
      record = {
        operationId: id,
        fingerprint: null,
        phase: "done",
        createdAt: Date.now(),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(filename ? { path: authorized(filename).requested } : {}),
        outcome: {
          operationId: id,
          status: "rejected",
          message:
            "The unrecorded source operation was fenced before it could publish.",
        },
      };
      saveOperation(record);
      return snapshotOutcome(record);
    }
    if (record.phase === "done") return snapshotOutcome(record);
    if (record.phase === "running") {
      cleanupStage(record);
      record.phase = "done";
      record.outcome = {
        operationId: id,
        status: "rejected",
        payloadHash: record.payloadHash,
        message:
          "The source operation stopped before it prepared a publication.",
      };
      saveOperation(record);
      return snapshotOutcome(record);
    }
    const current = record.path ? inspect(record.path) : null;
    const witness = record.witness;
    let held: fs.Stats | undefined;
    if (witness) {
      try {
        held = fs.statSync(witness.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (
      current?.availability === "available" &&
      witness &&
      held &&
      current.device === witness.device &&
      current.inode === witness.inode &&
      held.dev === witness.device &&
      held.ino === witness.inode &&
      digest(current.text ?? "") === record.payloadHash
    ) {
      syncExistingFile(current.path);
      record.phase = "done";
      record.outcome = {
        operationId: id,
        status: "committed",
        publishedVersion: record.preparedVersion,
        payloadHash: record.payloadHash,
      };
      saveOperation(record);
      cleanupStage(record);
    }
    return snapshotOutcome(record);
  };
  const publish = (request: SourceFileRequest): SourceFileOutcome => {
    const id = request.operationId as string;
    const filename = request.path as string;
    const { requested, resolved } = authorized(filename, true);
    const content = request.content as string;
    const payloadHash = digest(content);
    const fingerprint = digest(
      JSON.stringify([
        config.sourceId,
        requested,
        request.expectedVersion,
        payloadHash,
        request.createOnly === true,
      ]),
    );
    const prior = readOperation(id);
    if (prior) {
      if (prior.fingerprint !== null && prior.fingerprint !== fingerprint)
        throw new SourceFileError(
          "operation-reused",
          "The source operation identity was reused for different content or a different path.",
          409,
        );
      return snapshotOutcome(prior);
    }
    ensureCapacity();
    const record: StoredOperation = {
      operationId: id,
      fingerprint,
      path: requested,
      payloadHash,
      expectedVersion: request.expectedVersion,
      createOnly: request.createOnly === true,
      phase: "running",
      createdAt: Date.now(),
      ...(request.expiresAt ? { expiresAt: request.expiresAt } : {}),
    };
    saveOperation(record);
    const current = inspect(requested);
    const reject = (message: string) => {
      record.phase = "done";
      record.outcome = {
        operationId: id,
        status: "rejected",
        payloadHash,
        message,
      };
      saveOperation(record);
      return snapshotOutcome(record);
    };
    if (request.expiresAt !== undefined && request.expiresAt <= Date.now())
      return reject("The source publication expired before it was received.");
    if (
      current.availability === "unreadable" ||
      current.version !== request.expectedVersion ||
      (request.createOnly && current.exists)
    )
      return reject("The source file changed before publication.");
    const verify = () => {
      authorized(requested, true);
      if (inspect(requested).version !== current.version)
        throw new FileChangedError();
    };
    const prepare = (identity: {
      device: number;
      inode: number;
      stagedPath: string;
    }) => {
      const witnessPath = path.join(
        path.dirname(resolved),
        `.roughdraft-source-${digest(`${config.sourceId}:${id}`).slice(0, 32)}.witness`,
      );
      record.phase = "prepared";
      record.preparedVersion = version(
        config.sourceId,
        resolved,
        fs.statSync(identity.stagedPath),
        Buffer.from(content),
      );
      record.witness = {
        path: witnessPath,
        device: identity.device,
        inode: identity.inode,
        stagedPath: identity.stagedPath,
      };
      saveOperation(record);
      fs.linkSync(identity.stagedPath, witnessPath);
      syncDirectory(path.dirname(witnessPath));
    };
    try {
      if (!current.exists) {
        const stagedPath = path.join(
          path.dirname(resolved),
          `.roughdraft-source-${crypto.randomUUID()}.tmp`,
        );
        record.stagePath = stagedPath;
        saveOperation(record);
        const descriptor = fs.openSync(stagedPath, "wx", 0o600);
        try {
          fs.writeFileSync(descriptor, content);
          fs.fsyncSync(descriptor);
        } finally {
          fs.closeSync(descriptor);
        }
        try {
          const stat = fs.statSync(stagedPath);
          prepare({ device: stat.dev, inode: stat.ino, stagedPath });
          verify();
          fs.linkSync(stagedPath, resolved);
          syncDirectory(path.dirname(resolved));
        } finally {
          fs.unlinkSync(stagedPath);
        }
      } else
        atomicWrite(requested, content, {
          onStagingPath: (stagedPath) => {
            record.stagePath = stagedPath;
            saveOperation(record);
          },
          beforePublish: verify,
          onPrepared: prepare,
        });
      record.phase = "done";
      record.outcome = {
        operationId: id,
        status: "committed",
        payloadHash,
        publishedVersion: record.preparedVersion,
      };
      saveOperation(record);
      log("publication.committed", {
        sourceId: config.sourceId,
        operationId: id,
      });
      return snapshotOutcome(record);
    } catch (error) {
      if (
        error instanceof FileChangedError ||
        (error as NodeJS.ErrnoException).code === "EEXIST"
      )
        return reject("The source file changed before publication.");
      if (record.phase === "running")
        return reject("The source file could not be prepared for writing.");
      log(
        "publication.indeterminate",
        {
          sourceId: config.sourceId,
          operationId: id,
          message:
            error instanceof Error
              ? error.message
              : "Source publication failed",
        },
        "warn",
      );
      return {
        operationId: id,
        status: "indeterminate",
        payloadHash,
        snapshot: inspect(requested),
        message:
          "The source publication requires recovery before another write.",
      };
    }
  };
  const dispatch = (request: SourceFileRequest): SourceFileResult => {
    if (
      !request ||
      typeof request.requestId !== "string" ||
      request.requestId.length > 160 ||
      request.sourceId !== config.sourceId
    )
      throw new SourceFileError(
        "source-mismatch",
        "The request does not identify this source.",
        409,
      );
    if (
      ["publish", "status", "resolve", "ack"].includes(request.method) &&
      (typeof request.operationId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,160}$/.test(request.operationId))
    )
      throw new SourceFileError(
        "invalid-operation",
        "A valid source operation identity is required.",
      );
    switch (request.method) {
      case "identity":
        return {
          protocol: SOURCE_FILE_PROTOCOL,
          sourceId: config.sourceId,
          epoch,
        } satisfies SourceFileIdentity;
      case "inspect":
        if (typeof request.path !== "string")
          throw new SourceFileError(
            "invalid-path",
            "A source path is required.",
          );
        return inspect(request.path);
      case "read": {
        if (typeof request.path !== "string")
          throw new SourceFileError(
            "invalid-path",
            "A source path is required.",
          );
        let contentBase64: string | null = null;
        const snapshot = inspect(request.path, true, (bytes) => {
          contentBase64 = bytes.toString("base64");
        });
        return { snapshot, contentBase64 };
      }
      case "publish": {
        if (
          typeof request.path !== "string" ||
          typeof request.content !== "string" ||
          (request.expectedVersion !== null &&
            typeof request.expectedVersion !== "string") ||
          (request.expiresAt !== undefined &&
            !Number.isFinite(request.expiresAt))
        )
          throw new SourceFileError(
            "invalid-publication",
            "A source path, content and inspected version are required.",
          );
        return publish(request);
      }
      case "status": {
        const record = readOperation(request.operationId as string);
        return record
          ? snapshotOutcome(record)
          : {
              operationId: request.operationId as string,
              status: "not-received",
            };
      }
      case "resolve":
        return resolve(
          request.operationId as string,
          request.path,
          request.expiresAt,
        );
      case "ack": {
        const record = readOperation(request.operationId as string);
        if (!record)
          return {
            operationId: request.operationId as string,
            status: "not-received",
          };
        if (record.phase === "done") {
          cleanupStage(record);
          cleanupWitness(record);
          record.acknowledgedAt = Date.now();
          saveOperation(record);
        }
        return snapshotOutcome(record);
      }
      default:
        throw new SourceFileError(
          "unsupported-method",
          "This source operation is not supported.",
        );
    }
  };
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const existing = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSocket())
      throw new SourceFileError(
        "socket-exists",
        "The configured socket path is not a socket.",
        409,
      );
    const alive = await new Promise<boolean>((accept) => {
      const probe = net.createConnection(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        accept(true);
      });
      probe.once("error", (error: NodeJS.ErrnoException) =>
        accept(error.code !== "ECONNREFUSED" && error.code !== "ENOENT"),
      );
      probe.setTimeout(1000, () => {
        probe.destroy();
        accept(true);
      });
    });
    if (alive)
      throw new SourceFileError(
        "source-running",
        "A source service is already using this socket.",
        409,
      );
    fs.unlinkSync(socketPath);
  }
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    if (sockets.size >= 64) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let buffer = "";
    let received = false;
    socket.setEncoding("utf8");
    socket.setTimeout(config.requestTimeoutMs ?? 10_000, () =>
      socket.destroy(),
    );
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      if (received) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > maxRequestBytes) {
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      received = true;
      let requestId = "invalid";
      let response: SourceFileResponse;
      try {
        const request = JSON.parse(
          buffer.slice(0, newline),
        ) as SourceFileRequest;
        if (typeof request.requestId === "string")
          requestId = request.requestId;
        response = {
          requestId,
          sourceId: config.sourceId,
          epoch,
          ok: true,
          result: dispatch(request),
        };
      } catch (error) {
        const sourceError =
          error instanceof SourceFileError
            ? error
            : new SourceFileError(
                "source-failed",
                "The source operation could not be completed.",
                500,
              );
        log(
          "request.rejected",
          { sourceId: config.sourceId, code: sourceError.code },
          "warn",
        );
        response = {
          requestId,
          sourceId: config.sourceId,
          epoch,
          ok: false,
          error: {
            code: sourceError.code,
            message: sourceError.message,
            status: sourceError.status,
          },
        };
      }
      socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  await new Promise<void>((accept, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      accept();
    });
  });
  fs.chmodSync(socketPath, 0o600);
  const socketIdentity = fs.statSync(socketPath);
  let closed = false;
  return {
    sourceId: config.sourceId,
    socketPath,
    epoch,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((accept, reject) =>
        server.close((error) => (error ? reject(error) : accept())),
      );
      const current = fs.lstatSync(socketPath, { throwIfNoEntry: false });
      if (
        current?.dev === socketIdentity.dev &&
        current.ino === socketIdentity.ino
      )
        fs.unlinkSync(socketPath);
    },
  };
}
