import fs from "node:fs";
import path from "node:path";
import {
  type APIRequestContext,
  type Download,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { SyncState } from "@roughdraft/rfm";
import type { ComparisonReviewData } from "../src/comparison-types";
import {
  createMarkdownProject,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  writeProjectFile,
} from "./helpers";

const api = `http://127.0.0.1:${process.env.API_PORT ?? 4317}/api/comparisons`;
const headers = { Connection: "close" };
const keep = /^comment-rail-.*-action-accept$/;
const revert = /^comment-rail-.*-action-reject$/;

async function createReview(
  request: APIRequestContext,
  body: Record<string, unknown>,
) {
  const response = await request.post(api, {
    headers,
    data: { editor: "unified", handoff: "chat", ...body },
  });
  await expect(response).toBeOK();
  return (await response.json()) as ComparisonReviewData;
}
async function state(request: APIRequestContext, id: string) {
  const response = await request.get(`${api}/${id}/state`, { headers });
  await expect(response).toBeOK();
  return (await response.json()) as SyncState<ComparisonReviewData>;
}
function durableReview(value: SyncState<ComparisonReviewData>) {
  return {
    revision: value.revision,
    signature: value.signature,
    draft: value.draft,
    comments: value.review.reviewComments,
    baseVersion: value.review.baseVersion,
    autosave: value.review.autosave,
  };
}
async function chooseView(page: Page, view: "Original" | "Final") {
  await page.getByTestId("revision-view").click();
  await page
    .getByTestId(
      `revision-view-${view === "Original" ? "rejected" : "accepted"}`,
    )
    .click();
  await expect(page.getByTestId("revision-view")).toContainText(view);
}
async function openDownload(page: Page) {
  const button = page.getByTestId("revision-download");
  if (!(await button.isVisible()))
    await page.getByTestId("revision-more").click();
  await button.click();
  await expect(page.getByTestId("revision-download-dialog")).toBeVisible();
}
async function artifactBytes(artifact: Download) {
  try {
    const filename = await artifact.path();
    if (!filename) throw new Error("The selected download produced no file");
    return fs.readFileSync(filename);
  } finally {
    await artifact.delete();
  }
}
async function downloadChoice(page: Page, choice: "accepted" | "disk") {
  const [artifact] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId(`revision-download-${choice}`).click(),
  ]);
  return artifactBytes(artifact);
}
async function reachableDialog(page: Page, id: string) {
  const dialog = page.getByTestId(id);
  for (const button of await dialog.getByRole("button").all()) {
    await button.scrollIntoViewIfNeeded();
    const bounds = await button.boundingBox();
    if (!bounds) throw new Error("A dialog action has no visible bounds");
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.width).toBeGreaterThanOrEqual(44);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(
      page.viewportSize()?.width ?? 0,
    );
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(
      page.viewportSize()?.height ?? 0,
    );
  }
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(1);
}

