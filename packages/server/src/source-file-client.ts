import crypto from "node:crypto";
import net from "node:net";
import type {
  SourceFileRequest,
  SourceFileResponse,
  SourceFileResult,
} from "./source-file-protocol.js";

export interface SourceFileConnection {
  sourceId: string;
  socketPath: string;
}
export interface SourceFileClientOptions {
  timeoutMs?: number;
  maxMessageBytes?: number;
  maxConcurrentRequests?: number;
}
export class SourceFileRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly indeterminate: boolean;
  readonly transport: boolean;
  constructor(
    message: string,
    options: {
      code?: string;
      status?: number;
      indeterminate?: boolean;
      transport?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "SourceFileRequestError";
    this.code = options.code ?? "SOURCE_UNAVAILABLE";
    this.status = options.status ?? 503;
    this.indeterminate = options.indeterminate ?? false;
    this.transport = options.transport ?? true;
  }
}
export interface SourceFileReply<T extends SourceFileResult> {
  sourceId: string;
  epoch: string;
  result: T;
}

/** One bounded asynchronous socket request; the caller owns save recovery. */
export class SourceFileClient {
  private readonly timeoutMs: number;
  private readonly maxMessageBytes: number;
  private readonly active = new Set<net.Socket>();
  private readonly maxConcurrentRequests: number;
  private stopped = false;

  constructor(
    readonly connection: SourceFileConnection,
    options: SourceFileClientOptions = {},
  ) {
    this.timeoutMs = Math.max(1, Math.min(30000, options.timeoutMs ?? 3000));
    this.maxConcurrentRequests = Math.max(
      1,
      options.maxConcurrentRequests ?? 4,
    );
    this.maxMessageBytes = Math.max(
      1024,
      options.maxMessageBytes ?? 8 * 1024 * 1024,
    );
    if (!connection.sourceId || !connection.socketPath)
      throw new Error("A file source needs an identity and socket path");
  }

  request<T extends SourceFileResult = SourceFileResult>(
    request: Omit<SourceFileRequest, "requestId" | "sourceId">,
  ): Promise<SourceFileReply<T>> {
    if (this.stopped)
      return Promise.reject(
        new SourceFileRequestError("The file source client is stopped.", {
          code: "SOURCE_STOPPED",
        }),
      );
    if (this.active.size >= this.maxConcurrentRequests)
      return Promise.reject(
        new SourceFileRequestError(
          "The file source is busy. Retry the update shortly.",
          { code: "SOURCE_BUSY", status: 429, transport: false },
        ),
      );
    const body: SourceFileRequest = {
      ...request,
      requestId: crypto.randomUUID(),
      sourceId: this.connection.sourceId,
    };
    const encoded = `${JSON.stringify(body)}\n`;
    if (Buffer.byteLength(encoded) > this.maxMessageBytes)
      return Promise.reject(
        new SourceFileRequestError(
          "The file request exceeds the source message limit.",
          { code: "SOURCE_MESSAGE_LIMIT", status: 413, transport: false },
        ),
      );
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      this.active.add(socket);
      let complete = false;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const finish = (error?: Error, reply?: SourceFileReply<T>) => {
        if (complete) return;
        complete = true;
        clearTimeout(timer);
        this.active.delete(socket);
        socket.destroy();
        if (error) reject(error);
        else if (reply) resolve(reply);
      };
      const fail = (message: string, code = "SOURCE_UNAVAILABLE") =>
        finish(
          new SourceFileRequestError(message, {
            code,
            indeterminate: request.method === "publish",
          }),
        );
      const timer = setTimeout(
        () =>
          fail(
            "The file source request timed out. File saving is paused.",
            "SOURCE_TIMEOUT",
          ),
        this.timeoutMs,
      );
      timer.unref?.();
      socket.on("error", () =>
        fail("The file source is unavailable. File saving is paused."),
      );
      socket.on("close", () => {
        if (!complete)
          fail(
            this.stopped
              ? "The file source client is stopped."
              : "The file source disconnected before returning a result.",
            this.stopped ? "SOURCE_STOPPED" : "SOURCE_DISCONNECTED",
          );
      });
      socket.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > this.maxMessageBytes) {
          fail(
            "The file source response exceeds the message limit.",
            "SOURCE_MESSAGE_LIMIT",
          );
          return;
        }
        chunks.push(chunk);
        if (!chunk.includes(10)) return;
        try {
          const buffer = Buffer.concat(chunks);
          const newline = buffer.indexOf(10);
          const value = JSON.parse(
            buffer.subarray(0, newline).toString("utf8"),
          ) as SourceFileResponse;
          if (
            !value ||
            typeof value !== "object" ||
            value.requestId !== body.requestId ||
            value.sourceId !== this.connection.sourceId ||
            typeof value.epoch !== "string" ||
            !value.epoch ||
            typeof value.ok !== "boolean"
          )
            throw new Error("The file source response identity is invalid");
          if (!value.ok) {
            if (!value.error || typeof value.error.message !== "string")
              throw new Error("The file source error response is invalid");
            finish(
              new SourceFileRequestError(value.error.message, {
                code: value.error.code,
                status: value.error.status,
                transport: false,
                indeterminate: value.error.code === "INDETERMINATE",
              }),
            );
            return;
          }
          if (!value.result || typeof value.result !== "object")
            throw new Error("The file source result is invalid");
          finish(undefined, {
            sourceId: value.sourceId,
            epoch: value.epoch,
            result: value.result as T,
          });
        } catch (error) {
          fail(
            error instanceof Error
              ? error.message
              : "The file source response is invalid",
            "SOURCE_PROTOCOL_ERROR",
          );
        }
      });
      socket.connect(this.connection.socketPath, () => socket.write(encoded));
    });
  }

  stop(): void {
    this.stopped = true;
    for (const socket of this.active) socket.destroy();
    this.active.clear();
  }
}
