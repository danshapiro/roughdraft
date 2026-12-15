import { expect, test, type Page } from "@playwright/test";
import {
  activeCommentDraft,
  codeEditor,
  createMarkdownProject,
  documentSaveStatus,
  fileConflictNotice,
  logE2eEvent,
  openMarkdownFile,
  readCurrentReview,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  setRevisionMode,
  writeProjectFile,
} from "./helpers";

test.describe("CriticMarkup review flows", () => {
  let projectDir: string;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("criticmarkup");
  });

  test.afterEach(async ({ page }) => {
    await page.goto("about:blank");
    removeMarkdownProject(projectDir);
  });

  test("renders an inline comment and keeps its reply in the saved review through reload @smoke", async ({
    page,
  }) => {
    const original = [
      "# Comment Review",
      "",
      'This paragraph has {==target text==}{>>Needs detail<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"}.',
      "",
    ].join("\n");
    const filePath = writeProjectFile(projectDir, "comment.md", original);

    await openMarkdownFile(page, filePath);
    await expect(page.getByTestId("document-review-rail")).toContainText(
      "Needs detail",
    );
    await page.getByTestId("comment-thread-c1").click();
    await page.getByTestId("comment-rail-c1-action-reply").click();
    const { editor, id } = await activeCommentDraft(page);
    await editor.fill("Added context looks good.");
    await page.getByTestId(`comment-rail-${id}-action-save`).click();

    await expect
      .poll(async () => (await readCurrentReview(page)).reviewComments)
      .toContainEqual(
        expect.objectContaining({
          content: "Added context looks good.",
          parentCommentId: "c1",
        }),
      );
    expect(readProjectFile(projectDir, "comment.md")).toBe(original);
    await page.reload();
    await expect(page.getByTestId("comment-thread-c1")).toContainText(
      "Needs detail",
    );
    await expect(page.getByTestId("comment-thread-c1")).toContainText(
      "Added context looks good.",
    );
    expect(await commentAnchor(page, "c1")).toBe("target text");
    expect(readProjectFile(projectDir, "comment.md")).toBe(original);
    logE2eEvent("criticmarkup.reply-saved", { file: "comment.md" });
  });

  test("creates a root comment in the saved review without rewriting Markdown @smoke", async ({
    page,
  }) => {
    const original =
      "# New Comment\n\nThis paragraph has target text to review.\n";
    const filePath = writeProjectFile(projectDir, "new-comment.md", original);
    await openMarkdownFile(page, filePath);
    await selectRichText(page, "target text");
    await page.getByTestId("selection-menu-action-comment").click();
    const { editor, id } = await activeCommentDraft(page);
    await editor.fill("Clarify this phrase.");
    await page.getByTestId(`comment-rail-${id}-action-save`).click();
    await expect
      .poll(async () => (await readCurrentReview(page)).reviewComments)
      .toContainEqual(
        expect.objectContaining({ content: "Clarify this phrase." }),
      );
    const saved = (await readCurrentReview(page)).reviewComments?.find(
      (comment) => comment.content === "Clarify this phrase.",
    );
    if (!saved) throw new Error("The new comment was not saved in the review");
    expect(saved.authorType).toBe("user");
    expect(Number.isFinite(Date.parse(saved.createdAt))).toBe(true);
    expect(readProjectFile(projectDir, "new-comment.md")).toBe(original);
    await page.reload();
    await expect(page.getByTestId(`comment-thread-${saved.id}`)).toContainText(
      "Clarify this phrase.",
    );
    expect(await commentAnchor(page, saved.id)).toBe("target text");
    expect(readProjectFile(projectDir, "new-comment.md")).toBe(original);

    await page.getByTestId(`comment-thread-${saved.id}`).click();
    await page
      .getByTestId(`comment-rail-${saved.id}-action-delete-thread`)
      .click();
    await expect
      .poll(async () => (await readCurrentReview(page)).reviewComments)
      .toEqual([]);
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved to file",
    );
    expect(readProjectFile(projectDir, "new-comment.md")).toBe(original);
    await expect(fileConflictNotice(page)).toHaveCount(0);
    logE2eEvent("criticmarkup.root-comment-saved", {
      file: "new-comment.md",
      commentId: saved.id,
    });
  });

  for (const width of [360, 800, 1440])
    test(`keeps a new comment in view deep in a document at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 750 });
      const paragraphs = Array.from(
        { length: 100 },
        (_, i) =>
          `Paragraph ${i}. This paragraph will wrap across lines when the column changes width.`,
      );
      paragraphs[50] = "This paragraph has target text to review.";
      const filePath = writeProjectFile(
        projectDir,
        "long-comment.md",
        paragraphs.join("\n\n"),
      );

      await openMarkdownFile(page, filePath);
      const target = richTextEditor(page)
        // The modal hides the reading surface from assistive technology.
        .getByRole("paragraph", { includeHidden: true })
        .filter({ hasText: "target text" });
      await target.evaluate((p) => p.scrollIntoView({ block: "center" }));
      await target.dblclick({ position: { x: 12, y: 12 } });
      await expect(target).toBeInViewport();
      const passageTop = () =>
        target.evaluate((p) => p.getBoundingClientRect().top);
      const readingPosition = await passageTop();

      await page.getByTestId("selection-menu-action-comment").click();
      const { editor, id } = await activeCommentDraft(page);
      await expect(editor).toBeFocused();
      await expect(editor).toBeInViewport();
      if (width < 700) {
        const dialog = page
          .locator('[data-comment-thread-container="true"]')
          .filter({ has: editor });
        await expect(dialog).toHaveRole("dialog");
        await expect(dialog).toHaveAccessibleName("Add comment");
        expect(await passageTop()).toBeCloseTo(readingPosition, 0);
      }
      await expect(target).toBeInViewport();

      await editor.fill("Clarify this phrase.");
      await page.getByTestId(`comment-rail-${id}-action-save`).click();
      const saved = page
        .getByTestId("document-review-rail")
        .getByText("Clarify this phrase.");
      await expect(saved).toBeVisible();
      await expect(target).toBeInViewport();
      if (width < 700) {
        expect(await passageTop()).toBeCloseTo(readingPosition, 0);
        // Only a deliberate scroll should take us to the saved thread.
        await saved.scrollIntoViewIfNeeded();
      }
      await expect(saved).toBeInViewport();
    });

  test.describe("Phone comment dialog", () => {
    test.use({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 360, height: 760 },
    });

    test("Save publishes a phone comment before an immediate reload", async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const file = writeProjectFile(
        projectDir,
        "phone.md",
        "My phone comment.\n",
      );
      await openMarkdownFile(page, file);
      await selectRichText(page, "phone");
      await page.getByTestId("selection-menu-action-comment").tap();
      const { editor, id } = await activeCommentDraft(page);
      await expect(editor).toBeFocused();
      await editor.fill("Keep my feedback.");
      await page.getByTestId(`comment-rail-${id}-action-save`).tap();
      await page.reload();
      await expect
        .poll(async () =>
          (await readCurrentReview(page)).reviewComments?.map((c) => c.content),
        )
        .toContain("Keep my feedback.");
    });

    test("keeps a long draft and its controls available through keyboard resize and unfolding", async ({
      page,
    }) => {
      const path = writeProjectFile(
        projectDir,
        "phone.md",
        "Please review this passage.",
      );
      await openMarkdownFile(page, path);
      await selectRichText(page, "this passage");
      await page.getByTestId("selection-menu-action-comment").tap();
      const { editor, id } = await activeCommentDraft(page);
      await expect(editor).toBeFocused();
      const text = "Long comment. ".repeat(80);
      await editor.fill(text);
      await page.setViewportSize({ width: 360, height: 285 });
      const save = page.getByTestId(`comment-rail-${id}-action-save`);
      await expect(save).toBeInViewport({ ratio: 1 });
      await expect(editor).toBeInViewport({ ratio: 1 });
      await page.setViewportSize({ width: 810, height: 700 });
      await expect(editor).toHaveValue(text);
      await expect(editor).toBeFocused();
      await page.getByTestId(`comment-rail-${id}-action-cancel`).tap();
      await expect(editor).toHaveCount(0);
      await expect(page.getByTestId("document-review-rail")).toBeHidden();
    });
  });

  test("animates the in-memory preview layout when its review rail appears and disappears @smoke", async ({
    page,
  }) => {
    // The modern editor reserves its review column. The in-memory preview
    // retains the document/header animation when its first comment appears.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/preview?editor=code");
    const source = codeEditor(page);
    await expect(source).toContainText("Live Preview");
    await source.click();
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+A" : "Control+A",
    );
    await page.keyboard.insertText(
      "# Layout Animation\n\nThis paragraph has target text to review.\n",
    );
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved",
    );
    await page.getByTestId("document-editor-view-toggle").click();
    await expect(richTextEditor(page)).toContainText(
      "This paragraph has target text to review.",
    );
    await expect(page.getByTestId("document-review-rail")).toHaveCount(0);
    await selectRichText(page, "target text");
    await page.getByTestId("selection-menu-action-comment").waitFor();
    const addSamplesPromise = sampleReviewLayoutAnimation(page);
    await page.getByTestId("selection-menu-action-comment").click();
    expect(hasAnimatedReviewLayout(await addSamplesPromise)).toBe(true);
    const { editor, id } = await activeCommentDraft(page);
    await editor.fill("Clarify this phrase.");
    await page.getByTestId(`comment-rail-${id}-action-save`).click();
    await page.getByTestId(`comment-rail-${id}-action-delete-thread`).waitFor();
    const removeSamplesPromise = sampleReviewLayoutAnimation(page);
    await page.getByTestId(`comment-rail-${id}-action-delete-thread`).click();
    expect(hasAnimatedReviewLayout(await removeSamplesPromise)).toBe(true);
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved",
    );
    await expect(page.getByTestId("document-review-rail")).toHaveCount(0);
    await expect(fileConflictNotice(page)).toHaveCount(0);
    await page.getByTestId("document-editor-view-toggle").click();
    await expect(codeEditor(page)).toContainText(
      "This paragraph has target text to review.",
    );
    await expect(codeEditor(page)).not.toContainText("Clarify this phrase.");
    await expect(codeEditor(page)).not.toContainText("{>>");
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage).filter((key) =>
          key.startsWith("roughdraft:"),
        ),
      ),
    ).toEqual([]);
    logE2eEvent("criticmarkup.layout-animation", { route: "/preview" });
  });

  test("shows tooltips for selection menu formatting actions", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "selection-tooltips.md",
      [
        "# Selection Tooltips",
        "",
        "This paragraph has target text to review.",
        "",
      ].join("\n"),
    );

    await openMarkdownFile(page, filePath);
    await selectRichText(page, "target text");

    await page.getByTestId("selection-menu-action-bold").hover();
    await expect(page.getByTestId("selection-menu-action-tooltip")).toHaveText(
      "Bold",
    );

    await expect(
      page.getByTestId("selection-menu-action-suggest-insertion"),
    ).toHaveCount(0);
    await expect(
      page.getByTestId("selection-menu-action-suggest-deletion"),
    ).toHaveCount(0);
    await expect(
      page.getByTestId("selection-menu-action-suggest-replacement"),
    ).toHaveCount(0);

    await page.getByTestId("selection-menu-action-comment").hover();
    await expect(page.getByTestId("selection-menu-action-tooltip")).toHaveCount(
      0,
    );
  });

  test("accepts and rejects suggested changes on disk @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "suggestions.md",
      [
        "# Suggestion Review",
        "",
        'Keep {++clear wording++}{id="s1" by="user" at="2026-04-23T18:00:00.000Z"} here.',
        "",
        'Remove {--drafty --}{id="s2" by="user" at="2026-04-23T18:01:00.000Z"}there.',
        "",
      ].join("\n"),
    );

    await openMarkdownFile(page, filePath);
    await expect(page.locator('[data-critic-change-id="s1"]')).toBeVisible();

    await page.getByTestId("comment-rail-s1-action-accept").click();
    await expect
      .poll(() => readProjectFile(projectDir, "suggestions.md"))
      .toContain("Keep clear wording here.");

    await page.getByTestId("comment-rail-s2-action-reject").click();
    await expect
      .poll(() => readProjectFile(projectDir, "suggestions.md"))
      .toContain("Remove drafty there.");
    expect(readProjectFile(projectDir, "suggestions.md")).not.toContain("{++");
    expect(readProjectFile(projectDir, "suggestions.md")).not.toContain("{--");

    logE2eEvent("criticmarkup.suggestions-applied", {
      file: "suggestions.md",
    });
  });

  test("a later comment edit survives Keep, document Undo and Redo @smoke", async ({
    page,
  }) => {
    const originalFeedback = "Original root feedback";
    const latestFeedback = "Latest saved root feedback";
    const proposal =
      '{~~original~>updated~~}{id="s24" by="AI" at="2026-11-19T05:13:01.272Z"}';
    const source = [
      "# Comment decision history",
      "",
      `Use ${proposal} wording.`,
      "",
      `A {==source anchor==}{>>${originalFeedback}<<}{id="c1" by="AI" at="2026-11-19T05:14:01.272Z"}.`,
      "",
    ].join("\n");
    const acceptedFile =
      "# Comment decision history\n\nUse updated wording.\n\nA source anchor.\n";
    const originalFile = acceptedFile.replace("updated", "original");
    const acceptedReview = source
      .replace(proposal, "updated")
      .replace(originalFeedback, latestFeedback);
    const pendingReview = source.replace(originalFeedback, latestFeedback);
    const filePath = writeProjectFile(
      projectDir,
      "comment-decision-history.md",
      source,
    );
    const thread = page.getByTestId("comment-thread-c1");

    const expectLatestReview = async (markdown: string, kept: boolean) => {
      await expect
        .poll(async () => {
          const review = await readCurrentReview(page);
          return {
            markdown: review.draft?.markdown,
            comment: review.reviewComments?.find(
              (comment) => comment.id === "c1",
            ),
            kept:
              review.draft?.reviewed?.some(
                (change) =>
                  change.decision === "accept" &&
                  change.keptIds?.includes("s24"),
              ) ?? false,
          };
        })
        .toMatchObject({
          markdown,
          comment: { content: latestFeedback, authorType: "ai" },
          kept,
        });
      await expect(thread).toContainText(latestFeedback);
      await expect(thread).not.toContainText(originalFeedback);
    };

    await openMarkdownFile(page, filePath);
    await expect(page.getByTestId("suggestion-thread-s24")).toBeVisible();
    expect(readProjectFile(projectDir, "comment-decision-history.md")).toBe(
      source,
    );
    await page.getByTestId("comment-rail-s24-action-accept").click();
    await expect(page.getByTestId("suggestion-thread-s24")).toHaveCount(0);
    await expect
      .poll(() => readProjectFile(projectDir, "comment-decision-history.md"))
      .toBe(acceptedFile);
    await thread.click();
    await page.getByTestId("comment-rail-c1-action-edit").click();
    await page.getByTestId("comment-rail-c1-editor").fill(latestFeedback);
    await page.getByTestId("comment-rail-c1-action-save").click();
    await expectLatestReview(acceptedReview, true);
    expect(readProjectFile(projectDir, "comment-decision-history.md")).toBe(
      acceptedFile,
    );

    await page.getByTestId("revision-undo").click();
    await expect(page.getByTestId("suggestion-thread-s24")).toBeVisible();
    await expect(
      richTextEditor(page).locator(
        '[data-critic-change-id="s24"][data-critic-change-kind="substitution-old"]',
      ),
    ).toHaveText("original");
    await expect(
      richTextEditor(page).locator(
        '[data-critic-change-id="s24"][data-critic-change-kind="substitution-new"]',
      ),
    ).toHaveText("updated");
    await expectLatestReview(pendingReview, false);
    await expect
      .poll(() => readProjectFile(projectDir, "comment-decision-history.md"))
      .toBe(originalFile);

    await page.getByTestId("revision-redo").click();
    await expect(page.getByTestId("suggestion-thread-s24")).toHaveCount(0);
    await expect(richTextEditor(page)).toContainText("Use updated wording.");
    await expectLatestReview(acceptedReview, true);
    await expect
      .poll(() => readProjectFile(projectDir, "comment-decision-history.md"))
      .toBe(acceptedFile);
    await expect(fileConflictNotice(page)).toHaveCount(0);
    await page.reload();
    await expectLatestReview(acceptedReview, true);
    await expect(page.getByTestId("suggestion-thread-s24")).toHaveCount(0);
    expect(readProjectFile(projectDir, "comment-decision-history.md")).toBe(
      acceptedFile,
    );
    logE2eEvent("criticmarkup.comment-kept-through-document-history", {
      file: "comment-decision-history.md",
      commentId: "c1",
      changeId: "s24",
    });
  });

  test("reverting a suggested replacement with a trailing space preserves the original space", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "space-boundary.md",
      "ABC xyz\n",
    );
    await openMarkdownFile(page, filePath);
    await setRevisionMode(page, "Suggest");
    await selectRichText(page, "ABC");
    await page.keyboard.type("foo ");
    await expect
      .poll(async () => (await readCurrentReview(page)).draft?.markdown)
      .toContain("{~~ABC~>foo ~~}");
    await page.reload();
    await page.getByTestId(/^comment-rail-.*-action-reject$/).click();
    await expect
      .poll(() => readProjectFile(projectDir, "space-boundary.md"))
      .toBe("ABC xyz\n");
    await expect(richTextEditor(page)).toContainText("ABC xyz");
  });
});

async function commentAnchor(page: Page, id: string) {
  return richTextEditor(page)
    .locator(".comment-anchor[data-comment-ids]")
    .evaluateAll(
      (spans, commentId) =>
        spans
          .filter((span) =>
            JSON.parse(span.getAttribute("data-comment-ids") ?? "[]").includes(
              commentId,
            ),
          )
          .map((span) => span.textContent)
          .join(""),
      id,
    );
}

type ReviewLayoutAnimationSample = {
  shellAnimating: boolean;
  headerAnimating: boolean;
  shellTranslateX: number;
  headerTranslateX: number;
};

async function sampleReviewLayoutAnimation(page: Page) {
  return page.evaluate(async () => {
    const readTranslateX = (element: Element | null) => {
      if (!(element instanceof HTMLElement)) return 0;
      const transform = getComputedStyle(element).transform;
      if (transform === "none") return 0;
      return new DOMMatrixReadOnly(transform).m41;
    };
    const samples: ReviewLayoutAnimationSample[] = [];
    const waitingStartedAt = performance.now();
    let animationStartedAt: number | null = null;

    // Playwright may wait for the target to settle before clicking. Arm the
    // sampler first, then give the actual animation its own observation window.
    while (
      performance.now() - waitingStartedAt < 5_000 &&
      (animationStartedAt === null ||
        performance.now() - animationStartedAt < 500)
    ) {
      const shell = document.querySelector(
        '[data-testid="document-page-shell"]',
      );
      const header = document.querySelector(
        '[data-testid="document-page-header"]',
      );
      const sample = {
        shellAnimating:
          shell instanceof HTMLElement &&
          shell.classList.contains("review-layout-grid--animating"),
        headerAnimating:
          header instanceof HTMLElement &&
          header.classList.contains("review-layout-grid--animating"),
        shellTranslateX: readTranslateX(shell),
        headerTranslateX: readTranslateX(header),
      };
      samples.push(sample);
      if (
        animationStartedAt === null &&
        (sample.shellAnimating || sample.headerAnimating)
      ) {
        animationStartedAt = performance.now();
      }
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }

    return samples;
  });
}

function hasAnimatedReviewLayout(samples: ReviewLayoutAnimationSample[]) {
  return samples.some(
    (sample) =>
      sample.shellAnimating &&
      sample.headerAnimating &&
      Math.abs(sample.shellTranslateX) > 1 &&
      Math.abs(sample.headerTranslateX) > 1,
  );
}
