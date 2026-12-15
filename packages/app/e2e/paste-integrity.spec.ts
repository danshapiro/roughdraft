import { expect, test } from "@playwright/test";
import {
  createMarkdownProject,
  openMarkdownFile,
  readCurrentReview,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  setRevisionMode,
  writeProjectFile,
} from "./helpers";

test("Read mode protects the file from both keyboard menu paste actions", async ({
  page,
}) => {
  const project = createMarkdownProject("read-clipboard");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(project, "draft.md", "Keep this word.\n"),
    );
    await setRevisionMode(page, "Read");
    await selectRichText(page, "this");
    await page.keyboard.press("Shift+F10");
    await expect(
      page.getByTestId("editor-context-menu-action-paste-markdown"),
    ).toBeDisabled();
    await expect(
      page.getByTestId("editor-context-menu-action-paste"),
    ).toBeDisabled();
    expect(readProjectFile(project, "draft.md")).toBe("Keep this word.\n");
  } finally {
    removeMarkdownProject(project);
  }
});

test("manual Markdown paste protects newer text received while the dialog is open", async ({
  page,
  context,
}) => {
  const project = createMarkdownProject("stale-paste");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(project, "draft.md", "Keep this word.\n"),
    );
    await setRevisionMode(page, "Edit");
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", { value: undefined }),
    );
    await selectRichText(page, "this");
    await page.keyboard.press("ControlOrMeta+Alt+v");
    await page.getByTestId("paste-markdown-text").fill("**replacement**");
    const other = await context.newPage();
    await other.goto(page.url());
    await selectRichText(other, "Keep this word.");
    await other.keyboard.insertText("Completely unrelated content.");
    await expect(richTextEditor(page)).toHaveText(
      "Completely unrelated content.",
    );
    await page.bringToFront();
    await page.getByTestId("paste-markdown-apply").click();
    await expect(page.getByTestId("paste-markdown-error")).toContainText(
      "changed",
    );
    await expect(richTextEditor(page)).toHaveText(
      "Completely unrelated content.",
    );
    expect(readProjectFile(project, "draft.md")).toBe(
      "Completely unrelated content.\n",
    );
  } finally {
    removeMarkdownProject(project);
  }
});

test("a Markdown list pasted mid-paragraph keeps both list items and the surrounding prose", async ({
  page,
  context,
}) => {
  const project = createMarkdownProject("paste-list");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(project, "draft.md", "Keep this word.\n"),
    );
    await setRevisionMode(page, "Edit");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText("- One\n- Two"));
    await selectRichText(page, "this");
    await page.keyboard.press("ControlOrMeta+Alt+v");
    await expect(richTextEditor(page).getByRole("listitem")).toHaveText([
      "One",
      "Two",
    ]);
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toBe("Keep\n\n- One\n- Two\n\nword.\n");
  } finally {
    removeMarkdownProject(project);
  }
});

for (const mode of ["Edit", "Suggest"] as const) {
  test(`copying a suggested insertion in ${mode} makes the pasted copy independent`, async ({
    page,
    context,
  }) => {
    const project = createMarkdownProject("paste-suggestion-copy");
    try {
      await openMarkdownFile(
        page,
        writeProjectFile(
          project,
          "draft.md",
          "Source starts here.\n\nTarget stays here.\n",
        ),
      );
      await setRevisionMode(page, "Suggest");
      await selectRichText(page, "Source");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.type("EMBER");
      await expect(page.getByTestId("suggestion-thread-s1")).toBeVisible();
      await setRevisionMode(page, mode);
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await selectRichText(page, "EMBER");
      await page.keyboard.press("ControlOrMeta+c");
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe("EMBER");
      await selectRichText(page, "Target");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ControlOrMeta+v");
      await expect
        .poll(
          async () =>
            (await readCurrentReview(page)).draft.markdown.split("EMBER")
              .length,
        )
        .toBe(3);
      await page.reload();
      await page
        .getByTestId("suggestion-thread-s1")
        .getByTestId(/^comment-rail-.*-action-reject$/)
        .click();
      await expect(richTextEditor(page)).toContainText(
        "TargetEMBER stays here.",
      );
      if (mode === "Suggest") {
        await page
          .getByTestId("suggestion-thread-s2")
          .getByTestId(/^comment-rail-.*-action-accept$/)
          .click();
      }
      await expect
        .poll(() => readProjectFile(project, "draft.md"))
        .toBe("Source starts here.\n\nTargetEMBER stays here.\n");
    } finally {
      removeMarkdownProject(project);
    }
  });
}

test("immediate native paste uses the browser caret after moving off a selection", async ({
  page,
}) => {
  const project = createMarkdownProject("immediate-paste");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(project, "draft.md", "Keep this word.\n"),
    );
    await setRevisionMode(page, "Edit");
    await selectRichText(page, "this");
    // Put the caret after the selection and paste within the same browser
    // task, before the asynchronous selectionchange notification can arrive.
    await richTextEditor(page).evaluate((element) => {
      const selection = window.getSelection();
      if (!selection?.rangeCount) throw new Error("Expected selected text");
      selection.collapseToEnd();
      const data = new DataTransfer();
      data.setData("text/plain", " new");
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
    });
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toBe("Keep this new word.\n");
  } finally {
    removeMarkdownProject(project);
  }
});

