import { expect, test } from "@playwright/test";
import {
  createMarkdownProject,
  logE2eEvent,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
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
    const menuCanceled = await page.evaluateHandle(() => {
      let menu: Event | undefined;
      window.addEventListener(
        "contextmenu",
        (event) => {
          menu = event;
        },
        { capture: true, once: true },
      );
      return () => menu?.defaultPrevented;
    });
    const point = await page.evaluate(() => {
      const rect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.click(point.x, point.y, { button: "right" });
    const result = await menuCanceled.evaluate((readCanceled) => ({
      canceled: readCanceled(),
      selected: window.getSelection()?.toString(),
    }));
    logE2eEvent("editor.right-click", result);
    expect(result).toEqual({ canceled: false, selected: "Copy this" });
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

test("More editor actions applies a suggestion to the original selection", async ({
  page,
}) => {
  const project = createMarkdownProject("editor-actions");
  try {
    const file = writeProjectFile(project, "example.md", "Remove this word.\n");
    await openMarkdownFile(page, file, "rich-text");
    await expect(richTextEditor(page)).toContainText("Remove this");
    await selectRichText(page, "this");
    await page.getByTestId("editor-actions-trigger").click();
    await page
      .getByTestId("editor-context-menu-action-suggest-deletion")
      .click();
    await expect
      .poll(() => readProjectFile(project, "example.md"))
      .toContain("{--this--}");
  } finally {
    await page.close();
    removeMarkdownProject(project);
  }
});
