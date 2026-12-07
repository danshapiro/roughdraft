import fs from "node:fs";
import {
  type APIRequestContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import {
  createMarkdownProject,
  openMarkdownFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  writeProjectFile,
} from "./helpers";

const api = `http://127.0.0.1:${process.env.API_PORT ?? 4317}/api/comparisons`;
const before = "# Review\n\nUse original wording.\n\nKeep the door open.\n";
const after = "# Review\n\nUse updated wording.\n\nKeep the door shut.\n";

async function openReview(
  page: Page,
  request: APIRequestContext,
  files: { targetPath: string } | { beforePath: string; afterPath: string },
  options: { autosave?: string } = {},
) {
  const response = await request.post(
    "targetPath" in files ? `${api}/document` : api,
    {
      headers: { Connection: "close" },
      data:
        "targetPath" in files
          ? {
              ...files,
              title: "Review document wording",
              autosave: files.targetPath,
              handoff: "chat",
              ...options,
            }
          : {
              ...files,
              editor: "unified",
              mode: "compare",
              title: "Review document wording",
              beforeLabel: "Original",
              afterLabel: "Revised",
              autosave: "none",
              handoff: "chat",
              ...options,
            },
    },
  );
  await expect(response).toBeOK();
  const { id } = await response.json();
  await page.goto(`/?comparison=${id}`);
  await expect(richTextEditor(page)).toBeVisible();
  return id as string;
}

async function readableText(locator: Locator, minimum = 16) {
  const size = await locator.evaluate((element) =>
    Number.parseFloat(getComputedStyle(element).fontSize),
  );
  expect
    .soft(size, "Text should be readable without pinch zoom")
    .toBeGreaterThanOrEqual(minimum);
}

async function touchControls(container: Locator) {
  // Measure all native controls so a new undersized button cannot escape the check.
  const buttons = container.locator('button:visible, [role="option"]:visible'); // selector-check-ignore: aggregate touch-target audit
  expect(await buttons.count()).toBeGreaterThan(0);
  // Portaled popovers animate their scale. Measure once they have reached
  // their usable size, rather than sampling a frame during the opening.
  await expect
    .poll(
      async () =>
        buttons.evaluateAll((elements) =>
          elements
            .filter((button) => button.getAttribute("aria-disabled") !== "true")
            .map((button) => {
              const { width, height } = button.getBoundingClientRect();
              return {
                name:
                  button.getAttribute("aria-label") ??
                  button.textContent?.trim(),
                width,
                height,
                fontSize: Number.parseFloat(getComputedStyle(button).fontSize),
                hasText: Boolean(button.textContent?.trim()),
              };
            })
            .filter(
              (control) =>
                control.width < 44 ||
                control.height < 44 ||
                (control.hasText && control.fontSize < 14),
            ),
        ),
      {
        message: "Visible touch controls need 44px targets and readable labels",
      },
    )
    .toEqual([]);
}

async function headerRowCount(header: Locator) {
  return header.evaluate((element) => {
    const controls = [
      element.firstElementChild?.firstElementChild,
      ...element.getElementsByTagName("button"),
    ].filter((node): node is HTMLElement => {
      if (!(node instanceof HTMLElement)) return false;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    const rowCenters: number[] = [];
    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      const centerY = rect.top + rect.height / 2;
      if (
        !rowCenters.some((rowCenter) => Math.abs(rowCenter - centerY) <= 12)
      ) {
        rowCenters.push(centerY);
      }
    }
    return rowCenters.length;
  });
}

async function noPageOverflow(page: Page) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
    "The page should fit the viewport without horizontal scrolling",
  ).toBeLessThanOrEqual((page.viewportSize()?.width ?? 0) + 1);
}