test("empty paragraph click syncs browser caret before immediate native paste", async ({
  page,
}) => {
  const project = createMarkdownProject("empty-paragraph-paste");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(
        project,
        "draft.md",
        "First paragraph.\n\nPlaceholder\n\nSecond paragraph.\n",
      ),
    );
    await setRevisionMode(page, "Edit");
    await selectRichText(page, "Placeholder");
    await page.keyboard.press("Backspace");
    await expect(richTextEditor(page)).not.toContainText("Placeholder");
    await selectRichText(page, "First");
    await richTextEditor(page).evaluate((element) => {
      const empty = element.children[1];
      if (!empty) throw new Error("Expected empty middle paragraph");
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.collapse(empty, 0);
      const data = new DataTransfer();
      data.setData("text/plain", "Inserted");
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
    });
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toBe("First paragraph.\n\nInserted\n\nSecond paragraph.\n");
  } finally {
    removeMarkdownProject(project);
  }
});

test("Paste Markdown shortcut uses the moved browser caret immediately", async ({
  page,
  context,
}) => {
  const project = createMarkdownProject("paste-markdown-moved-caret");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(
        project,
        "draft.md",
        "First paragraph.\n\nSecond paragraph.\n",
      ),
    );
    await setRevisionMode(page, "Edit");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText("**bolded**"));
    await selectRichText(page, "First");
    await richTextEditor(page).evaluate((element) => {
      const second = element.children[1]?.firstChild;
      if (!second || second.nodeType !== Node.TEXT_NODE) {
        throw new Error("Expected second paragraph text node");
      }
      const selection = window.getSelection();
      selection?.setBaseAndExtent(second, 6, second, 6);
      const apple = /Mac|iP(hone|ad|od)/.test(navigator.platform);
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          code: "KeyV",
          altKey: true,
          ctrlKey: !apple,
          metaKey: apple,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toBe("First paragraph.\n\nSecond**bolded** paragraph.\n");
    await expect(richTextEditor(page)).toContainText("First paragraph.");
  } finally {
    removeMarkdownProject(project);
  }
});

test("multiline paste inside a pending inline proposal stays reversible on Revert", async ({
  page,
  context,
}) => {
  const project = createMarkdownProject("multiline-paste-in-proposal-revert");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(project, "draft.md", "Start here.\n"),
    );
    await setRevisionMode(page, "Suggest");
    await selectRichText(page, "Start ");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.type("new ");
    await expect(page.getByTestId("suggestion-thread-s1")).toBeVisible();

    await setRevisionMode(page, "Edit");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText("ONE\n\nTWO"));
    await selectRichText(page, "new");
    await page.keyboard.press("ControlOrMeta+v");

    await expect
      .poll(async () => {
        const md = (await readCurrentReview(page)).draft.markdown;
        return md.includes("ONE") && md.includes("TWO");
      })
      .toBe(true);

    await page.reload();
    await page.getByTestId(/^comment-rail-.*-action-reject$/).click();
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toBe("Start here.\n");
    await expect(page.getByTestId("revision-pending")).toBeEmpty();
  } finally {
    removeMarkdownProject(project);
  }
});

test("multiline paste inside a pending inline proposal keeps the paragraph break on Accept", async ({
  page,
  context,
}) => {
  const project = createMarkdownProject("multiline-paste-in-proposal-accept");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(project, "draft.md", "Start here.\n"),
    );
    await setRevisionMode(page, "Suggest");
    await selectRichText(page, "Start ");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.type("new ");
    await expect(page.getByTestId("suggestion-thread-s1")).toBeVisible();

    await setRevisionMode(page, "Edit");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText("ONE\n\nTWO"));
    await selectRichText(page, "new");
    await page.keyboard.press("ControlOrMeta+v");

    await expect
      .poll(async () => {
        const md = (await readCurrentReview(page)).draft.markdown;
        return md.includes("ONE") && md.includes("TWO");
      })
      .toBe(true);

    await page.reload();
    await page.getByTestId(/^comment-rail-.*-action-accept$/).click();
    await expect
      .poll(() => readProjectFile(project, "draft.md"))
      .toBe("Start ONE\n\nTWO here.\n");
    await expect(page.getByTestId("revision-pending")).toBeEmpty();
  } finally {
    removeMarkdownProject(project);
  }
});

test("single Control+z undoes a multiline paste inside a pending inline proposal", async ({
  page,
  context,
}) => {
  const project = createMarkdownProject("multiline-paste-in-proposal-undo");
  try {
    await openMarkdownFile(
      page,
      writeProjectFile(project, "draft.md", "Start here.\n"),
    );
    await setRevisionMode(page, "Suggest");
    await selectRichText(page, "Start ");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.type("new ");
    await expect(page.getByTestId("suggestion-thread-s1")).toBeVisible();

    await setRevisionMode(page, "Edit");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText("ONE\n\nTWO"));
    await selectRichText(page, "new");
    await page.keyboard.press("ControlOrMeta+v");
    await expect(richTextEditor(page)).toContainText("ONE");
    await expect(richTextEditor(page)).toContainText("TWO");

    await page.keyboard.press("ControlOrMeta+z");
    await expect(richTextEditor(page)).toContainText("Start new here.");
    await expect(
      richTextEditor(page).evaluate((el) => el.childElementCount),
    ).resolves.toBe(1);
    await expect(page.getByTestId("suggestion-thread-s1")).toBeVisible();
  } finally {
    removeMarkdownProject(project);
  }
});
