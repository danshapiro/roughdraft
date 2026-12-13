import { browserPath, browserRoutePath } from "./browser-base-path";

interface RequestedPathState {
  rawPath: string | null;
  projectPath: string | null;
  documentPath: string | null;
}

export type DocumentEditorViewMode = "rich-text" | "code";
export const ROUGHDRAFT_FLAVORED_MARKDOWN_PATH =
  "/roughdraft-flavored-markdown";
export const PREVIEW_PATH = "/preview";

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PREFIX = /^\\\\[^\\]+[\\/][^\\]+/;

function normalizePathSeparators(value: string) {
  return value.replace(/\\/g, "/");
}

/** True for POSIX, Windows drive, or UNC filesystem paths (not protocol URLs). */
export function isAbsoluteFilesystemPath(value?: string | null): boolean {
  const path = value?.trim();
  if (!path) return false;
  return (
    (path.startsWith("/") && !path.startsWith("//")) ||
    WINDOWS_DRIVE_PREFIX.test(path) ||
    WINDOWS_UNC_PREFIX.test(path)
  );
}

/** Return the parent directory of an absolute POSIX or Windows filesystem path. */
export function getParentDirectory(value?: string | null): string | undefined {
  const path = value?.trim();
  if (!path || !isAbsoluteFilesystemPath(path)) return undefined;

  const uncShare = path.match(/^(\\\\[^\\]+[\\/][^\\]+)(.*)$/);
  if (uncShare) {
    const shareRoot = uncShare[1] ?? path;
    const remainder = uncShare[2] ?? "";
    if (!remainder || /^[\\/]$/.test(remainder)) return shareRoot;
    const lastSep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return lastSep <= shareRoot.length ? shareRoot : path.slice(0, lastSep);
  }

  if (WINDOWS_DRIVE_PREFIX.test(path)) {
    const lastSep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return lastSep <= 2 ? path.slice(0, 3) : path.slice(0, lastSep);
  }

  return path.slice(0, path.lastIndexOf("/")) || "/";
}

export function isReservedAppPath(pathname: string) {
  const normalizedPathname = normalizePathSeparators(pathname);
  return [ROUGHDRAFT_FLAVORED_MARKDOWN_PATH, PREVIEW_PATH].includes(
    normalizedPathname,
  );
}

function getRawPathFromLocation(): string | null {
  const searchParams = new URLSearchParams(window.location.search);
  const queryPath = searchParams.get("path")?.trim();
  if (queryPath) return queryPath;

  const normalizedPathname = normalizePathSeparators(browserRoutePath());
  if (isReservedAppPath(normalizedPathname)) return null;

  if (normalizedPathname !== "/" && !normalizedPathname.startsWith("/api")) {
    const decodedPathname = decodeURIComponent(normalizedPathname);
    return decodedPathname.startsWith("/")
      ? decodedPathname
      : `/${decodedPathname}`;
  }

  return null;
}

export function getDocumentEditorViewModeFromLocation(
  fallbackMode: DocumentEditorViewMode,
): DocumentEditorViewMode {
  const searchParams = new URLSearchParams(window.location.search);
  const requestedMode = searchParams.get("editor");
  if (requestedMode === "rich-text" || requestedMode === "code") {
    return requestedMode;
  }
  return fallbackMode;
}

export function getRequestedPathState(): RequestedPathState {
  const rawPath = getRawPathFromLocation();
  if (!rawPath) {
    return { rawPath: null, projectPath: null, documentPath: null };
  }

  const normalizedPath = normalizePathSeparators(rawPath);
  if (!normalizedPath.toLowerCase().endsWith(".md")) {
    return { rawPath, projectPath: rawPath, documentPath: null };
  }

  const lastSlashIndex = Math.max(
    normalizedPath.lastIndexOf("/"),
    normalizedPath.lastIndexOf("\\"),
  );
  const projectPath =
    getParentDirectory(rawPath) ??
    (lastSlashIndex >= 0 ? rawPath.slice(0, lastSlashIndex) || "/" : ".");
  const documentPath = rawPath.slice(lastSlashIndex + 1);

  return { rawPath, projectPath, documentPath };
}

export function formatWorkspacePathForDisplay(path?: string | null) {
  const value = path?.trim();
  if (!value) return null;

  const normalizedPath = normalizePathSeparators(value);
  const collapsedHomePath = normalizedPath.replace(
    /^\/Users\/[^/]+(?=\/|$)/,
    "~",
  );
  return value.includes("\\")
    ? collapsedHomePath.replace(/\//g, "\\")
    : collapsedHomePath;
}

export function getPathLeaf(path?: string | null) {
  const value = path?.trim();
  if (!value) return null;

  const segments = value.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) || value;
}

