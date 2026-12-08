import {
  getParentDirectory,
  getPathLeaf,
  isAbsoluteFilesystemPath,
} from "./app-navigation";
import { browserPath } from "./browser-base-path";
import {
  type BackendInfo,
  type MarkdownFileChangeEvent,
  MarkdownFileConflictError,
  type Page,
  type StorageBackend,
  type StoredAsset,
} from "./storage";

export class ApiBackend implements StorageBackend {
  info: BackendInfo;
  canManageProjects = true;

  constructor(info: BackendInfo) {
    this.info = info;
  }

  private updateProjectInfo(projectPath?: string): void {
    this.info = {
      ...this.info,
      detail: projectPath || "Markdown file on disk",
      projectPath,
    };
  }

  private buildUrl(route: string, params?: Record<string, string>): string {
    const url = new URL(browserPath(route), window.location.origin);
    const projectPath = this.info.projectPath?.trim();

    if (projectPath) {
      url.searchParams.set("projectPath", projectPath);
    }

    Object.entries(params ?? {}).forEach(([key, value]) => {
      url.searchParams.set(key, value);
    });

    return `${url.pathname}${url.search}`;
  }

  async getMarkdownFile(relativePath: string): Promise<Page> {
    const res = await fetch(
      this.buildUrl("/api/markdown-file", {
        path: relativePath,
      }),
    );
    if (!res.ok) {
      throw new Error(
        `Failed to get markdown file ${relativePath}: ${res.status}`,
      );
    }
    return res.json();
  }

  async getMarkdownFileAtPath(absolutePath: string): Promise<Page> {
    const projectPath = isAbsoluteFilesystemPath(absolutePath)
      ? getParentDirectory(absolutePath)
      : undefined;
    if (projectPath) {
      const reader = new ApiBackend({
        ...this.info,
        projectPath,
      });
      return reader.getMarkdownFile(getPathLeaf(absolutePath) ?? absolutePath);
    }
    const normalized = absolutePath.replace(/\\/g, "/");
    const split = normalized.lastIndexOf("/");
    if (split < 0) return this.getMarkdownFile(normalized);
    const reader = new ApiBackend({
      ...this.info,
      projectPath: normalized.slice(0, split) || "/",
    });
    return reader.getMarkdownFile(normalized.slice(split + 1));
  }

  async saveMarkdownFile(
    relativePath: string,
    content: string,
    expectedVersion?: string,
  ): Promise<Page> {
    const res = await fetch(
      this.buildUrl("/api/markdown-file", { path: relativePath }),
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content,
          expectedVersion,
          projectPath: this.info.projectPath,
        }),
      },
    );
    if (res.status === 409) {
      const payload = (await res.json()) as { current?: Page };
      if (payload.current) {
        throw new MarkdownFileConflictError(payload.current);
      }
    }
    if (!res.ok) {
      throw new Error(
        `Failed to save markdown file ${relativePath}: ${res.status}`,
      );
    }
    return res.json();
  }

  watchMarkdownFile(
    relativePath: string,
    onChange: (event: MarkdownFileChangeEvent) => void,
  ): () => void {
    const source = new EventSource(
      this.buildUrl("/api/markdown-file/events", { path: relativePath }),
    );

    source.addEventListener("change", (event) => {
      try {
        onChange(JSON.parse((event as MessageEvent<string>).data));
      } catch (error) {
        console.error("Failed to read markdown file change event:", error);
      }
    });

    source.onerror = (error) => {
      console.error("Markdown file event stream failed:", error);
    };

    return () => {
      source.close();
    };
  }

  async saveAsset(file: File): Promise<StoredAsset> {
    const buffer = await file.arrayBuffer();
    let binary = "";
    const bytes = new Uint8Array(buffer);
    for (let index = 0; index < bytes.length; index += 1) {
      const byte = bytes[index];
      if (byte === undefined) continue;
      binary += String.fromCharCode(byte);
    }

    const res = await fetch(this.buildUrl("/api/assets"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type || "application/octet-stream",
        dataBase64: btoa(binary),
        projectPath: this.info.projectPath,
      }),
    });

    if (!res.ok) throw new Error(`Failed to save asset: ${res.status}`);
    const asset = (await res.json()) as StoredAsset;
    return { ...asset, previewUrl: browserPath(asset.previewUrl) };
  }

  resolveFileUrl(path: string): string | null {
    // The server needs the leading slash to distinguish a site's public root
    // from a path relative to the Markdown document.
    return this.buildUrl("/api/files", { path: path.replace(/^\.\//, "") });
  }

  async openProject(path: string): Promise<void> {
    this.updateProjectInfo(path);
  }
}
