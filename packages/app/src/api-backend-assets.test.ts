import { expect, test } from "vitest";
import { ApiBackend } from "./api-backend";

test("asset requests preserve whether Markdown uses a site-root or document-relative image", () => {
  const backend = new ApiBackend({
    kind: "local-files",
    label: "Files",
    detail: "/workspace/site/content/posts/draft/index.md",
    projectPath: "/workspace/site/content/posts/draft",
  });
  for (const original of [
    "/journal/images/chart.png",
    "./chart.png",
    "../chart.png",
  ]) {
    const resolved = new URL(
      backend.resolveFileUrl(original) ?? "",
      window.location.origin,
    );
    expect(resolved.pathname).toBe("/api/files");
    expect(resolved.searchParams.get("projectPath")).toBe(
      "/workspace/site/content/posts/draft",
    );
    expect(resolved.searchParams.get("path")).toBe(
      original.startsWith("./") ? original.slice(2) : original,
    );
  }
});
