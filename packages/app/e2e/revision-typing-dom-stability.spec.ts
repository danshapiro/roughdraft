import fs from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  createMarkdownProject,
  logE2eEvent,
  openMarkdownFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  setRevisionMode,
  writeProjectFile,
} from "./helpers";

const api = `http://127.0.0.1:${process.env.API_PORT ?? 4317}/api/comparisons`;

// Both fixtures append to a single-line paragraph. Selecting the sentence first
// can leave the editor with a replacement range while Chromium moves the caret.
async function placeAppendCaret(page: Page, text: string) {
  const editor = richTextEditor(page);
  const paragraph = editor.getByText(text, { exact: true });
  await paragraph.click();
  await page.keyboard.press("End");
  await expect(editor).toBeFocused();
  await expect
    .poll(() =>
      paragraph.evaluate((node) => {
        const selection = window.getSelection();
        return Boolean(
          selection?.isCollapsed &&
            node.contains(selection.anchorNode) &&
            selection.anchorOffset === node.textContent?.length,
        );
      }),
    )
    .toBe(true);
  logE2eEvent("typing-dom-stability.append-caret", { collapsed: true });
  return paragraph;
}

test("the first click keeps typing in the clicked paragraph when selection notification is late", async ({
  page,
}) => {
  const project = createMarkdownProject("first-click-caret");
  try {
    const original = "# Title\n\nEdit this paragraph.\n";
    const target = writeProjectFile(project, "draft.md", original);
    await openMarkdownFile(page, target, "rich-text");
    await setRevisionMode(page, "Edit");
    const paragraph = richTextEditor(page).getByText("Edit this paragraph.");
    // The native caret moves on mouse down. A busy tab can deliver its
    // selectionchange notification after the editor has finished focusing.
    await page.evaluate(() => {
      const defer = (event: Event) => event.stopImmediatePropagation();
      document.addEventListener("selectionchange", defer, true);
      document.addEventListener(
        "mouseup",
        () => {
          document.removeEventListener("selectionchange", defer, true);
          document.dispatchEvent(new Event("selectionchange"));
        },
        { capture: true, once: true },
      );
    });
    await paragraph.click({ delay: 100 });
    await page.keyboard.press("End");
    await page.keyboard.type(" More.");
    await expect
      .poll(() => fs.readFileSync(target, "utf8"))
      .toBe("# Title\n\nEdit this paragraph. More.\n");
  } finally {
    removeMarkdownProject(project);
  }
});

