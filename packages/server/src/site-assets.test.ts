import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index";

describe("static site assets", () => {
  let directory: string;
  let site: string;
  let documentDir: string;
  const applications: ReturnType<typeof createApp>[] = [];
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
    "base64",
  );
  beforeEach(() => {
    const temporary = path.resolve(".test-tmp");
    fs.mkdirSync(temporary, { recursive: true });
    directory = fs.mkdtempSync(path.join(temporary, "site-assets-"));
    site = path.join(directory, "site");
    documentDir = path.join(site, "content", "posts", "draft");
    fs.mkdirSync(documentDir, { recursive: true });
    fs.writeFileSync(path.join(site, ".git"), "gitdir: unused fixture\n");
    fs.writeFileSync(
      path.join(site, "hugo.toml"),
      'baseURL = "https://example.com/journal/"\n',
    );
    fs.mkdirSync(path.join(site, "static", "images"), { recursive: true });
    fs.writeFileSync(path.join(site, "static", "images", "chart.png"), png);
    fs.writeFileSync(
      path.join(documentDir, "index.md"),
      "![Chart](/journal/images/chart.png)\n",
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const app of applications.splice(0)) app.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  function app(assetRoot?: string) {
    const value = createApp({
      homeDir: path.join(directory, "home"),
      comparisonsDir: path.join(directory, "comparisons"),
      ...(assetRoot ? { assetRoot } : {}),
    });
    applications.push(value);
    return value.app;
  }
  it("serves a real Hugo static image relative to its configured site base, without changing Markdown", async () => {
    const markdown = fs.readFileSync(path.join(documentDir, "index.md"));
    const response = await request(app()).get("/api/files").query({
      projectPath: documentDir,
      path: "/journal/images/chart.png",
    });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("image/png");
    expect(response.body).toEqual(png);
    expect(fs.readFileSync(path.join(documentDir, "index.md"))).toEqual(
      markdown,
    );
  });
  it("keeps document-relative images local even when the site has a same-named asset", async () => {
    fs.mkdirSync(path.join(documentDir, "images"));
    fs.writeFileSync(
      path.join(documentDir, "images", "chart.png"),
      "Document image",
    );
    const response = await request(app()).get("/api/files").query({
      projectPath: documentDir,
      path: "./images/chart.png",
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(Buffer.from("Document image"));
  });
  it("uses a configured static directory and a root-mounted site", async () => {
    fs.writeFileSync(
      path.join(site, "hugo.toml"),
      "baseURL = 'https://example.com/'\nstaticDir = ['resources/public']\n",
    );
    fs.mkdirSync(path.join(site, "resources", "public"), { recursive: true });
    fs.writeFileSync(
      path.join(site, "resources", "public", "diagram.png"),
      png,
    );
    const response = await request(app()).get("/api/files").query({
      projectPath: documentDir,
      path: "/diagram.png",
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(png);
  });
  it("keeps configured document-root and symlink boundaries for static assets", async () => {
    const outside = path.join(directory, "outside.png");
    fs.writeFileSync(outside, png);
    fs.symlinkSync(outside, path.join(site, "static", "images", "escape.png"));
    for (const [assetRoot, assetPath] of [
      [documentDir, "/journal/images/chart.png"],
      [site, "/journal/images/escape.png"],
      [site, "/journal/../../outside.png"],
      [site, "/journal/%2e%2e/%2e%2e/outside.png"],
    ]) {
      const response = await request(app(assetRoot)).get("/api/files").query({
        projectPath: documentDir,
        path: assetPath,
      });
      expect(response.status).toBe(404);
    }
    const allowed = await request(app(site)).get("/api/files").query({
      projectPath: documentDir,
      path: "/journal/images/chart.png",
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual(png);
  });
  it("does not reinterpret a site-root URL as a document-relative image when the site prefix differs", async () => {
    fs.mkdirSync(path.join(documentDir, "other", "images"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(documentDir, "other", "images", "chart.png"),
      png,
    );
    const response = await request(app()).get("/api/files").query({
      projectPath: documentDir,
      path: "/other/images/chart.png",
    });
    expect(response.status).toBe(404);
  });
  it("reports malformed site configuration while still serving document-relative images", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(path.join(site, "hugo.toml"), "baseURL = [unclosed\n");
    fs.writeFileSync(path.join(documentDir, "local.png"), png);
    const application = app();
    const unavailable = await request(application).get("/api/files").query({
      projectPath: documentDir,
      path: "/journal/images/chart.png",
    });
    expect(unavailable.status).toBe(404);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"event":"site-config-unavailable"'),
    );
    const relative = await request(application).get("/api/files").query({
      projectPath: documentDir,
      path: "./local.png",
    });
    expect(relative.status).toBe(200);
    expect(relative.body).toEqual(png);
  });
  it("refuses a configured static directory that escapes the site through a symlink", async () => {
    const outside = path.join(directory, "outside-static");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "chart.png"), png);
    fs.symlinkSync(outside, path.join(site, "linked-static"));
    fs.writeFileSync(
      path.join(site, "hugo.toml"),
      "baseURL = '/journal/'\nstaticDir = 'linked-static'\n",
    );
    const response = await request(app()).get("/api/files").query({
      projectPath: documentDir,
      path: "/journal/chart.png",
    });
    expect(response.status).toBe(404);
  });
  it("reloads site configuration after an edit without restarting the review", async () => {
    const application = app();
    const before = await request(application).get("/api/files").query({
      projectPath: documentDir,
      path: "/journal/images/chart.png",
    });
    expect(before.status).toBe(200);
    fs.writeFileSync(
      path.join(site, "hugo.toml"),
      "baseURL = 'https://example.com/updated-journal/'\n",
    );
    const after = await request(application).get("/api/files").query({
      projectPath: documentDir,
      path: "/updated-journal/images/chart.png",
    });
    expect(after.status).toBe(200);
    expect(after.body).toEqual(png);
  });
  it("does not discover a site outside the current checkout", async () => {
    const nested = path.join(site, "nested-checkout");
    fs.mkdirSync(nested);
    fs.writeFileSync(
      path.join(nested, ".git"),
      "gitdir: unused nested fixture\n",
    );
    const response = await request(app()).get("/api/files").query({
      projectPath: nested,
      path: "/journal/images/chart.png",
    });
    expect(response.status).toBe(404);
  });
});