test.describe("mobile and foldable review", () => {
  test.use({
    viewport: { width: 360, height: 780 },
    hasTouch: true,
    isMobile: true,
  });
  let project: string;
  let errors: string[];
  test.beforeEach(({ page }) => {
    errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    project = createMarkdownProject("mobile-layout");
  });
  test.afterEach(() => {
    removeMarkdownProject(project);
    expect(errors).toEqual([]);
  });

  test("a folded cover screen leaves room to read and comfortably tap review controls @smoke", async ({
    page,
    request,
  }, testInfo) => {
    await openReview(page, request, {
      beforePath: writeProjectFile(project, "before.md", before),
      afterPath: writeProjectFile(project, "after.md", after),
    });
    const header = page.getByTestId("revision-header");
    await expect(page.getByTestId("revision-pending")).toHaveText("2");
    await touchControls(header);
    await touchControls(page.getByTestId("revision-review-bar"));
    await touchControls(page.getByTestId("document-review-rail"));
    await readableText(richTextEditor(page));
    const editorBoxBefore = await richTextEditor(page).boundingBox();
    const railBoxFolded = await page
      .getByTestId("document-review-rail")
      .boundingBox();
    expect(editorBoxBefore).toBeTruthy();
    expect(railBoxFolded).toBeTruthy();
    if (editorBoxBefore && railBoxFolded) {
      expect(railBoxFolded.y).toBeGreaterThanOrEqual(
        editorBoxBefore.y + editorBoxBefore.height - 2,
      );
    }
    const bounds = await header.boundingBox();
    expect
      .soft(
        bounds?.height,
        "The sticky toolbar must leave space for the document",
      )
      .toBeLessThanOrEqual(120);
    expect(await headerRowCount(header)).toBeLessThanOrEqual(2);
    const editor = await richTextEditor(page).boundingBox();
    expect
      .soft(editor?.width, "Phone margins should leave a useful text column")
      .toBeGreaterThanOrEqual(296);
    await noPageOverflow(page);
    const screenshot = testInfo.outputPath("folded-cover-header.png");
    await page.screenshot({ path: screenshot });
    await testInfo.attach("folded-cover-header", {
      path: screenshot,
      contentType: "image/png",
    });
    await page.getByTestId("revision-more").tap();
    const actions = page.getByTestId("revision-more-actions");
    await expect(actions).toBeVisible();
    await touchControls(actions);
    await page.getByTestId("revision-format").tap();
    await expect(page.getByTestId("revision-markdown")).toContainText(
      "updated wording",
    );
    await page.getByTestId("revision-more").tap();
    await page.getByTestId("revision-format").tap();
    await expect(richTextEditor(page)).toBeVisible();
    await expect(page.getByTestId("revision-pending")).toHaveText("2");
    await page.getByTestId("revision-next-change").tap();
    await expect(page.getByTestId("revision-pending")).toHaveText("2");
  });

  test("the mobile header stays within two rows across modes, views, and narrow phones @smoke", async ({
    page,
    request,
  }) => {
    const targetPath = writeProjectFile(project, "mobile-header.md", before);
    await openReview(page, request, { targetPath });
    const header = page.getByTestId("revision-header");

    const verifyHeaderFitsTwoRows = async () => {
      await expect(page.getByTestId("revision-more")).toBeVisible();
      await touchControls(header);
      await noPageOverflow(page);
      expect(await headerRowCount(header)).toBeLessThanOrEqual(2);
      const bounds = await header.boundingBox();
      expect(bounds?.height ?? 0).toBeLessThanOrEqual(120);
    };

    await verifyHeaderFitsTwoRows();

    await page.getByTestId("revision-mode").tap();
    await page.getByTestId("revision-mode-suggest").tap();
    await verifyHeaderFitsTwoRows();

    await page.getByTestId("revision-view").tap();
    await page.getByTestId("revision-view-rejected").tap();
    await verifyHeaderFitsTwoRows();

    await page.setViewportSize({ width: 390, height: 844 });
    await verifyHeaderFitsTwoRows();

    await page.getByTestId("revision-view").tap();
    await page.getByTestId("revision-view-changes").tap();
    await verifyHeaderFitsTwoRows();

    await page.setViewportSize({ width: 320, height: 640 });
    await verifyHeaderFitsTwoRows();

    await page.getByTestId("revision-mode").tap();
    await page.getByTestId("revision-mode-edit").tap();
    await verifyHeaderFitsTwoRows();
  });

  test("unfolding preserves a pending suggestion, text selection and the original file @smoke", async ({
    page,
    request,
  }) => {
    const targetPath = writeProjectFile(project, "notes.md", before);
    const id = await openReview(page, request, { targetPath });
    await page.getByTestId("revision-mode").tap();
    await page.getByTestId("revision-mode-suggest").tap();
    await selectRichText(page, "original");
    await page.keyboard.insertText("updated");
    await expect(page.getByTestId("revision-pending")).toHaveText("1");
    await selectRichText(page, "Keep the door");
    await page.setViewportSize({ width: 768, height: 900 });
    await expect(page.getByTestId("revision-pending")).toHaveText("1");
    await expect(richTextEditor(page)).toContainText("updated wording");
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      "Keep the door",
    );
    await readableText(richTextEditor(page));
    await touchControls(page.getByTestId("revision-header"));
    await touchControls(page.getByTestId("revision-review-bar"));
    const unfoldedEditorBox = await richTextEditor(page).boundingBox();
    const unfoldedRailBox = await page
      .getByTestId("document-review-rail")
      .boundingBox();
    expect(unfoldedEditorBox).toBeTruthy();
    expect(unfoldedRailBox).toBeTruthy();
    if (unfoldedEditorBox && unfoldedRailBox) {
      expect(unfoldedRailBox.x).toBeGreaterThanOrEqual(
        unfoldedEditorBox.x + unfoldedEditorBox.width - 2,
      );
    }
    await noPageOverflow(page);
    await page.setViewportSize({ width: 1100, height: 760 });
    await touchControls(page.getByTestId("revision-header"));
    await noPageOverflow(page);
    await page.setViewportSize({ width: 360, height: 420 });
    await expect(page.getByTestId("revision-pending")).toHaveText("1");
    expect(fs.readFileSync(targetPath, "utf8")).toBe(before);
    await expect
      .poll(async () => {
        const response = await request.get(`${api}/${id}`, {
          headers: { Connection: "close" },
        });
        return (await response.json()).draft?.markdown;
      })
      .toMatch(/\{~~original~>updated~~\}/);
    await noPageOverflow(page);
  });

  test("a plain Markdown file has readable content and touch-sized file, mode and view controls @smoke", async ({
    page,
  }) => {
    const targetPath = writeProjectFile(project, "notes.md", before);
    await openMarkdownFile(page, targetPath);
    await expect(richTextEditor(page)).toBeVisible();
    await readableText(richTextEditor(page));
    const editor = await richTextEditor(page).boundingBox();
    expect
      .soft(
        editor?.width,
        "The plain-file editor should use the phone's available width",
      )
      .toBeGreaterThanOrEqual(296);
    await touchControls(page.getByTestId("revision-header"));
    await noPageOverflow(page);
    await page.getByTestId("revision-details").tap();
    const details = page.getByTestId("revision-details-content");
    await expect(details).toBeVisible();
    await expect(page.getByTestId("revision-details-autosave")).toHaveText(
      targetPath,
    );
    await touchControls(details);
    await page.keyboard.press("Escape");
    await page.getByTestId("revision-mode").tap();
    const modes = page
      .locator('[data-slot="select-content"]') // selector-check-ignore: audit the shared Select popup containing these mode options.
      .filter({ has: page.getByTestId("revision-mode-read") });
    await expect(modes).toBeVisible();
    await touchControls(modes);
    await page.getByTestId("revision-mode-read").tap();
    await expect(richTextEditor(page)).toHaveAttribute(
      "contenteditable",
      "false",
    );
    expect(fs.readFileSync(targetPath, "utf8")).toBe(before);
  });

  test("the agent's preset save location writes a separate copy on a phone @smoke", async ({
    page,
    request,
  }) => {
    const targetPath = writeProjectFile(project, "original.md", before);
    const destination = `${project}/saved-copy.md`;
    await openReview(page, request, { targetPath }, { autosave: destination });
    await expect(page.getByTestId("revision-path")).toHaveText(
      "Review document wording",
    );
    await selectRichText(page, "original");
    await page.keyboard.insertText("edited");
    await expect
      .poll(
        () =>
          fs.existsSync(destination) && fs.readFileSync(destination, "utf8"),
      )
      .toBe(before.replace("original", "edited"));
    await expect(page.getByTestId("revision-file-status")).toHaveAttribute(
      "aria-label",
      "Saved to file",
    );
    await page.getByTestId("revision-details").tap();
    await expect(page.getByTestId("revision-details-autosave")).toHaveText(
      destination,
    );
    expect(fs.readFileSync(targetPath, "utf8")).toBe(before);
    await noPageOverflow(page);
  });

  test("a short phone viewport keeps long file details readable while preserving edits @smoke", async ({
    page,
    request,
  }, testInfo) => {
    const folder = "a-long-descriptive-directory-name-for-a-shared-review";
    const beforePath = writeProjectFile(
      project,
      `${folder}/before-a-long-descriptive-document-name.md`,
      before,
    );
    const afterPath = writeProjectFile(
      project,
      `${folder}/after-a-long-descriptive-document-name.md`,
      after,
    );
    const id = await openReview(page, request, { beforePath, afterPath });
    await selectRichText(page, "updated");
    await page.keyboard.insertText("edited");
    await page.setViewportSize({ width: 360, height: 360 });
    await expect(page.getByTestId("revision-path")).toHaveText(
      "Review document wording",
    );
    await expect(page.getByTestId("revision-identity")).not.toContainText(
      afterPath,
    );
    await expect(page.getByTestId("revision-after-label")).toHaveAttribute(
      "title",
      afterPath,
    );
    await page.getByTestId("revision-details").tap();
    const details = page.getByTestId("revision-details-content");
    await expect(details).toBeVisible();
    await details.evaluate(async (element) => {
      await Promise.all(
        element.getAnimations().map((animation) => animation.finished),
      );
    });
    const screenshot = testInfo.outputPath("short-screen-file-details.png");
    await page.screenshot({ path: screenshot });
    await testInfo.attach("short-screen-file-details", {
      path: screenshot,
      contentType: "image/png",
    });
    const bounds = await details.boundingBox();
    expect
      .soft(bounds?.y, "The details top should stay inside the visible screen")
      .toBeGreaterThanOrEqual(8);
    expect
      .soft(
        (bounds?.y ?? 0) + (bounds?.height ?? 0),
        "The details bottom should stay inside the visible screen",
      )
      .toBeLessThanOrEqual(352);
    await expect(page.getByTestId("revision-details-before")).toHaveText(
      beforePath,
    );
    await expect(page.getByTestId("revision-details-after")).toHaveText(
      afterPath,
    );
    await expect(page.getByTestId("revision-details-autosave")).toContainText(
      "Not saved to a file",
    );
    await page.keyboard.press("Escape");
    await expect(richTextEditor(page)).toContainText("edited wording");
    await expect
      .poll(async () => {
        const response = await request.get(`${api}/${id}`, {
          headers: { Connection: "close" },
        });
        return (await response.json()).draft?.cleanMarkdown;
      })
      .toContain("edited wording");
    await expect(page.getByTestId("revision-file-status")).toHaveAttribute(
      "aria-label",
      "Not saved to a file",
    );
    expect(fs.readFileSync(beforePath, "utf8")).toBe(before);
    expect(fs.readFileSync(afterPath, "utf8")).toBe(after);
    await noPageOverflow(page);
  });
});