test("typing in an old-file proposal preserves untouched text and image elements @smoke", async ({
  page,
  request,
}) => {
  const project = createMarkdownProject("typing-dom-stability");
  try {
    const original = [
      "# Draft",
      "",
      "![Stable local image](pixel.png)",
      "",
      "Edit this sentence.",
      "",
      "Untouched reference paragraph.",
      "",
    ].join("\n");
    const target = writeProjectFile(project, "draft.md", original);
    writeProjectFile(
      project,
      "pixel.png",
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const response = await request.post(api, {
      headers: { Connection: "close" },
      data: {
        mode: "proposal",
        editor: "unified",
        targetPath: target,
        afterText: original.replace(
          "Untouched reference paragraph.",
          "Pending candidate paragraph.\n\nUntouched reference paragraph.",
        ),
        autosave: target,
      },
    });
    await expect(response).toBeOK();
    const review = await response.json();
    expect(review.baseVersion).toBe("old");
    await page.goto(`/?comparison=${review.id}`);
    await setRevisionMode(page, "Edit");
    const editor = richTextEditor(page);
    await expect(editor).toContainText("Pending candidate paragraph.");

    const image = editor.getByRole("img", { name: "Stable local image" });
    await expect
      .poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth))
      .toBe(1);
    await placeAppendCaret(page, "Edit this sentence.");
    const untouched = await editor
      .getByText("Untouched reference paragraph.", { exact: true })
      .elementHandle();
    const originalImage = await image.elementHandle();
    if (!untouched || !originalImage) throw new Error("Fixture did not render");

    for (const character of " More words.") {
      await page.keyboard.type(character);
      expect(
        {
          paragraphRetained: await untouched.evaluate(
            (node) => node.isConnected,
          ),
          imageRetained: await originalImage.evaluate(
            (node) => node.isConnected,
          ),
        },
        "Typing should retain unchanged content instead of redrawing the document and restarting image loads",
      ).toEqual({ paragraphRetained: true, imageRetained: true });
    }
    await expect(editor).toContainText("Edit this sentence. More words.");
  } finally {
    removeMarkdownProject(project);
  }
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 840, height: 900 },
  { width: 840, height: 480 },
]) {
  test(`pending insertion remains editable before Keep at ${viewport.width}×${viewport.height} @smoke`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport);
    const project = createMarkdownProject("editable-pending-insertion");
    try {
      const original = "Accepted introduction.\n\nAccepted ending.\n";
      const candidate = "Pending candidate sentence.";
      const revised = "Revised candidate sentence.";
      const target = writeProjectFile(project, "draft.md", original);
      const response = await request.post(api, {
        data: {
          mode: "proposal",
          editor: "unified",
          targetPath: target,
          afterText: original.replace(
            "Accepted ending.",
            `${candidate}\n\nAccepted ending.`,
          ),
          autosave: target,
        },
      });
      await expect(response).toBeOK();
      const { id } = await response.json();
      await page.goto(`/?comparison=${id}`);
      await setRevisionMode(page, "Edit");
      await selectRichText(page, candidate);
      await page.keyboard.type(revised);
      await expect(richTextEditor(page)).toContainText(revised);
      await expect
        .poll(
          async () =>
            (await (await request.get(`${api}/${id}`)).json()).draft?.markdown,
        )
        .toContain(revised);
      expect(fs.readFileSync(target, "utf8")).toBe(original);
      await page.reload();
      await expect(richTextEditor(page)).toContainText(revised);
      await expect(richTextEditor(page)).not.toContainText(candidate);
      await expect(page.getByTestId("revision-pending")).toHaveText("1");
      expect(fs.readFileSync(target, "utf8")).toBe(original);
      await page.getByTestId(/^comment-rail-.*-action-accept$/).click();
      await expect
        .poll(() => fs.readFileSync(target, "utf8"))
        .toBe(
          original.replace(
            "Accepted ending.",
            `${revised}\n\nAccepted ending.`,
          ),
        );
      await page.reload();
      await expect(richTextEditor(page)).toContainText(revised);
      await expect(page.getByTestId("revision-pending")).toBeEmpty();
    } finally {
      removeMarkdownProject(project);
    }
  });
}

test("an image failure keeps its loading space and typed text stable @smoke", async ({
  page,
  request,
}) => {
  const project = createMarkdownProject("stable-image-failure");
  let releaseImage: (() => void) | undefined;
  const imageGate = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  await page.route("**/api/files?**", async (route) => {
    if (
      new URL(route.request().url()).searchParams.get("path") !== "delayed.png"
    )
      return route.continue();
    await imageGate;
    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: '{"error":"File not found"}',
    });
  });
  try {
    const target = writeProjectFile(
      project,
      "draft.md",
      "![Delayed illustration](delayed.png)\n\nType beside the image.\n",
    );
    const response = await request.post(`${api}/document`, {
      data: { targetPath: target, autosave: "none" },
    });
    await expect(response).toBeOK();
    const { id } = await response.json();
    await page.goto(`/?comparison=${id}`);
    await setRevisionMode(page, "Edit");
    const frame = richTextEditor(page).locator(
      '[data-markdown-image-preview="true"]',
    );
    await expect(frame).toHaveAttribute("data-image-state", "loading");
    const editor = richTextEditor(page);
    const line = await placeAppendCaret(page, "Type beside the image.");
    const paragraph = await line.elementHandle();
    if (!paragraph) throw new Error("Missing typing paragraph");
    const before = await paragraph.boundingBox();
    await page.keyboard.type(" Steady typing.");
    const expected = "Type beside the image. Steady typing.";
    await expect(editor).toContainText(expected);
    await expect(frame).toHaveAttribute("data-image-state", "loading");
    logE2eEvent("image-failure.typing-verified", { imageState: "loading" });
    releaseImage?.();
    await expect(frame).toHaveAttribute("data-image-state", "error");
    const after = await paragraph.boundingBox();
    expect(await paragraph.evaluate((node) => node.isConnected)).toBe(true);
    expect(after?.y).toBe(before?.y);
    await expect(editor).toContainText(expected);
    logE2eEvent("image-failure.typing-verified", { imageState: "error" });
  } finally {
    releaseImage?.();
    await page.unroute("**/api/files?**");
    removeMarkdownProject(project);
  }
});
