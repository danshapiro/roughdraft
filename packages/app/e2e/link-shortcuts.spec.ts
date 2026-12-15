import { expect, type Page, test } from "@playwright/test";
import {
  createMarkdownProject,
  logE2eEvent,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  setRevisionMode,
  writeProjectFile,
} from "./helpers";

async function navigate(page: Page, prefix: string, key: string) {
  const modifier = process.platform === "darwin" ? "Meta" : "Alt";
  await page.keyboard.down("Control");
  await page.keyboard.down(modifier);
  await page.keyboard.press(prefix);
  await page.keyboard.press(key);
  await page.keyboard.up(modifier);
  await page.keyboard.up("Control");
}

test("link shortcut edits a selection or inserts a URL at the caret", async ({
  page,
}) => {
  const project = createMarkdownProject("shortcut-link");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(project, "draft.md", "Visit here today.\n"),
    );
    await setRevisionMode(page, "Edit");
    const input = page.getByTestId("link-url-input");
    await selectRichText(page, "here");
    await page.keyboard.press("ControlOrMeta+k");
    await expect(input).toBeFocused();
    await input.fill("https://example.com/first");
    await input.press("Enter");
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toContain("[here](https://example.com/first)");
    await selectRichText(page, "her");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ControlOrMeta+k");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("https://example.com/first");
    await input.fill("https://example.com/second");
    await input.press("Enter");
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toContain("[here](https://example.com/second)");
    await selectRichText(page, "today.");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ControlOrMeta+k");
    await expect(input).toBeFocused();
    await input.fill("https://example.com/third");
    await input.press("Enter");
    await expect(
      richTextEditor(page).getByRole("link", {
        name: "https://example.com/third",
      }),
    ).toHaveCount(1);
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toContain(
        "today.[https://example.com/third](https://example.com/third)",
      );
    logE2eEvent("shortcuts.links.saved", {
      links: await richTextEditor(page).getByRole("link").count(),
    });
  } finally {
    removeMarkdownProject(project);
  }
});

test("navigation skips unrelated headings and links, enters a note, and opens the selected document link", async ({
  page,
}) => {
  const project = createMarkdownProject("shortcut-navigation");
  try {
    writeProjectFile(project, "next.md", "Other file.\n");
    await openMarkdownFile(
      page,
      writeProjectFile(
        project,
        "draft.md",
        "Start here.\n\n# Title\n\n[Skip](https://example.com/)\n\n## Section\n\n- Alpha\n- Beta\n\n![Icon](icon.png)\n\nSee [Next](./next.md) here[^n].\n\n[^n]: A note.\n",
      ),
    );
    await setRevisionMode(page, "Edit");
    await selectRichText(page, "Start");
    const currentText = () =>
      page.evaluate(() => window.getSelection()?.anchorNode?.textContent);
    await navigate(page, "n", "2");
    await expect.poll(currentText).toBe("Section");
    await navigate(page, "p", "h");
    await expect.poll(currentText).toBe("Title");
    await navigate(page, "n", "o");
    await expect.poll(currentText).toBe("Alpha");
    await navigate(page, "n", "i");
    await expect.poll(currentText).toBe("Beta");
    await navigate(page, "p", "i");
    await expect.poll(currentText).toBe("Alpha");
    await navigate(page, "n", "g");
    const image = richTextEditor(page).getByRole("img", { name: "Icon" });
    await expect
      .poll(() =>
        image.evaluate((element) =>
          Boolean(element.closest(".ProseMirror-selectednode")),
        ),
      )
      .toBe(true);
    await navigate(page, "n", "f");
    await navigate(page, "e", "f");
    await expect.poll(currentText).toBe("A note.");
    await navigate(page, "p", "l");
    await expect
      .poll(() => page.evaluate(() => window.getSelection()?.toString()))
      .toBe("Next");
    await page.keyboard.press("Alt+Enter");
    await expect(richTextEditor(page)).toContainText("Other file.");
    logE2eEvent("shortcuts.navigation.opened", { via: "Alt+Enter" });
  } finally {
    removeMarkdownProject(project);
  }
});

test("the link shortcut edits a one-character link without changing its neighbors", async ({
  page,
}) => {
  const project = createMarkdownProject("one-letter-link");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(
        project,
        "draft.md",
        "Open [x](https://old.example/) here.\n",
      ),
    );
    await setRevisionMode(page, "Edit");
    await selectRichText(page, "x");
    await page.keyboard.press("ControlOrMeta+k");
    const input = page.getByTestId("link-url-input");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("https://old.example/");
    await input.fill("https://new.example/");
    await input.press("Enter");
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toBe("Open [x](https://new.example/) here.\n");
  } finally {
    removeMarkdownProject(project);
  }
});
