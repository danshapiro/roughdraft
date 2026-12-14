// The release-specific proof follows an edit, reload, Revert and second reload.
// Extend this with the user-visible change when shipping new application code.
export default async function verifyComparison({ page, expect }) {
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
  return true;
}