test.describe("named files and explicit downloads", () => {
  let project: string;
  test.beforeEach(() => {
    project = createMarkdownProject("workflow-files");
  });
  test.afterEach(async ({ page }) => {
    await page.goto("about:blank");
    removeMarkdownProject(project);
  });

  test("New document requires a name, creates one empty file, autosaves and reloads without overwriting @smoke", async ({
    page,
  }) => {
    const filename = path.join(
      project,
      "A named document whose filename stays intact after unfolding.md",
    );
    const createRequests: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/comparisons/document"
      )
        createRequests.push(request.postData() ?? "");
    });
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto("/");
    await page.getByTestId("new-document").click();
    const field = page.getByTestId("new-document-filename");
    const create = page.getByTestId("new-document-create");
    await expect(create).toBeDisabled();
    await field.fill(`${project}/`);
    await expect(create).toBeDisabled();
    await field.fill(filename);
    await expect(create).toBeEnabled();
    expect(fs.existsSync(filename)).toBe(false);
    expect(createRequests).toEqual([]);
    await page.setViewportSize({ width: 360, height: 420 });
    await expect(field).toHaveValue(filename);
    await reachableDialog(page, "new-document-dialog");
    await page.setViewportSize({ width: 840, height: 780 });
    await expect(field).toHaveValue(filename);
    await reachableDialog(page, "new-document-dialog");
    const created = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/comparisons/document" &&
        response.request().method() === "POST",
    );
    await create.click();
    expect((await created).status()).toBe(201);
    await expect(page).toHaveURL(/[?&]comparison=/);
    await expect(richTextEditor(page)).toBeVisible();
    expect(fs.readFileSync(filename)).toEqual(Buffer.alloc(0));
    expect(createRequests).toHaveLength(1);
    expect(JSON.parse(createRequests[0])).toEqual({
      targetPath: filename,
      create: true,
      autosave: filename,
    });
    await richTextEditor(page).click();
    await page.keyboard.type("Named document text.");
    await expect
      .poll(() => fs.readFileSync(filename, "utf8"))
      .toBe("Named document text.\n");
    await page.reload();
    await expect(richTextEditor(page)).toContainText("Named document text.");
    await page.setViewportSize({ width: 360, height: 740 });
    await expect(richTextEditor(page)).toContainText("Named document text.");
    expect(fs.readFileSync(filename, "utf8")).toBe("Named document text.\n");

    await page.goto("/");
    await page.getByTestId("new-document").click();
    await page.getByTestId("new-document-filename").fill(filename);
    await page.getByTestId("new-document-create").click();
    await expect(
      page.getByTestId("new-document-dialog").getByRole("alert"),
    ).toContainText("already exists");
    await expect(page.getByTestId("new-document-filename")).toHaveValue(
      filename,
    );
    expect(fs.readFileSync(filename, "utf8")).toBe("Named document text.\n");
  });

  test("Download prompts before an artifact and separates accepted revisions from fresh exact disk bytes in every preview @smoke", async ({
    page,
    request,
  }) => {
    const raw = Buffer.from(
      "\uFEFF# Review\r\n\r\nPalette: red.\r\n\r\nDisk version 1 has {++pending disk markup++}{#disk1}.\r\n",
    );
    const filename = writeProjectFile(project, "disk.md", raw);
    const proposed =
      "# Review\n\nPalette: blue.\n\nUse {~~ordinary~>native~~}{#s1} wording. {==Read this==}{>>Review comment<<}{#c1}\n";
    const afterPath = writeProjectFile(project, "proposed.md", proposed);
    const opened = await createReview(request, {
      mode: "proposal",
      targetPath: filename,
      afterPath,
      autosave: "none",
    });
    await page.goto(`/?comparison=${opened.id}`);
    await expect(page.getByTestId("revision-view")).toContainText("Changes");
    const editor = richTextEditor(page);
    await expect(
      editor
        .locator(".critic-change-substitution-old")
        .filter({ hasText: /^red$/ }),
    ).toHaveText("red");
    await expect(
      editor
        .locator(".critic-change-substitution-new")
        .filter({ hasText: /^blue$/ }),
    ).toHaveText("blue");
    await expect(page.getByTestId("revision-file-status")).toHaveAttribute(
      "aria-label",
      "Not saved to a file",
    );
    expect(fs.readFileSync(filename)).toEqual(raw);
    const fresh = Buffer.from(
      raw.toString("utf8").replace("Disk version 1", "Disk version 2"),
    );
    fs.writeFileSync(filename, fresh);
    const beforeDownloads = await state(request, opened.id);
    // This proposal has no live file binding: the saved review stays frozen
    // while the disk download must reread its source after the outside edit.
    expect(beforeDownloads.disk).toBeNull();
    const initial = durableReview(beforeDownloads);
    const artifacts: Download[] = [];
    const mutations: string[] = [];
    page.on("download", (artifact) => artifacts.push(artifact));
    page.on("request", (request) => {
      if (
        request.method() !== "GET" &&
        new URL(request.url()).pathname.startsWith("/api/")
      )
        mutations.push(new URL(request.url()).pathname);
    });
    for (const [view, width] of [
      ["Original", 360],
      ["Final", 840],
    ] as const) {
      await page.setViewportSize({ width, height: 780 });
      await chooseView(page, view);
      for (const choice of ["accepted", "disk"] as const) {
        const count = artifacts.length;
        await openDownload(page);
        expect(artifacts).toHaveLength(count);
        await reachableDialog(page, "revision-download-dialog");
        const bytes = await downloadChoice(page, choice);
        if (choice === "disk") expect(bytes).toEqual(fresh);
        else
          expect(bytes.toString("utf8")).toBe(
            "# Review\n\nPalette: blue.\n\nUse native wording. Read this\n",
          );
        await expect(page.getByTestId("revision-view")).toContainText(view);
        expect(fs.readFileSync(filename)).toEqual(fresh);
        expect(fs.readFileSync(afterPath, "utf8")).toBe(proposed);
      }
    }
    expect(artifacts).toHaveLength(4);
    expect(mutations).toEqual([]);
    expect(durableReview(await state(request, opened.id))).toEqual(initial);
  });

  test("a pure comparison labels its unsaved file state and disables the disk download", async ({
    page,
    request,
  }) => {
    const beforePath = writeProjectFile(project, "before.md", "# Original\n");
    const afterPath = writeProjectFile(project, "after.md", "# Proposed\n");
    const opened = await createReview(request, {
      mode: "compare",
      beforePath,
      afterPath,
    });
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(`/?comparison=${opened.id}`);
    await expect(page.getByTestId("revision-file-status")).toHaveAttribute(
      "aria-label",
      "Not saved to a file",
    );
    const initial = durableReview(await state(request, opened.id));
    await openDownload(page);
    await expect(page.getByTestId("revision-download-disk")).toBeDisabled();
    await expect(page.getByTestId("revision-download-dialog")).toContainText(
      "No file is selected for this review",
    );
    await expect(page.getByTestId("revision-download-accepted")).toBeEnabled();
    expect(
      (await request.get(`${api}/${opened.id}/file`, { headers })).status(),
    ).toBe(409);
    await page.setViewportSize({ width: 840, height: 780 });
    await reachableDialog(page, "revision-download-dialog");
    expect((await downloadChoice(page, "accepted")).toString("utf8")).toBe(
      "# Proposed\n",
    );
    expect(durableReview(await state(request, opened.id))).toEqual(initial);
    expect(fs.readFileSync(beforePath, "utf8")).toBe("# Original\n");
    expect(fs.readFileSync(afterPath, "utf8")).toBe("# Proposed\n");
  });

  test("a deleted source cannot download draft text as its disk file", async ({
    page,
    request,
  }) => {
    const filename = writeProjectFile(project, "missing.md", "# Original\n");
    const afterPath = writeProjectFile(project, "candidate.md", "# Proposed\n");
    const opened = await createReview(request, {
      mode: "proposal",
      targetPath: filename,
      afterPath,
      autosave: "none",
    });
    await page.goto(`/?comparison=${opened.id}`);
    await expect(richTextEditor(page)).toBeVisible();
    fs.unlinkSync(filename);
    const artifacts: Download[] = [];
    page.on("download", (artifact) => artifacts.push(artifact));
    await openDownload(page);
    await page.getByTestId("revision-download-disk").click();
    await expect(
      page.getByTestId("revision-download-dialog").getByRole("alert"),
    ).toContainText("no longer available");
    expect(artifacts).toEqual([]);
    await expect(page.getByTestId("revision-download-accepted")).toBeEnabled();
    expect((await downloadChoice(page, "accepted")).toString("utf8")).toBe(
      "# Proposed\n",
    );
    expect(fs.existsSync(filename)).toBe(false);
  });

  for (const mode of ["proposal", "applied"] as const) {
    test(`${mode} defaults to its target and writes only explicit decisions or direct edits @smoke`, async ({
      page,
      request,
    }) => {
      const before =
        "# Rules\n\nUse red markers.\n\nKeep the door open.\n\nWrite details here.\n";
      const after = before.replace("red", "blue").replace("open", "shut");
      const initial = mode === "proposal" ? before : after;
      const filename = writeProjectFile(project, "target.md", initial);
      const referencePath = writeProjectFile(
        project,
        "reference.md",
        mode === "proposal" ? after : before,
      );
      const opened = await createReview(request, {
        mode,
        targetPath: filename,
        [mode === "proposal" ? "afterPath" : "beforePath"]: referencePath,
      });
      expect(opened.destinationPath).toBe(filename);
      expect(opened.autosave).toBe(filename);
      expect(opened.baseVersion).toBe(mode === "proposal" ? "old" : "new");
      expect(fs.readFileSync(filename, "utf8")).toBe(initial);
      await page.goto(`/?comparison=${opened.id}`);
      await expect(page.getByTestId("revision-pending")).toHaveText("2");
      await expect(page.getByTestId("revision-file-status")).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );
      expect(fs.readFileSync(filename, "utf8")).toBe(initial);
      await page.reload();
      await expect(page.getByTestId("revision-pending")).toHaveText("2");
      expect(fs.readFileSync(filename, "utf8")).toBe(initial);
      await page
        .getByTestId(mode === "proposal" ? keep : revert)
        .first()
        .click();
      const decided =
        mode === "proposal"
          ? before.replace("red", "blue")
          : after.replace("blue", "red");
      await expect.poll(() => fs.readFileSync(filename, "utf8")).toBe(decided);
      await expect(page.getByTestId("revision-pending")).toHaveText("1");
      await page.getByTestId("revision-mode").click();
      await page.getByTestId("revision-mode-edit").click();
      await selectRichText(page, "details");
      await page.keyboard.type("notes");
      const edited = decided.replace("details", "notes");
      await expect.poll(() => fs.readFileSync(filename, "utf8")).toBe(edited);
      await page.reload();
      await expect(richTextEditor(page)).toContainText("Write notes here.");
      await expect(page.getByTestId("revision-pending")).toHaveText("1");
      expect(fs.readFileSync(filename, "utf8")).toBe(edited);
      expect(fs.readFileSync(referencePath, "utf8")).toBe(
        mode === "proposal" ? after : before,
      );
    });
  }
});
