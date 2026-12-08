import {
  type APIRequestContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import {
  createMarkdownProject,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  writeProjectFile,
} from "./helpers";

const api = `http://127.0.0.1:${process.env.API_PORT ?? 4317}/api/comparisons`;
const fixtureHeaders = { Connection: "close" };

async function openComparison(
  page: Page,
  request: APIRequestContext,
  beforeText: string,
  afterText: string,
  projectDir: string,
  name = "doc",
): Promise<string> {
  const beforePath = writeProjectFile(
    projectDir,
    `${name}-before.md`,
    beforeText,
  );
  const afterPath = writeProjectFile(projectDir, `${name}-after.md`, afterText);
  const response = await request.post(api, {
    headers: fixtureHeaders,
    data: {
      beforePath,
      afterPath,
      editor: "unified",
      mode: "compare",
      autosave: "none",
      handoff: "chat",
    },
  });
  await expect(response).toBeOK();
  const { id } = await response.json();
  await page.goto(`/?comparison=${id}`);
  await expect(richTextEditor(page)).toBeVisible();
  return id;
}

async function openDocumentReview(
  page: Page,
  request: APIRequestContext,
  markdown: string,
  projectDir: string,
  name = "single.md",
): Promise<string> {
  const targetPath = writeProjectFile(projectDir, name, markdown);
  const response = await request.post(`${api}/document`, {
    headers: fixtureHeaders,
    data: {
      targetPath,
      autosave: "none",
      handoff: "chat",
    },
  });
  await expect(response).toBeOK();
  const { id } = await response.json();
  await page.goto(`/?comparison=${id}`);
  await expect(richTextEditor(page)).toBeVisible();
  return id;
}

async function noHorizontalOverflow(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
}

async function touchControlsAtLeast44(container: Locator) {
  const undersized = await container.evaluate((root) => {
    const items: Array<{
      testid: string | null;
      width: number;
      height: number;
    }> = [];
    for (const element of root.getElementsByTagName("button")) {
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.width < 43.5 || rect.height < 43.5) {
        items.push({
          testid: element.getAttribute("data-testid"),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        });
      }
    }
    return items;
  });
  expect(undersized).toEqual([]);
}

async function selectAcrossRichText(
  page: Page,
  startText: string,
  endText: string,
) {
  await richTextEditor(page).focus();
  const box = await page.evaluate(
    ({ start, end }) => {
      const editor = document.querySelector(".ProseMirror");
      if (!editor) throw new Error("Missing .ProseMirror");

      const findTextNode = (target: string, fromStart: boolean) => {
        const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
        const matches: Array<{ node: Text; index: number }> = [];
        let current = walker.nextNode();
        while (current) {
          if (current.nodeType === Node.TEXT_NODE && current.textContent) {
            const idx = current.textContent.indexOf(target);
            if (idx >= 0) matches.push({ node: current as Text, index: idx });
          }
          current = walker.nextNode();
        }
        return fromStart ? matches[0] : matches[matches.length - 1];
      };

      const startMatch = findTextNode(start, true);
      const endMatch = findTextNode(end, false);
      if (!startMatch || !endMatch) {
        throw new Error(`Missing range endpoints: ${start} .. ${end}`);
      }

      const range = document.createRange();
      range.setStart(startMatch.node, startMatch.index);
      range.setEnd(endMatch.node, endMatch.index + end.length);

      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.dispatchEvent(new Event("selectionchange", { bubbles: true }));

      const rect = range.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
    },
    { start: startText, end: endText },
  );
  return box;
}

async function centerPointOfText(page: Page, targetText: string) {
  return page.evaluate((target) => {
    const editor = document.querySelector(".ProseMirror");
    if (!editor) throw new Error("Missing .ProseMirror");
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      if (current.nodeType === Node.TEXT_NODE && current.textContent) {
        const index = current.textContent.indexOf(target);
        if (index >= 0) {
          const range = document.createRange();
          range.setStart(current, index);
          range.setEnd(current, index + target.length);
          const rect = range.getBoundingClientRect();
          return {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          };
        }
      }
      current = walker.nextNode();
    }
    throw new Error(`Text not found: ${target}`);
  }, targetText);
}

