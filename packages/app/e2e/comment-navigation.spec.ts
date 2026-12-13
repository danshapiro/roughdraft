import { expect, test } from "@playwright/test";
import {
  activeCommentDraft,
  createMarkdownProject,
  logE2eEvent,
  openMarkdownFile,
  removeMarkdownProject,
  richTextEditor,
  setRevisionMode,
  writeProjectFile,
} from "./helpers";

for (const platform of ["Win32", "MacIntel"]) {
  test(`comment shortcuts navigate from the caret and protect typing on ${platform}`, async ({
    page,
  }) => {
    const project = createMarkdownProject("comment-navigation");
    try {
      if (platform === "Win32")
        await page.setViewportSize({ width: 390, height: 820 });
      await page.addInitScript((platform) => {
        Object.defineProperty(navigator, "platform", { value: platform });
        Object.defineProperty(navigator, "userAgentData", {
          value: { platform },
        });
      }, platform);
      const gap =
        platform === "MacIntel" ? `${"\n\nContext.".repeat(50)}\n\n` : " ";
      const filename = writeProjectFile(
        project,
        "notes.md",
        `Start {==one==}{>>First<<}{id="c1" by="user" at="2026-11-21T12:00:00.000Z"}${gap}middle {==two==}{>>Second<<}{id="c2" by="user" at="2026-11-21T12:01:00.000Z"} end.\n`,
      );
      await openMarkdownFile(page, filename);
      await setRevisionMode(page, "Edit");
      const editor = richTextEditor(page);
      const first = page.getByTestId("comment-rail-c1");
      const second = page.getByTestId("comment-rail-c2");
      const chord = async (prefix: string) => {
        const modifier = platform === "MacIntel" ? "Meta" : "Alt";
        await page.keyboard.down("Control");
        await page.keyboard.down(modifier);
        await page.keyboard.press(prefix);
        await page.keyboard.press("c");
        await page.keyboard.up(modifier);
        await page.keyboard.up("Control");
      };
      await editor.focus();
      await page.keyboard.press("Home");
      await chord("n");
      await expect(first).toBeFocused();
      await page.keyboard.press("j");
      await expect(second).toBeFocused();
      await expect(second).toBeInViewport();
      await page.keyboard.press("k");
      await expect(first).toBeFocused();
      await page.keyboard.press("u");
      await expect(editor).toBeFocused();
      await chord("e");
      await expect(first).toBeFocused();
      await page.keyboard.press("u");
      await expect(editor).toBeFocused();
      await page.keyboard.press("Control+End");
      await chord("p");
      await expect(second).toBeFocused();
      await page.keyboard.press("r");
      const { editor: reply } = await activeCommentDraft(page);
      await expect(reply).toBeFocused();
      await page.keyboard.type("jkrue");
      await expect(reply).toHaveValue("jkrue");
      logE2eEvent("comment.navigation", {
        platform,
        replyRetainedFocus: await reply.evaluate(
          (el) => document.activeElement === el,
        ),
      });
    } finally {
      await page.goto("about:blank");
      removeMarkdownProject(project);
    }
  });
}

test("navigating with no comments never changes the paragraph into code", async ({
  page,
}) => {
  const project = createMarkdownProject("no-comment-navigation");
  try {
    const file = writeProjectFile(project, "draft.md", "Plain paragraph.\n");
    await openMarkdownFile(page, file);
    await setRevisionMode(page, "Edit");
    const editor = richTextEditor(page);
    await editor.focus();
    await page.keyboard.down("Control");
    await page.keyboard.down(process.platform === "darwin" ? "Meta" : "Alt");
    await page.keyboard.press("n");
    await page.keyboard.press("c");
    await expect(
      editor.getByRole("paragraph").filter({ hasText: "Plain paragraph." }),
    ).toBeVisible();
  } finally {
    await page.goto("about:blank");
    removeMarkdownProject(project);
  }
});
