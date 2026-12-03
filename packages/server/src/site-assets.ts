import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { logServerEvent } from "./diagnostics.js";

function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function existingFile(
  root: string,
  filename: string,
  beforeAccess?: (filename: string) => void,
): string | null {
  if (!contains(root, filename)) return null;
  beforeAccess?.(root);
  beforeAccess?.(filename);
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(filename);
  } catch {
    return null;
  }
  beforeAccess?.(realRoot);
  beforeAccess?.(realFile);
  try {
    return contains(realRoot, realFile) && fs.statSync(realFile).isFile()
      ? realFile
      : null;
  } catch {
    return null;
  }
}

interface SiteConfig {
  root: string;
  prefix: string;
  directories: string[];
}

/** Recognize an explicit Hugo site without walking beyond its checkout or mount. */
export class SiteAssetResolver {
  constructor(private readonly beforeAccess?: (filename: string) => void) {}
  private configs = new Map<
    string,
    { signature: string; value: SiteConfig | null }
  >();

  private config(directory: string): SiteConfig | null | undefined {
    for (const filename of ["hugo.toml", "hugo.json"]) {
      const full = path.join(directory, filename);
      this.beforeAccess?.(full);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (
        !existingFile(directory, full, this.beforeAccess) ||
        stat.size > 256 * 1024
      )
        return null;
      const signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      const cached = this.configs.get(full);
      if (cached?.signature === signature) return cached.value;
      let value: SiteConfig | null = null;
      try {
        const source = fs.readFileSync(full, "utf8");
        const parsed = filename.endsWith(".toml")
          ? parseToml(source)
          : JSON.parse(source);
        const base = parsed.baseURL ?? parsed.baseurl ?? "/";
        if (typeof base !== "string") throw new Error("INVALID_BASE_URL");
        const url = new URL(base, "https://site.invalid/");
        if (
          !["https:", "http:"].includes(url.protocol) ||
          url.search ||
          url.hash
        )
          throw new Error("INVALID_BASE_URL");
        const prefix = decodeURIComponent(url.pathname).replace(/\/*$/, "/");
        const configured = parsed.staticDir ?? parsed.staticdir ?? "static";
        const directories =
          typeof configured === "string" ? [configured] : configured;
        if (
          !Array.isArray(directories) ||
          directories.some((item) => typeof item !== "string" || !item)
        )
          throw new Error("INVALID_STATIC_DIRECTORY");
        value = { root: directory, prefix, directories };
      } catch {
        logServerEvent(
          "assets",
          "site-config-unavailable",
          { config: filename },
          "warn",
        );
        console.warn(
          JSON.stringify({
            severity: "warn",
            component: "assets",
            event: "site-config-unavailable",
            config: filename,
          }),
        );
      }
      this.configs.set(full, { signature, value });
      while (this.configs.size > 32)
        this.configs.delete(this.configs.keys().next().value as string);
      return value;
    }
    return undefined;
  }

  /** Undefined permits the ordinary file lookup; null means a site URL failed. */
  resolve(
    projectDir: string,
    source: string,
    assetRoot?: string,
  ): string | null | undefined {
    if (!source.startsWith("/") || source.startsWith("//")) return undefined;
    const boundary = assetRoot ? path.resolve(assetRoot) : null;
    if (boundary) {
      this.beforeAccess?.(boundary);
      this.beforeAccess?.(projectDir);
      let realBoundary: string;
      let realProject: string;
      try {
        realBoundary = fs.realpathSync(boundary);
        realProject = fs.realpathSync(projectDir);
      } catch {
        return null;
      }
      this.beforeAccess?.(realBoundary);
      this.beforeAccess?.(realProject);
      if (
        !contains(boundary, projectDir) ||
        !contains(realBoundary, realProject)
      )
        return null;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(source.split(/[?#]/, 1)[0]);
    } catch {
      return null;
    }
    // URL traversal must not be normalized into an unrelated static resource.
    if (
      pathname.includes("\\") ||
      pathname.split("/").some((part) => part === "." || part === "..")
    )
      return null;
    for (
      let directory = path.resolve(projectDir), depth = 0;
      depth < 64;
      depth++
    ) {
      const config = this.config(directory);
      if (config !== undefined) {
        if (!config || !pathname.startsWith(config.prefix)) return null;
        const relative = pathname.slice(config.prefix.length);
        if (!relative) return null;
        for (const entry of config.directories) {
          const staticRoot = path.resolve(config.root, entry);
          const allowedRoot = boundary ?? config.root;
          if (!contains(allowedRoot, staticRoot)) continue;
          const candidate = path.resolve(staticRoot, relative);
          const file = existingFile(allowedRoot, candidate, this.beforeAccess);
          if (file && existingFile(staticRoot, candidate, this.beforeAccess)) {
            logServerEvent("assets", "site-asset-resolved", {
              config: "hugo",
              sitePrefix: config.prefix,
            });
            return file;
          }
        }
        return null;
      }
      if (directory === boundary) return undefined;
      const gitDirectory = path.join(directory, ".git");
      this.beforeAccess?.(gitDirectory);
      if (fs.existsSync(gitDirectory)) return undefined;
      const parent = path.dirname(directory);
      if (parent === directory || (boundary && !contains(boundary, parent)))
        return undefined;
      directory = parent;
    }
    return null;
  }
}
