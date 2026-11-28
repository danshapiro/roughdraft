import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./index.js";

const temporaryRoot = fileURLToPath(
  new URL("../../../.test-tmp/", import.meta.url),
);
const original = "# Existing document\r\n\r\nKeep the original bytes.\r\n";
const diskDownload = Buffer.from(
  '\uFEFF# Outside edit\r\n\r\nKeep {~~disk original~>disk suggestion~~}{#s1}.\r\n\r\n{>>Inline feedback stays in this file.<<}{#c1}\r\n\r\n---\r\ncomments:\r\n  c1:\r\n    by: user\r\n    at: "2026-11-28T12:00:00.000Z"\r\nsuggestions:\r\n  s1:\r\n    by: user\r\n    at: "2026-11-28T12:00:00.000Z"\r\n',
);

function binaryResponse(
  response: IncomingMessage,
  done: (error: Error | null, body: Buffer) => void,
) {
  const chunks: Buffer[] = [];
  response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  response.on("end", () => done(null, Buffer.concat(chunks)));
  response.on("error", (error) => done(error, Buffer.alloc(0)));
}

describe("named documents and current file downloads", () => {
  let root: string;
  let target: string;
  let candidate: string;
  let comparisonsDir: string;
  let host: ReturnType<typeof createApp>;
  const api = () => request(host.app);
  const reviewFiles = () =>
    fs.existsSync(comparisonsDir)
      ? fs
          .readdirSync(comparisonsDir)
          .filter((name) => /^[a-f0-9-]{36}\.json$/.test(name))
      : [];
  const record = (id: string) => path.join(comparisonsDir, `${id}.json`);
  const open = (fields: Record<string, unknown> = {}) =>
    api()
      .post("/api/comparisons/document")
      .send({ targetPath: target, ...fields });

  beforeEach(() => {
    fs.mkdirSync(temporaryRoot, { recursive: true });
    root = fs.mkdtempSync(path.join(temporaryRoot, "workflow-files-"));
    target = path.join(root, "Original.md");
    candidate = path.join(root, "Candidate.md");
    comparisonsDir = path.join(root, "comparisons");
    fs.writeFileSync(target, original);
    fs.writeFileSync(candidate, "# Candidate\n\nA proposed version.\n");
    host = createApp({
      homeDir: root,
      comparisonsDir,
      staticDirPath: root,
    });
  });

  afterEach(() => {
    host.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("rejects document creation without a filename without creating a review or Markdown document", async () => {
    const documents = () =>
      fs.readdirSync(root).filter((name) => path.extname(name) === ".md");
    const files = documents();
    const response = await api()
      .post("/api/comparisons/document")
      .send({ autosave: "none" });

    expect(response.status).toBe(400);
    expect(reviewFiles()).toEqual([]);
    expect(documents()).toEqual(files);
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("creates an empty named Markdown file and binds its review to that source and destination", async () => {
    const filename = path.join(root, "New document.md");
    const response = await open({
      targetPath: filename,
      create: true,
      autosave: filename,
    });

    expect(response.status).toBe(201);
    expect(fs.readFileSync(filename)).toEqual(Buffer.alloc(0));
    expect(response.body).toMatchObject({
      mode: "document",
      editor: "unified",
      targetPath: filename,
      destinationPath: filename,
      liveSourcePath: filename,
      autosave: filename,
      savedText: "",
    });
    expect(
      (await api().get(`/api/comparisons/${response.body.id}`)).body,
    ).toMatchObject({
      id: response.body.id,
      targetPath: filename,
      destinationPath: filename,
    });
    expect(reviewFiles()).toEqual([`${response.body.id}.json`]);
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("refuses create:true for an existing file and preserves its exact bytes", async () => {
    fs.writeFileSync(target, diskDownload);
    const inode = fs.statSync(target).ino;
    const response = await open({ create: true, autosave: target });

    expect(response.status).toBe(409);
    expect(fs.readFileSync(target)).toEqual(diskDownload);
    expect(fs.statSync(target).ino).toBe(inode);
    expect(reviewFiles()).toEqual([]);
  });

  it("refuses to recreate a deleted file that still belongs to an indexed review", async () => {
    const opened = await open({ autosave: target });
    expect(opened.status).toBe(201);
    const stored = fs.readFileSync(record(opened.body.id));
    fs.unlinkSync(target);

    const response = await open({ create: true, autosave: target });

    expect(response.status).toBe(409);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(record(opened.body.id))).toEqual(stored);
    expect(reviewFiles()).toEqual([`${opened.body.id}.json`]);
  });

  it("opens an existing annotated file without rewriting it", async () => {
    fs.writeFileSync(target, diskDownload);
    const before = fs.statSync(target);
    const response = await open({ autosave: target });

    expect(response.status).toBe(201);
    expect(fs.readFileSync(target)).toEqual(diskDownload);
    expect(fs.statSync(target).ino).toBe(before.ino);
    expect(fs.statSync(target).mtimeMs).toBe(before.mtimeMs);
  });

  it("returns 404 for a missing source unless creation is explicitly requested", async () => {
    const filename = path.join(root, "Missing.md");
    const response = await open({ targetPath: filename, autosave: filename });

    expect(response.status).toBe(404);
    expect(fs.existsSync(filename)).toBe(false);
    expect(reviewFiles()).toEqual([]);
  });

  it.each([
    "proposal",
    "applied",
  ] as const)("binds a modern %s to its target without rewriting the file on open", async (mode) => {
    const bytes = fs.readFileSync(target);
    const stat = fs.statSync(target);
    const response = await api()
      .post("/api/comparisons")
      .send({
        mode,
        editor: "unified",
        targetPath: target,
        ...(mode === "proposal"
          ? { afterPath: candidate }
          : { beforePath: candidate }),
      });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      autosave: target,
      destinationPath: target,
      savedPath: target,
      savedText: original,
      baseVersion: mode === "proposal" ? "old" : "new",
    });
    expect(fs.readFileSync(target)).toEqual(bytes);
    expect(fs.statSync(target).ino).toBe(stat.ino);
    expect(fs.statSync(target).mtimeMs).toBe(stat.mtimeMs);
  });

  it.each([
    "none",
    "other",
  ])("refuses a new document whose autosave destination is %s", async (destination) => {
    const filename = path.join(root, "New.md");
    const other = path.join(root, "Other.md");
    const response = await open({
      targetPath: filename,
      create: true,
      autosave: destination === "none" ? "none" : other,
    });
    expect(response.status).toBe(400);
    expect(fs.existsSync(filename)).toBe(false);
    expect(fs.existsSync(other)).toBe(false);
    expect(reviewFiles()).toEqual([]);
  });

  async function persistUnwrittenDraft(id: string, revision: number) {
    const draft = await api()
      .post(`/api/comparisons/${id}/draft`)
      .send({
        revision,
        markdown:
          "# Saved review draft\n\nThis is not the current disk file.\n",
        cleanMarkdown:
          "# Saved review draft\n\nThis is not the current disk file.\n",
        decisions: {},
        reviewComments: [
          {
            id: "saved-review-comment",
            changeId: "document",
            scope: "document",
            content: "Preserve this sidecar comment during download.",
            createdAt: "2026-11-28T12:00:00.000Z",
          },
        ],
      });
    expect(draft.status).toBe(200);
    expect(draft.body.reviewComments).toHaveLength(1);
    return draft.body;
  }

  async function downloadWithoutMutatingReview(id: string, filename: string) {
    fs.writeFileSync(filename, diskDownload);
    const stored = fs.readFileSync(record(id));
    const stat = fs.statSync(filename);
    const response = await api()
      .get(`/api/comparisons/${id}/file`)
      .buffer(true)
      .parse(binaryResponse);

    expect(response.status).toBe(200);
    expect(response.body).toEqual(diskDownload);
    expect(fs.readFileSync(filename)).toEqual(diskDownload);
    expect(fs.statSync(filename).ino).toBe(stat.ino);
    expect(fs.statSync(filename).mtimeMs).toBe(stat.mtimeMs);
    expect(fs.readFileSync(record(id))).toEqual(stored);
    const savedReview = JSON.parse(stored.toString("utf8"));
    expect(savedReview.draft.markdown).toContain("Saved review draft");
    expect(savedReview.reviewComments[0].content).toBe(
      "Preserve this sidecar comment during download.",
    );
  }

  it("downloads current bound destination bytes instead of either comparison input or the saved draft", async () => {
    const destination = path.join(root, "Reviewed copy.md");
    const created = await api().post("/api/comparisons").send({
      mode: "compare",
      editor: "unified",
      beforePath: target,
      afterPath: candidate,
      autosave: destination,
    });
    expect(created.status).toBe(201);
    expect(created.body.destinationPath).toBe(destination);
    await persistUnwrittenDraft(created.body.id, created.body.revision);

    await downloadWithoutMutatingReview(created.body.id, destination);

    expect(fs.readFileSync(target, "utf8")).toBe(original);
    expect(fs.readFileSync(candidate, "utf8")).toBe(
      "# Candidate\n\nA proposed version.\n",
    );
  });

  it("downloads a unique proposal target when no destination is bound", async () => {
    const created = await api().post("/api/comparisons").send({
      mode: "proposal",
      editor: "unified",
      targetPath: target,
      afterPath: candidate,
      autosave: "none",
    });
    expect(created.status).toBe(201);
    expect(created.body.destinationPath).toBeNull();
    await persistUnwrittenDraft(created.body.id, created.body.revision);

    await downloadWithoutMutatingReview(created.body.id, target);
    expect(fs.readFileSync(candidate, "utf8")).toBe(
      "# Candidate\n\nA proposed version.\n",
    );
  });

  it("downloads an autosave-none document's current live source without saving its draft or comments", async () => {
    const created = await open({ autosave: "none" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      destinationPath: null,
      liveSourcePath: target,
      savedPath: target,
    });
    await persistUnwrittenDraft(created.body.id, created.body.revision);

    await downloadWithoutMutatingReview(created.body.id, target);
  });

  it("returns 404 after the bound file is deleted instead of downloading a comparison input", async () => {
    const destination = path.join(root, "Deleted destination.md");
    const created = await api().post("/api/comparisons").send({
      mode: "compare",
      editor: "unified",
      beforePath: target,
      afterPath: candidate,
      autosave: destination,
    });
    expect(created.status).toBe(201);
    const stored = fs.readFileSync(record(created.body.id));
    fs.unlinkSync(destination);

    const response = await api().get(
      `/api/comparisons/${created.body.id}/file`,
    );

    expect(response.status).toBe(404);
    expect(fs.existsSync(destination)).toBe(false);
    expect(fs.readFileSync(record(created.body.id))).toEqual(stored);
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("requires a bound or unique source file instead of choosing a pure comparison's before or after input", async () => {
    const created = await api().post("/api/comparisons").send({
      mode: "compare",
      editor: "unified",
      beforePath: target,
      afterPath: candidate,
      autosave: "none",
    });
    expect(created.status).toBe(201);
    const stored = fs.readFileSync(record(created.body.id));

    const response = await api().get(
      `/api/comparisons/${created.body.id}/file`,
    );

    expect(response.status).toBe(409);
    expect(response.body.error).toMatch(/file|destination|source/i);
    expect(fs.readFileSync(record(created.body.id))).toEqual(stored);
    expect(fs.readFileSync(target, "utf8")).toBe(original);
    expect(fs.readFileSync(candidate, "utf8")).toBe(
      "# Candidate\n\nA proposed version.\n",
    );
  });
});
