import { expect, test } from "@playwright/test";
import {
  codeEditor,
  createMarkdownProject,
  documentSaveStatus,
  openMarkdownFile,
  readCurrentReview,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  setRevisionMode,
  writeProjectFile,
} from "./helpers";

test("saves the latest draft after a delayed save response @smoke", async ({
  page,
}) => {
  const projectDir = createMarkdownProject("serialized-autosave");
  let releaseFirstResponse = () => {};
  const responseGate = new Promise<void>((resolve) => {
    releaseFirstResponse = resolve;
  });
  let writes = 0;
  let completedWrites = 0;
  const revisions: number[] = [];
  const appendLogicalEdit = async (text: string) => {
    await codeEditor(page).click();
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+End" : "Control+End",
    );
    // Each step supplies one candidate. Per-key host delays must not create
    // another candidate before the test advances its autosave clock.
    await page.keyboard.insertText(text);
  };
  try {
    const filePath = writeProjectFile(
      projectDir,
      "draft.md",
      "# Draft\n\nOriginal.\n",
    );
    // Isolate request acknowledgments from independent live notifications.
    // Polling stays real, but its delivery follows the same first-response gate.
    await page.addInitScript(() => {
      Object.defineProperty(window, "SharedWorker", { value: undefined });
    });
    await openMarkdownFile(page, filePath, "code");
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved to file",
    );
    const review = await readCurrentReview(page);
    await page.route(`**/api/comparisons/${review.id}/state`, async (route) => {
      const response = await route.fetch();
      if (writes > completedWrites) await responseGate;
      await route.fulfill({ response });
    });
    await page.route(
      `**/api/comparisons/${review.id}/reconcile`,
      async (route) => {
        const body = route.request().postDataJSON();
        if (route.request().method() !== "POST" || body.writeFile !== true)
          return route.continue();
        const requestNumber = ++writes;
        revisions.push(body.expectedRevision);
        const response = await route.fetch();
        expect((await response.json()).status).toBe("committed");
        if (requestNumber === 1) await responseGate;
        await route.fulfill({ response });
        completedWrites += 1;
      },
    );
    await expect(codeEditor(page)).toContainText("Original.");
    await page.clock.install();
    await appendLogicalEdit("\nFirst edit.");
    await page.clock.runFor(600);
    await expect.poll(() => writes).toBe(1);

    await appendLogicalEdit("\nSecond edit.");
    await page.clock.runFor(600);
    expect(writes).toBe(1);
    releaseFirstResponse();
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved to file",
    );
    await expect
      .poll(() => readProjectFile(projectDir, "draft.md"))
      .toContain("First edit.\nSecond edit.");
    expect(writes).toBe(2);
    expect(revisions[1]).toBeGreaterThan(revisions[0]);
    await setRevisionMode(page, "Read");
    await expect(codeEditor(page)).toHaveAttribute("contenteditable", "false");
    await expect(codeEditor(page)).toContainText("First edit.");
    await expect(codeEditor(page)).toContainText("Second edit.");
    await setRevisionMode(page, "Edit");
    await appendLogicalEdit("\nAfter mode change.");
    await page.clock.runFor(600);
    await expect
      .poll(() => readProjectFile(projectDir, "draft.md"))
      .toContain("First edit.\nSecond edit.\nAfter mode change.");
    await expect.poll(() => completedWrites).toBe(3);
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved to file",
    );
  } finally {
    releaseFirstResponse();
    await page.unrouteAll({ behavior: "wait" });
    await page.goto("about:blank");
    removeMarkdownProject(projectDir);
  }
});

test("rich-text edits preserve fenced examples and literal Markdown on disk @smoke", async ({
  page,
}) => {
  const projectDir = createMarkdownProject("literal-markdown-save");
  const code =
    "<details>\n<summary>Example</summary>\n# Literal heading\n\nBody\n\n\nMore\n</details>";
  try {
    const filePath = writeProjectFile(
      projectDir,
      "literals.md",
      [
        "# Literals",
        "",
        "```html",
        code,
        "```",
        "",
        "The literal \\*word\\* is documented.",
        "",
        "#### Deep heading",
        "",
        "Edit here.",
        "",
      ].join("\n"),
    );
    await openMarkdownFile(page, filePath);
    await expect(richTextEditor(page)).toContainText("Edit here.");
    await setRevisionMode(page, "Edit");
    await richTextEditor(page).click();
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+End" : "Control+End",
    );
    await page.keyboard.type(" Added text.");
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+S" : "Control+S",
    );
    await expect
      .poll(() => readProjectFile(projectDir, "literals.md"))
      .toContain("Added text.");
    const saved = readProjectFile(projectDir, "literals.md");
    expect(saved).toContain(code);
    expect(saved).toContain("\\*word\\*");
    expect(saved).toContain("#### Deep heading");
    await page.reload();
    await expect(richTextEditor(page).getByRole("code")).toHaveText(code);
    await expect(
      richTextEditor(page).getByRole("heading", { level: 4 }),
    ).toHaveText("Deep heading");
  } finally {
    await page.goto("about:blank");
    removeMarkdownProject(projectDir);
  }
});
