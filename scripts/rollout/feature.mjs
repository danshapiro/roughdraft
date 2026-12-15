// The release-specific proof follows an edit, reload, Revert and second reload.
// Extend this with the user-visible change when shipping new application code.
export default async function verifyComparison({ page, current, expect }) {
  const history = page.getByTestId("revision-reviewed");
  if (!(await history.isVisible()))
    await page.getByTestId("revision-more").click();
  await history.click();
  const dialog = page.getByTestId("revision-reviewed-dialog");
  await expect(dialog).toContainText("Rejected");
  await dialog.getByTestId("revision-reopen-change").click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("revision-pending")).toHaveText("1");
  for (const [view, wording] of [
    ["accepted", "Start AX end."],
    ["rejected", "Start end."],
  ]) {
    await page.getByTestId("revision-view").click();
    await page.getByTestId(`revision-view-${view}`).click();
    await expect(page.getByTestId("revision-preview")).toContainText(wording);
  }
  await page.getByTestId("revision-view").click();
  await page.getByTestId("revision-view-changes").click();
  const mode = page.getByTestId("revision-mode");
  if ((await mode.textContent()).trim() !== "Edit") {
    await mode.click();
    await page.getByTestId("revision-mode-edit").click();
  }
  const editor = page.getByTestId("rich-text-editor");
  const rich = editor.locator(".ProseMirror");
  await rich.focus();
  await rich.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.data.indexOf("end.");
      if (index < 0) continue;
      window.getSelection().setBaseAndExtent(node, index, node, index + 3);
      document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
      return;
    }
    throw Error("Missing target word");
  });
  await page.keyboard.type("finish");
  await expect
    .poll(async () => (await current()).draft?.markdown, { timeout: 20000 })
    .toContain("Start AX finish.");
  await page.reload();
  await expect(editor).toContainText("Start AX finish.");
  await expect(page.getByTestId("revision-pending")).toHaveText("1");
  await page.getByTestId(/^comment-rail-.*-action-reject$/).click();
  await expect
    .poll(async () => (await current()).draft?.markdown ?? "", {
      timeout: 20000,
    })
    .toContain("Start finish.");
  await expect
    .poll(async () => (await current()).draft?.markdown ?? "", {
      timeout: 20000,
    })
    .not.toContain("AX");
  await page.reload();
  await expect(editor).toContainText("Start finish.");
  await expect(editor).not.toContainText("AX");
  await expect(page.getByTestId("revision-pending")).toBeEmpty();
  return true;
}
