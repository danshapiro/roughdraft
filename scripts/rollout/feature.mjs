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

  const beforeLive = await current();
  const base = await page.evaluate(() => document.baseURI);
  const draftUrl = new URL(`api/comparisons/${beforeLive.id}/draft`, base).href;
  const postDraft = async (payload) => {
    const result = await page.evaluate(
      async ({ url, body }) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return {
          ok: response.ok,
          status: response.status,
          body: await response.text(),
        };
      },
      { url: draftUrl, body: payload },
    );
    return {
      ok: result.ok,
      status: result.status,
      json: () => JSON.parse(result.body),
    };
  };
  const liveMarkdown = (beforeLive.draft?.markdown ?? "").replace(
    "Start finish.",
    "Start live finish.",
  );
  const updated = await postDraft({
    revision: beforeLive.revision,
    markdown: liveMarkdown,
    cleanMarkdown: liveMarkdown,
    decisions: beforeLive.draft?.decisions ?? {},
    reviewComments: beforeLive.reviewComments ?? [],
  });
  if (!updated.ok) {
    throw new Error(`Live draft update failed: ${updated.status}`);
  }
  await expect(editor).toContainText("Start live finish.", { timeout: 20000 });
  const afterLive = updated.json();
  if (!(afterLive.revision > beforeLive.revision)) {
    throw new Error("Expected live draft update to advance revision");
  }
  const restoredMarkdown = liveMarkdown.replace(
    "Start live finish.",
    "Start finish.",
  );
  const restored = await postDraft({
    revision: afterLive.revision,
    markdown: restoredMarkdown,
    cleanMarkdown: restoredMarkdown,
    decisions: afterLive.draft?.decisions ?? beforeLive.draft?.decisions ?? {},
    reviewComments: afterLive.reviewComments ?? beforeLive.reviewComments ?? [],
  });
  if (!restored.ok) {
    throw new Error(`Live draft restore failed: ${restored.status}`);
  }
  const restoredBody = restored.json();
  await expect(editor).toContainText("Start finish.", { timeout: 20000 });
  await expect(editor).not.toContainText("Start live finish.", {
    timeout: 20000,
  });
  if ((await current()).revision !== restoredBody.revision) {
    throw new Error("Expected current review revision to match restored draft");
  }
  return true;
}