test.describe("responsive review rail, floating bar, and context menu actions", () => {
  let project: string;
  test.beforeEach(() => {
    project = createMarkdownProject("review-bar-ctx");
  });
  test.afterEach(() => removeMarkdownProject(project));

  test("keeps rail inline down to 700px, stacks below 700px, and centers plain docs @smoke", async ({
    page,
    request,
  }) => {
    const reviewDoc = [
      "# Responsive rail check",
      "",
      "Check {==commented passage==}{>>Please tighten this phrasing before release.<<}{#c1} alongside {++clearer phrasing++}{#s1} in one document.",
      "",
    ].join("\n");

    await openDocumentReview(page, request, reviewDoc, project, "rail.md");

    for (const width of [1440, 840, 768, 700]) {
      await page.setViewportSize({ width, height: 900 });
      const editorBox = await richTextEditor(page).boundingBox();
      const railBox = await page
        .getByTestId("document-review-rail")
        .boundingBox();
      expect(editorBox).toBeTruthy();
      expect(railBox).toBeTruthy();
      if (editorBox && railBox) {
        expect(railBox.x).toBeGreaterThanOrEqual(
          editorBox.x + editorBox.width - 2,
        );
      }
      await noHorizontalOverflow(page);
      if (width <= 768) {
        await touchControlsAtLeast44(page.getByTestId("document-review-rail"));
        await touchControlsAtLeast44(page.getByTestId("revision-review-bar"));
      }
    }

    for (const viewport of [
      { width: 390, height: 844 },
      { width: 360, height: 800 },
    ]) {
      await page.setViewportSize(viewport);
      const editorBox = await richTextEditor(page).boundingBox();
      const railBox = await page
        .getByTestId("document-review-rail")
        .boundingBox();
      expect(editorBox).toBeTruthy();
      expect(railBox).toBeTruthy();
      if (editorBox && railBox) {
        expect(railBox.y).toBeGreaterThanOrEqual(
          editorBox.y + editorBox.height - 2,
        );
      }
      await touchControlsAtLeast44(page.getByTestId("revision-review-bar"));
      await noHorizontalOverflow(page);
    }

    await openDocumentReview(
      page,
      request,
      "# Plain centered doc\n\nSimple prose with no comments or pending suggestions.\n",
      project,
      "plain.md",
    );
    await page.setViewportSize({ width: 768, height: 900 });
    await expect(page.getByTestId("revision-review-bar")).toHaveCount(0);
    const plainBox = await richTextEditor(page).boundingBox();
    expect(plainBox).toBeTruthy();
    if (plainBox) {
      const leftMargin = plainBox.x;
      const rightMargin = 768 - (plainBox.x + plainBox.width);
      expect(Math.abs(leftMargin - rightMargin)).toBeLessThanOrEqual(24);
    }
  });

  test("floating review bar navigates, syncs two-way, auto-advances across Accept/Reject, and undoes all @smoke", async ({
    page,
    request,
  }) => {
    const spacers = Array.from(
      { length: 18 },
      (_, idx) => `Spacer paragraph ${idx + 1} for scrolling distance.`,
    ).join("\n\n");
    const before = [
      "# Long review",
      "",
      "First old wording.",
      "",
      "Second old phrase.",
      "",
      spacers,
      "",
      "Third old sentence.",
      "",
      "Fourth old ending.",
      "",
    ].join("\n");
    const after = [
      "# Long review",
      "",
      "First new wording.",
      "",
      "Second new phrase.",
      "",
      spacers,
      "",
      "Third new sentence.",
      "",
      "Fourth new ending.",
      "",
    ].join("\n");

    await page.setViewportSize({ width: 1200, height: 800 });
    await openComparison(page, request, before, after, project, "long");

    const bar = page.getByTestId("revision-review-bar");
    await expect(bar).toBeVisible();
    await expect(page.getByTestId("revision-change-position")).toHaveText(
      "1/4",
    );
    await expect(page.getByTestId("revision-pending")).toHaveText("4");

    await page.getByTestId("revision-next-change").click();
    await expect(page.getByTestId("revision-change-position")).toHaveText(
      "2/4",
    );

    await page.getByTestId("revision-next-change").click();
    await expect(page.getByTestId("revision-change-position")).toHaveText(
      "3/4",
    );
    await page.getByTestId("revision-next-change").click();
    await expect(page.getByTestId("revision-change-position")).toHaveText(
      "4/4",
    );

    // Scrolling to change 4 places it inside the reading band between header and bar.
    const inBand = await page.evaluate(() => {
      const anchors = [
        ...document.querySelectorAll<HTMLElement>("[data-critic-change-id]"),
      ];
      const fourth = anchors[anchors.length - 1];
      if (!fourth) return false;
      const rect = fourth.getBoundingClientRect();
      const header = document
        .querySelector('[data-testid="revision-header"]')
        ?.getBoundingClientRect();
      const barRect = document
        .querySelector('[data-testid="revision-review-bar"]')
        ?.getBoundingClientRect();
      if (!header || !barRect) return false;
      return rect.top >= header.bottom && rect.bottom <= barRect.top;
    });
    expect(inBand).toBe(true);

    await page.getByTestId("revision-previous-change").click();
    await expect(page.getByTestId("revision-change-position")).toHaveText(
      "3/4",
    );

    // Two-way sync: clicking change 1 in the document syncs the bar back to 1/4.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator(".critic-change[data-critic-change-id]").first().click();
    await expect(page.getByTestId("revision-change-position")).toHaveText(
      "1/4",
    );

    // Clicking change-position jumps back after scrolling away and dismissing.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page
      .getByTestId("revision-page")
      .click({ position: { x: 12, y: 12 } });
    await page.getByTestId("revision-change-position").click();
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeLessThan(200);

    // Repeated Accept & Reject from the bar decrements progress and auto-advances.
    await page.getByTestId("revision-accept-current").click();
    await expect(page.getByTestId("revision-change-position")).toHaveText(
      "1/3",
    );
    await page.getByTestId("revision-reject-current").click();
    await expect(page.getByTestId("revision-change-position")).toHaveText(
      "1/2",
    );
    await expect(richTextEditor(page)).toContainText("Second old phrase.");

    // Read mode hides decision buttons while keeping navigation.
    await page.getByTestId("revision-mode").click();
    await page.getByTestId("revision-mode-read").click();
    await expect(page.getByTestId("revision-previous-change")).toBeVisible();
    await expect(page.getByTestId("revision-next-change")).toBeVisible();
    await expect(page.getByTestId("revision-accept-current")).toHaveCount(0);
    await expect(page.getByTestId("revision-accept-all")).toHaveCount(0);

    // Original / Final preview and Markdown view hide the floating bar.
    await page.getByTestId("revision-view").click();
    await page.getByTestId("revision-view-accepted").click();
    await expect(bar).toBeHidden();
    await page.getByTestId("revision-view").click();
    await page.getByTestId("revision-view-changes").click();
    await expect(bar).toBeVisible();

    await page.getByTestId("revision-format").click();
    await expect(bar).toBeHidden();
    await page.getByTestId("revision-format").click();
    await expect(bar).toBeVisible();

    // Return to Edit mode and Accept all, then Undo in one step.
    await page.getByTestId("revision-mode").click();
    await page.getByTestId("revision-mode-edit").click();
    await page.getByTestId("revision-accept-all").click();
    await expect(bar).toBeHidden();
    await expect(page.getByTestId("revision-pending")).toBeEmpty();

    await page.getByTestId("revision-undo").click();
    await expect(bar).toBeVisible();
    await expect(page.getByTestId("revision-pending")).toHaveText("2");
  });

  test("right-click and selection menu accept or reject single changes, deletions, and multi-change selections @smoke", async ({
    page,
    request,
  }) => {
    const before = [
      "# Mixed selection",
      "",
      "Keep first removed second end.",
      "",
      "Alpha oldphrase here.",
      "",
      "firstold phrase stays near steady middle plus old sub here.",
      "",
      "lastold anchor.",
      "",
    ].join("\n");
    const after = [
      "# Mixed selection",
      "",
      "Keep first second end.",
      "",
      "Alpha newphrase here.",
      "",
      "firstnew phrase stays near steady middle plus {~~old sub~>new sub~~}{#s1} here.",
      "",
      "lastnew anchor.",
      "",
    ].join("\n");

    await page.setViewportSize({ width: 1280, height: 900 });
    await openComparison(page, request, before, after, project, "mixed");
    await expect(page.getByTestId("revision-pending")).toHaveText("5");

    // 1. Right-click pure red deletion widget ("removed") and reject it to restore "removed".
    const deletionWidget = page
      .locator(".critic-change-deletion[data-critic-change-id]")
      .first();
    await expect(deletionWidget).toBeVisible();
    const delBox = await deletionWidget.boundingBox();
    expect(delBox).toBeTruthy();
    if (delBox) {
      await page.mouse.click(
        delBox.x + delBox.width / 2,
        delBox.y + delBox.height / 2,
        { button: "right" },
      );
    }
    const ctxMenu = page.getByTestId("editor-context-menu");
    await expect(ctxMenu).toBeVisible();
    await expect(
      ctxMenu.getByTestId("editor-context-menu-action-reject-suggestion"),
    ).toContainText("Reject change");
    await ctxMenu
      .getByTestId("editor-context-menu-action-reject-suggestion")
      .click();
    await expect(richTextEditor(page)).toContainText(
      "Keep first removed second end.",
    );
    await expect(page.getByTestId("revision-pending")).toHaveText("4");

    // 2. Right-click single comparison diff ("newphrase") and accept it.
    const alphaPoint = await centerPointOfText(page, "newphrase");
    await page.mouse.click(alphaPoint.x, alphaPoint.y, { button: "right" });
    await expect(
      ctxMenu.getByTestId("editor-context-menu-action-accept-suggestion"),
    ).toContainText("Accept change");
    await ctxMenu
      .getByTestId("editor-context-menu-action-accept-suggestion")
      .click();
    await expect(page.getByTestId("revision-pending")).toHaveText("3");

    // 3. Drag/DOM select across comparison diff ("firstnew") + unchanged prose + native suggestion ("new sub"),
    // leaving "lastnew anchor." unselected.
    const selectionCenter = await selectAcrossRichText(
      page,
      "firstnew",
      "new sub",
    );
    await expect(
      page.getByTestId("selection-menu-action-reject-suggestion"),
    ).toContainText("Reject 2");

    // Right-click inside the selected range on unchanged middle prose -> acts on all 2 selected changes.
    const middlePoint = await centerPointOfText(page, "steady middle");
    await page.mouse.click(middlePoint.x ?? selectionCenter.x, middlePoint.y, {
      button: "right",
    });
    await expect(ctxMenu).toBeVisible();
    await expect(
      ctxMenu.getByTestId("editor-context-menu-action-accept-suggestion"),
    ).toContainText("Accept 2 changes");
    await expect(
      ctxMenu.getByTestId("editor-context-menu-action-reject-suggestion"),
    ).toContainText("Reject 2 changes");

    await ctxMenu
      .getByTestId("editor-context-menu-action-reject-suggestion")
      .click();
    await expect(richTextEditor(page)).toContainText("firstold phrase");
    await expect(richTextEditor(page)).toContainText("old sub here.");
    await expect(richTextEditor(page)).toContainText("lastnew anchor.");
    await expect(page.getByTestId("revision-pending")).toHaveText("1");

    // Single Undo restores both rejected changes cleanly.
    await page.getByTestId("revision-undo").click();
    await expect(richTextEditor(page)).toContainText("firstnew phrase");
    await expect(richTextEditor(page)).toContainText("new sub here.");
    await expect(page.getByTestId("revision-pending")).toHaveText("3");

    // 4. Right-click plain untouched text with collapsed selection -> no Accept/Reject items.
    await selectRichText(page, "steady middle");
    const collapsedPoint = await centerPointOfText(page, "steady middle");
    await page.mouse.click(collapsedPoint.x, collapsedPoint.y);
    await page.mouse.click(collapsedPoint.x, collapsedPoint.y, {
      button: "right",
    });
    await expect(ctxMenu).toBeVisible();
    await expect(
      ctxMenu.getByTestId("editor-context-menu-action-accept-suggestion"),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");

    // 5. Switch to Read mode and right-click a pending change -> no Accept/Reject items.
    await page.getByTestId("revision-mode").click();
    await page.getByTestId("revision-mode-read").click();
    const tailPoint = await centerPointOfText(page, "lastnew");
    await page.mouse.click(tailPoint.x, tailPoint.y, { button: "right" });
    await expect(ctxMenu).toBeVisible();
    await expect(
      ctxMenu.getByTestId("editor-context-menu-action-accept-suggestion"),
    ).toHaveCount(0);
  });

  test("bulk accept across mixed reference and native changes keeps exposed text without creating a pending diff @smoke", async ({
    page,
    request,
  }) => {
    const before = [
      "Alpha old.",
      "",
      "Middle steady drop line.",
      "",
      "Omega old.",
      "",
    ].join("\n");
    const after = [
      "Alpha new.",
      "",
      "Middle {++extra ++}{#s1}steady line.",
      "",
      "Omega new.",
      "",
    ].join("\n");

    await page.setViewportSize({ width: 1200, height: 800 });
    await openComparison(
      page,
      request,
      before,
      after,
      project,
      "mixed-exposed",
    );

    await expect(page.getByTestId("revision-pending")).toHaveText("4");
    await expect(
      page.getByTestId("comment-rail-s1-action-accept"),
    ).toBeVisible();

    const selectionCenter = await selectAcrossRichText(page, "Alpha", "extra");
    const ctxMenu = page.getByTestId("editor-context-menu");
    await page.mouse.click(selectionCenter.x, selectionCenter.y, {
      button: "right",
    });
    await expect(ctxMenu).toBeVisible();
    await expect(
      ctxMenu.getByTestId("editor-context-menu-action-accept-suggestion"),
    ).toContainText("Accept 2 changes");
    await ctxMenu
      .getByTestId("editor-context-menu-action-accept-suggestion")
      .click();

    await expect(page.getByTestId("revision-pending")).toHaveText("2");
    await expect(richTextEditor(page)).toContainText("Middle extra steady");
    await expect(page.getByTestId("comment-rail-s1-action-accept")).toHaveCount(
      0,
    );

    await page.getByTestId("revision-undo").click();
    await expect(page.getByTestId("revision-pending")).toHaveText("4");
    await expect(
      page.getByTestId("comment-rail-s1-action-accept"),
    ).toBeVisible();

    const reselectCenter = await selectAcrossRichText(page, "Alpha", "extra");
    await page.mouse.click(reselectCenter.x, reselectCenter.y, {
      button: "right",
    });
    await expect(ctxMenu).toBeVisible();
    await ctxMenu
      .getByTestId("editor-context-menu-action-accept-suggestion")
      .click();
    await expect(page.getByTestId("revision-pending")).toHaveText("2");

    await page.getByTestId("revision-reviewed").click();
    const history = page.getByTestId("revision-reviewed-dialog");
    await expect(history).toBeVisible();
    await history
      .getByTestId("revision-reviewed-entry")
      .filter({ hasText: "extra" })
      .getByTestId("revision-reopen-change")
      .click();
    await expect(history).toBeHidden();

    await expect(page.getByTestId("revision-pending")).toHaveText("3");
    await expect(
      page.getByTestId("comment-rail-s1-action-accept"),
    ).toBeVisible();
  });

  test("un-IDd multi-paragraph CriticMarkup keeps distinct suggestion and comment IDs across paragraphs @smoke", async ({
    page,
    request,
  }) => {
    const markdown = [
      "First {~~old1~>new1~~} item.",
      "",
      "Second {++add2++} and {--del3--} item.",
      "",
      "Third {~~old4~>new4~~}{>>comment one<<} item.",
      "",
      "Fourth {++add5++}{>>comment two<<} item.",
      "",
    ].join("\n");

    await page.setViewportSize({ width: 1200, height: 800 });
    await openDocumentReview(page, request, markdown, project, "unid-multi.md");

    await expect(page.getByTestId("revision-pending")).toHaveText("5");
    const rail = page.getByTestId("document-review-rail");
    await expect(rail).toContainText("comment one");
    await expect(rail).toContainText("comment two");

    // Accepting the first suggestion only resolves 1 of 5 distinct suggestions.
    await page.getByTestId("comment-rail-s1-action-accept").click();
    await expect(page.getByTestId("revision-pending")).toHaveText("4");
    await expect(rail).toContainText("comment one");
    await expect(rail).toContainText("comment two");
  });
});
