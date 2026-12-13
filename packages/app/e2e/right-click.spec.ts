import { expect, test } from "@playwright/test";
import {
  createMarkdownProject,
  expectNativeMenu,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  setRevisionMode,
  writeProjectFile,
} from "./helpers";

test("right-click keeps selected text available for browser copy", async ({
  page,
}) => {
  const project = createMarkdownProject("right-click");
  try {
    const file = writeProjectFile(
      project,
      "example.md",
      "Copy this misspeling.\n",
    );
    await openMarkdownFile(page, file, "rich-text");
    const editor = richTextEditor(page);
    await expect(editor).toContainText("Copy this");
    await selectRichText(page, "Copy this");
    const point = await page.evaluate(() => {
      const selection = window.getSelection();
      if (!selection?.rangeCount) throw new Error("Expected selected text");
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await expectNativeMenu(page, point);
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      "Copy this",
    );
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.keyboard.press("ControlOrMeta+c");
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("Copy this");
  } finally {
    await page.close();
    removeMarkdownProject(project);
  }
});

for (const method of ["shortcut", "More", "manual"] as const) {
  test(`Paste Markdown via ${method} replaces only the selection`, async ({
    page,
  }) => {
    const project = createMarkdownProject("paste-markdown");
    try {
      if (method === "More")
        await page.setViewportSize({ width: 390, height: 844 });
      const file = writeProjectFile(project, "example.md", "Keep this word.\n");
      await openMarkdownFile(page, file, "rich-text");
      await setRevisionMode(page, "Edit");
      await expect(richTextEditor(page)).toContainText("Keep this");
      if (method === "manual") {
        await page.evaluate(() =>
          Object.defineProperty(navigator, "clipboard", { value: undefined }),
        );
      } else {
        await page
          .context()
          .grantPermissions(["clipboard-read", "clipboard-write"]);
        await page.evaluate(() => navigator.clipboard.writeText("**new**"));
      }
      await selectRichText(page, "this");
      if (method === "shortcut")
        await page.keyboard.press("ControlOrMeta+Alt+v");
      else {
        if (method === "More") await page.getByTestId("revision-more").click();
        await page.getByTestId("revision-paste-markdown").click();
        if (method === "manual") {
          await page.getByTestId("paste-markdown-text").fill("**new**");
          await page.getByTestId("paste-markdown-apply").click();
        }
      }
      await expect(richTextEditor(page)).toHaveText("Keep new word.");
      await expect
        .poll(() => readProjectFile(project, "example.md"))
        .toContain("Keep **new** word.");
    } finally {
      await page.close();
      removeMarkdownProject(project);
    }
  });
}

test("Paste Markdown in Suggest mode leaves the file unchanged until accepted", async ({
  page,
}) => {
  const project = createMarkdownProject("paste-suggestion");
  try {
    const file = writeProjectFile(project, "example.md", "Keep this word.\n");
    await openMarkdownFile(page, file, "rich-text");
    await setRevisionMode(page, "Suggest");
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText("**proposed**"));
    await selectRichText(page, "this");
    await page.keyboard.press("ControlOrMeta+Alt+v");
    await expect(page.getByTestId("revision-accept-all")).toBeVisible();
    expect(readProjectFile(project, "example.md")).toBe("Keep this word.\n");
    await page.getByTestId("revision-accept-all").click();
    await expect
      .poll(() => readProjectFile(project, "example.md"))
      .toContain("Keep **proposed** word.");
  } finally {
    await page.close();
    removeMarkdownProject(project);
  }
});
