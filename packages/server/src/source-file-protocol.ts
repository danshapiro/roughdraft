export const SOURCE_FILE_PROTOCOL = 1;

export interface SourceFileGrant {
  path: string;
  kind: "file" | "directory";
  writable?: boolean;
}

export interface SourceFileSnapshot {
  path: string;
  resolvedPath: string | null;
  text: string | null;
  version: string | null;
  mode: number | null;
  device: number | null;
  inode: number | null;
  exists: boolean;
  availability: "available" | "missing" | "unreadable";
  message?: string;
}

export interface SourceFileOutcome {
  operationId: string;
  status: "committed" | "rejected" | "indeterminate" | "not-received";
  snapshot?: SourceFileSnapshot;
  /** The committed publication's version; snapshot may contain a newer outside edit. */
  publishedVersion?: string;
  payloadHash?: string;
  message?: string;
  acknowledged?: boolean;
}

export interface SourceFileContent {
  snapshot: SourceFileSnapshot;
  contentBase64: string | null;
}

export interface SourceFileRequest {
  requestId: string;
  sourceId: string;
  method:
    | "identity"
    | "inspect"
    | "read"
    | "publish"
    | "status"
    | "resolve"
    | "ack";
  path?: string;
  operationId?: string;
  expectedVersion?: string | null;
  content?: string;
  createOnly?: boolean;
  /** Reject delayed publications after this deadline, including after outcome pruning. */
  expiresAt?: number;
}

export interface SourceFileIdentity {
  protocol: typeof SOURCE_FILE_PROTOCOL;
  sourceId: string;
  epoch: string;
}

export type SourceFileResult =
  | SourceFileIdentity
  | SourceFileSnapshot
  | SourceFileContent
  | SourceFileOutcome;

export type SourceFileResponse = {
  requestId: string;
  sourceId: string;
  epoch: string;
} & (
  | { ok: true; result: SourceFileResult }
  | { ok: false; error: { code: string; message: string; status: number } }
);
