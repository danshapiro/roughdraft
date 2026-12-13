import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import type { ComparisonReviewData } from "../src/comparison-types";

/** Newly opened drafts have private identities, independent of saved ID order. */
export async function activeCommentDraft(page: Page) {
  const editor = page.getByTestId(/^comment-rail-.+-editor$/);
  await expect(editor).toHaveCount(1);
  const hook = await editor.getAttribute("data-testid");
  const match = /^comment-rail-(.+)-editor$/.exec(hook ?? "");
  if (!match) throw new Error("The active comment has no review identity");
  return { editor, id: match[1] };
}

export function createMarkdownProject(label: string) {
  const temporaryRoot = fileURLToPath(
    new URL("../../../.test-tmp/", import.meta.url),
  );
  fs.mkdirSync(temporaryRoot, { recursive: true });
  return fs.mkdtempSync(path.join(temporaryRoot, `roughdraft-${label}-`));
}

export function removeMarkdownProject(projectDir: string) {
  fs.rmSync(projectDir, { recursive: true, force: true });
}

export function writeProjectFile(
  projectDir: string,
  relativePath: string,
  content: string | Buffer,
) {
  const absolutePath = path.join(projectDir, relativePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content);
  return absolutePath;
}

export function readProjectFile(projectDir: string, relativePath: string) {
  return fs.readFileSync(path.join(projectDir, relativePath), "utf8");
}

export async function openMarkdownFile(
  page: Page,
  absolutePath: string,
  editor?: "rich-text" | "code",
) {
  const params = new URLSearchParams({ path: absolutePath });
  await page.goto(`/?${params.toString()}`);
  await expect(page.getByTestId("revision-mode")).toBeVisible();
  await expect(page).toHaveURL(/[?&]comparison=/);
  if (editor === "code") {
    await setRevisionMode(page, "Edit");
    await setRevisionFormat(page, "code");
  } else if (editor === "rich-text") {
    await setRevisionFormat(page, "rich-text");
  }
}

export async function setRevisionMode(
  page: Page,
  mode: "Read" | "Edit" | "Suggest",
) {
  const trigger = page.getByTestId("revision-mode");
  await expect(trigger).toBeVisible();
  if ((await trigger.textContent())?.trim() !== mode) {
    await trigger.click();
    await page.getByTestId(`revision-mode-${mode.toLowerCase()}`).click();
  }
  await expect(trigger).toHaveText(mode);
}

export async function setRevisionFormat(
  page: Page,
  format: "rich-text" | "code",
) {
  const toggle = page.getByTestId("revision-format");
  const inOverflow = !(await toggle.isVisible());
  if (inOverflow) await page.getByTestId("revision-more").click();
  const sourceShown = (await toggle.getAttribute("aria-pressed")) === "true";
  if (sourceShown !== (format === "code")) await toggle.click();
  else if (inOverflow) await page.getByTestId("revision-more").click();
  await expect(
    format === "code" ? codeEditor(page) : richTextEditor(page),
  ).toBeVisible();
}

/** Linked file routes replace their path with the actual persisted review ID. */
export async function readCurrentReview(
  page: Page,
): Promise<ComparisonReviewData> {
  await expect(page).toHaveURL(/[?&]comparison=/);
  const current = new URL(page.url());
  const id = current.searchParams.get("comparison");
  if (!id) throw new Error("The editor has no saved review identity");
  const response = await page.request.get(
    new URL(`api/comparisons/${encodeURIComponent(id)}`, current).toString(),
  );
  await expect(response).toBeOK();
  return response.json();
}

export function codeEditor(page: Page) {
  return page
    .getByTestId(/^(revision-markdown|markdown-code-editor)$/)
    .locator(".cm-content");
}

export function richTextEditor(page: Page) {
  return page.getByTestId("rich-text-editor").locator(".ProseMirror");
}

export function documentSaveStatus(page: Page) {
  return page.getByTestId(/^(revision-file-status|document-save-status)$/);
}

export function fileConflictNotice(page: Page) {
  return page.getByTestId(/^(revision-conflict|file-conflict-notice)$/);
}

export async function appendInCodeEditor(page: Page, text: string) {
  const editor = codeEditor(page);
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+End" : "Control+End",
  );
  await page.keyboard.type(text);
}

export async function selectRichText(page: Page, text: string) {
  await richTextEditor(page).focus();
  await page.evaluate((targetText) => {
    const editor = document.querySelector(".ProseMirror");
    if (!editor) {
      throw new Error("Could not find rich-text editor");
    }

    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();

    while (node) {
      const index = node.textContent?.indexOf(targetText) ?? -1;

      if (index >= 0) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + targetText.length);

        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);

        document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
        return;
      }

      node = walker.nextNode();
    }

    throw new Error(`Could not find text "${targetText}"`);
  }, text);
}

/** Chromium's own menu isn't in the DOM. Read the event after every handler has run. */
export async function expectNativeMenu(
  page: Page,
  point: { x: number; y: number },
) {
  const readMenu = await richTextEditor(page).evaluateHandle((editor) => {
    let menu: Event | undefined;
    editor.addEventListener(
      "contextmenu",
      (event) => {
        menu = event;
      },
      { capture: true, once: true },
    );
    return () => menu?.defaultPrevented;
  });
  await page.mouse.click(point.x, point.y, { button: "right" });
  const canceled = await readMenu.evaluate((read) => read());
  await readMenu.dispose();
  logE2eEvent("editor.right-click", { canceled, ...point });
  expect(
    canceled,
    "The editor should receive and allow the browser context menu",
  ).toBe(false);
}

export function logE2eEvent(event: string, data: Record<string, unknown> = {}) {
  const file = process.env.THOUGHTFUL_SLOG_FILE;
  if (!file) return;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      ts: new Date().toISOString(),
      runId: process.env.THOUGHTFUL_SLOG_RUN_ID ?? "manual",
      source: "packages/app/e2e",
      event,
      data,
    })}\n`,
  );
}
