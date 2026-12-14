import fs from "node:fs";
import { expect, test } from "@playwright/test";
import {
  createMarkdownProject,
  openMarkdownFile,
  readCurrentReview,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  setRevisionMode,
  writeProjectFile,
} from "./helpers";

test("an idle page adopts a peer's invalidated History entry when the final wording is identical", async ({
  page,
  context,
}) => {
  const project = createMarkdownProject("history-convergence");
  try {
    const filename = writeProjectFile(
      project,
      "review.md",
      "Use {++blue++}{#s1} markers.\n",
    );
    await openMarkdownFile(page, filename, "rich-text");
    await setRevisionMode(page, "Edit");
    await page.getByTestId("comment-rail-s1-action-accept").click();
    await expect
      .poll(() => fs.readFileSync(filename, "utf8"))
      .toBe("Use blue markers.\n");
    await page.getByTestId("revision-reviewed").click();
    const reopen = page.getByTestId("revision-reopen-change");
    await expect(reopen).toBeEnabled();

    const peer = await context.newPage();
    await peer.goto(page.url());
    await setRevisionMode(peer, "Edit");
    // Two edits in one native typing burst leave the same text, but invalidate
    // the saved inverse because the user rewrote the reviewed passage.
    await selectRichText(peer, "blue");
    await peer.keyboard.insertText("green");
    await selectRichText(peer, "green");
    await peer.keyboard.insertText("blue");
    await peer.getByTestId("revision-reviewed").click();
    await expect(peer.getByTestId("revision-reopen-change")).toBeDisabled();
    await expect(reopen).toBeDisabled();
    await expect
      .poll(() => fs.readFileSync(filename, "utf8"))
      .toBe("Use blue markers.\n");
  } finally {
    removeMarkdownProject(project);
  }
});

for (const update of ["disk", "tab"] as const) {
  test(`a space typed before pausing survives an unrelated ${update} update`, async ({
    page,
    context,
  }) => {
    const project = createMarkdownProject("space-sync");
    try {
      const filename = writeProjectFile(
        project,
        "draft.md",
        "First\n\nSecond.\n",
      );
      await openMarkdownFile(page, filename, "rich-text");
      await setRevisionMode(page, "Edit");
      const peer = update === "tab" ? await context.newPage() : null;
      if (peer) {
        await peer.goto(page.url());
        await setRevisionMode(peer, "Edit");
      }
      const paragraph = richTextEditor(page).getByRole("paragraph").first();
      await paragraph.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" word");
      await page.keyboard.press("Space");
      await expect
        .poll(() => fs.readFileSync(filename, "utf8"))
        .toBe("First word\n\nSecond.\n");
      if (peer) {
        await selectRichText(peer, "Second.");
        await peer.keyboard.insertText("Changed.");
      } else {
        fs.writeFileSync(filename, "First word\n\nChanged.\n");
      }
      await expect(richTextEditor(page)).toContainText("Changed.");
      await page.keyboard.insertText("continues");
      await expect
        .poll(() => fs.readFileSync(filename, "utf8"))
        .toBe("First word continues\n\nChanged.\n");
    } finally {
      removeMarkdownProject(project);
    }
  });
}

test("a pending space above History preserves outside Markdown spelling and the reopenable passage", async ({
  page,
  context,
}) => {
  const project = createMarkdownProject("history-space");
  try {
    const filename = writeProjectFile(
      project,
      "doc.md",
      "First\n\nUse {++blue++}{#s1} markers.\n\nLast.\n",
    );
    await openMarkdownFile(page, filename, "rich-text");
    await setRevisionMode(page, "Edit");
    await page.getByTestId("comment-rail-s1-action-accept").click();
    await richTextEditor(page).getByRole("paragraph").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" word");
    await page.keyboard.press("Space");
    const saved = "First word\n\nUse blue markers.\n\nLast.\n";
    await expect.poll(() => fs.readFileSync(filename, "utf8")).toBe(saved);
    const outside = saved.replace("Last.", "* __Updated__.");
    fs.writeFileSync(filename, outside);
    await expect(richTextEditor(page).getByRole("listitem")).toHaveText(
      "Updated.",
    );
    await expect
      .poll(async () => (await readCurrentReview(page)).draft?.markdown)
      .toBe(outside);
    expect(fs.readFileSync(filename, "utf8")).toBe(outside);
    const peer = await context.newPage();
    await peer.goto(page.url());
    await peer.getByTestId("revision-reviewed").click();
    await peer.getByTestId("revision-reopen-change").click();
    await expect(
      peer.getByTestId("comment-rail-s1-action-accept"),
    ).toBeVisible();
  } finally {
    removeMarkdownProject(project);
  }
});