export function joinPath(basePath: string, relativePath: string) {
  const separator = basePath.includes("\\") ? "\\" : "/";
  const normalizedBasePath = basePath.endsWith(separator)
    ? basePath.slice(0, -1)
    : basePath;

  return relativePath
    .split("/")
    .filter(Boolean)
    .reduce(
      (result, segment) => `${result}${separator}${segment}`,
      normalizedBasePath,
    );
}

function isExternalUrl(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//");
}

function linkedMarkdownPathParts(href: string) {
  const trimmedHref = href.trim();
  if (
    !trimmedHref ||
    isExternalUrl(trimmedHref) ||
    trimmedHref.startsWith("#")
  ) {
    return null;
  }

  const match = trimmedHref.match(/^([^?#]*)(?:\?[^#]*)?(#.*)?$/);
  const documentPath = match?.[1] ?? "";
  if (!documentPath.toLowerCase().endsWith(".md")) return null;

  return {
    documentPath,
    hash: match?.[2] ?? "",
  };
}

function fileUrlForAbsolutePath(absolutePath: string) {
  const normalizedPath = normalizePathSeparators(absolutePath);
  const url = new URL("file:///");
  // Filesystem names contain literal URL delimiters and percent characters.
  url.pathname = normalizedPath.split("/").map(encodeURIComponent).join("/");
  return url;
}

function decodeFileUrlPath(pathname: string) {
  return pathname.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    let result = "";
    for (let offset = 0; offset < encoded.length; ) {
      let consumed = 0;
      // A UTF-8 character uses at most four bytes. Decode valid fragments
      // independently so a literal %Ac cannot hide an adjacent space or é.
      for (
        let bytes = Math.min(4, (encoded.length - offset) / 3);
        bytes > 0;
        bytes -= 1
      ) {
        try {
          result += decodeURIComponent(
            encoded.slice(offset, offset + bytes * 3),
          );
          consumed = bytes * 3;
          break;
        } catch {
          // Try the shorter prefix; preserve an undecodable byte literally.
        }
      }
      result += consumed ? "" : encoded.slice(offset, offset + 3);
      offset += consumed || 3;
    }
    return result;
  });
}

export function buildLocationForLinkedMarkdownDocument({
  projectPath,
  currentDocumentPath,
  href,
  unified,
}: {
  projectPath?: string | null;
  currentDocumentPath?: string | null;
  href: string;
  unified?: boolean;
}): string | null {
  if (!projectPath || !currentDocumentPath) return null;

  const linkedPath = linkedMarkdownPathParts(href);
  if (!linkedPath) return null;

  const currentAbsolutePath = joinPath(projectPath, currentDocumentPath);
  const targetUrl = new URL(
    linkedPath.documentPath.replace(/%(?![\da-f]{2})/gi, "%25"),
    fileUrlForAbsolutePath(currentAbsolutePath),
  );
  const decodedPath = decodeFileUrlPath(targetUrl.pathname);
  const driveAwarePath = WINDOWS_DRIVE_PREFIX.test(projectPath)
    ? decodedPath.replace(/^\/([A-Za-z]:(?:\/|$))/, "$1")
    : decodedPath;
  const targetPath = projectPath.includes("\\")
    ? driveAwarePath.replace(/\//g, "\\")
    : driveAwarePath;
  const url = new URL(window.location.href);

  url.pathname = browserPath("/");
  url.search = "";
  url.searchParams.set("path", targetPath);
  if (unified) url.searchParams.set("editor", "unified");
  url.hash = linkedPath.hash;

  return `${url.pathname}${url.search}${url.hash}`;
}

function buildLocationForPath(path?: string | null) {
  const nextPath = path?.trim() || null;
  const url = new URL(window.location.href);

  if (nextPath) {
    if (!nextPath.startsWith("/") && !nextPath.includes("\\")) {
      url.pathname = browserPath(
        nextPath.startsWith("/") ? nextPath : `/${nextPath}`,
      );
      url.searchParams.delete("path");
    } else {
      url.pathname = browserPath("/");
      url.searchParams.set("path", nextPath);
    }
  } else {
    url.searchParams.delete("path");
    url.pathname = browserPath("/");
  }

  return `${url.pathname}${url.search}${url.hash}`;
}

export function buildLocationForDocumentEditorViewMode(
  mode: DocumentEditorViewMode,
) {
  const url = new URL(window.location.href);
  url.searchParams.set("editor", mode);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function syncRequestedPathInUrl(path?: string | null) {
  const nextLocation = buildLocationForPath(path);
  const currentLocation = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextLocation !== currentLocation) {
    window.history.replaceState(null, "", nextLocation);
  }
}
