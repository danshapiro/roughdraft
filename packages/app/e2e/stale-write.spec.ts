import fs from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  appendInCodeEditor,
  codeEditor,
  createMarkdownProject,
  documentSaveStatus,
  fileConflictNotice,
  logE2eEvent,
  openMarkdownFile,
  readCurrentReview,
  readProjectFile,
  removeMarkdownProject,
  writeProjectFile,
} from "./helpers";

const modifier = process.platform === "darwin" ? "Meta" : "Control";
const original = "# Conflict\n\nOriginal body.\n";
const external = "# Conflict\n\nExternal body.\n";

test.describe("stale writes", () => {
  let projectDir: string;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("stale-write");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
  });

  async function conflictingWrite(
    page: Page,
    filename: string,
    local: string,
    options: {
      original?: string;
      external?: string;
      manual?: boolean;
      timestamp?: Date;
    } = {},
  ) {
    const initial = options.original ?? original;
    const incoming = options.external ?? external;
    const filePath = writeProjectFile(projectDir, filename, initial);
    if (options.timestamp)
      fs.utimesSync(filePath, options.timestamp, options.timestamp);
    await openMarkdownFile(page, filePath, "code");
    // CodeMirror renders separate, virtualized lines. Its DOM textContent is
    // not the full source string; verify the loaded bytes through the review.
    await expect(codeEditor(page)).toContainText(initial.split("\n")[0]);
    const opened = await readCurrentReview(page);
    expect(opened.afterText).toBe(initial);
    expect(readProjectFile(projectDir, filename)).toBe(initial);
    const { id } = opened;
    const saveRoute = `**/api/comparisons/${id}/reconcile`;
    let captured = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(saveRoute, async (route) => {
      if (!captured && route.request().postDataJSON().writeFile) {
        captured = true;
        await held;
      }
      await route.continue();
    });
    try {
      await codeEditor(page).click();
      await page.keyboard.press(`${modifier}+A`);
      await page.keyboard.insertText(local);
      if (options.manual) await page.keyboard.press(`${modifier}+S`);
      await expect.poll(() => captured).toBe(true);

      // Change the same passage after this tab has submitted its older file
      // version. The real reconcile and file watcher must preserve the overlap.
      const before = fs.statSync(filePath);
      fs.writeFileSync(filePath, incoming);
      if (options.timestamp) {
        fs.utimesSync(filePath, options.timestamp, options.timestamp);
        const after = fs.statSync(filePath);
        expect(after.size).toBe(before.size);
        expect(after.mtimeMs).toBe(before.mtimeMs);
        expect(after.ino).toBe(before.ino);
      }
      release();
      await expect(fileConflictNotice(page)).toBeVisible();
      await expect(page.getByTestId("revision-overwrite")).toBeVisible();
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Review update",
      );
      expect(readProjectFile(projectDir, filename)).toBe(incoming);
      await expect(codeEditor(page)).toContainText(
        local.trimEnd().split("\n").at(-1) ?? "",
      );
      return filePath;
    } finally {
      release();
      await page.unroute(saveRoute);
    }
  }

  test("surfaces a save conflict when the file changed externally @smoke", async ({
    page,
  }) => {
    await conflictingWrite(page, "conflict.md", "# Conflict\n\nLocal body.\n");
    await expect(page.getByTestId("revision-discard")).toBeVisible();
    await expect(page.getByTestId("revision-save-separately")).toBeVisible();
    await expect(fileConflictNotice(page)).toContainText(
      "Your changes are saved in a recovery copy.",
    );

    // Keeping the conflict open allows more local typing; it must not grant
    // permission to replace the other editor's file.
    await appendInCodeEditor(page, "\nStill local.\n");
    await expect(codeEditor(page)).toContainText("Local body.");
    await expect(codeEditor(page)).toContainText("Still local.");
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Review update",
    );
    expect(readProjectFile(projectDir, "conflict.md")).toBe(external);
    await page.getByTestId("revision-compare-changes").click();
    const comparison = page.getByTestId("revision-compare-dialog");
    await expect(comparison).toContainText("Local");
    await expect(comparison).toContainText("External");
    await page.getByTestId("revision-compare-done").click();

    logE2eEvent("stale-write.conflict-surfaced", {
      file: "conflict.md",
    });
  });

  test("overwrite after conflict marks the current draft saved", async ({
    page,
  }) => {
    const local = "# Conflict\n\nLocal overwrite body.\n";
    const filePath = await conflictingWrite(
      page,
      "overwrite-conflict.md",
      local,
    );
    await page.getByTestId("revision-overwrite").click();
    const confirmation = page.getByTestId("revision-resolve-dialog");
    await expect(
      confirmation.getByTestId("revision-compare-source"),
    ).toHaveText(["Local", "External"]);
    expect(readProjectFile(projectDir, "overwrite-conflict.md")).toBe(external);
    await confirmation.getByTestId("revision-resolve-confirm").click();

    await expect
      .poll(() => readProjectFile(projectDir, "overwrite-conflict.md"))
      .toBe(local);
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved to file",
    );
    await expect(fileConflictNotice(page)).toHaveCount(0);
    expect((await readCurrentReview(page)).draft?.cleanMarkdown).toBe(local);

    logE2eEvent("stale-write.overwrite-saved", {
      file: "overwrite-conflict.md",
      size: fs.statSync(filePath).size,
    });
  });

  test("manual save preserves expected-version conflict behavior", async ({
    page,
  }) => {
    await conflictingWrite(
      page,
      "manual-conflict.md",
      "# Conflict\n\nLocal body.\n",
      {
        manual: true,
      },
    );
    await expect(fileConflictNotice(page)).toContainText("overlapping");
    await expect(page.getByTestId("revision-discard")).toBeVisible();
    await expect(page.getByTestId("revision-overwrite")).toBeVisible();
    expect(readProjectFile(projectDir, "manual-conflict.md")).toBe(external);

    logE2eEvent("stale-write.manual-conflict", {
      file: "manual-conflict.md",
    });
  });

  test("rejects autosave after outside content changes with the same size and modification time", async ({
    page,
  }) => {
    await conflictingWrite(
      page,
      "metadata-conflict.md",
      "# Conflict\n\nLocal body.\n",
      {
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
      },
    );
    expect(readProjectFile(projectDir, "metadata-conflict.md")).toBe(external);

    logE2eEvent("stale-write.metadata-conflict-surfaced", {
      file: "metadata-conflict.md",
    });
  });

  test("keeps explanatory conflict choices reachable while scrolled in a long document", async ({
    page,
  }) => {
    const longBody = Array.from(
      { length: 120 },
      (_, index) => `Paragraph ${index + 1}: local review text.`,
    ).join("\n\n");
    const initial = `# Long conflict\n\n${longBody}\n`;
    const local = initial.replace(
      "Paragraph 120: local review text.",
      "Local draft at the bottom.",
    );
    await conflictingWrite(page, "long-conflict.md", local, {
      original: initial,
      external: "# Long conflict\n\nExternal body from another editor.\n",
    });
    await page.evaluate(() =>
      window.scrollTo(0, document.documentElement.scrollHeight),
    );
    const attention = page.getByTestId("revision-update-attention");
    await expect(attention).toBeInViewport();
    await attention.click();
    const dialog = page.getByTestId("revision-update-dialog");
    await expect(dialog).toContainText(
      "Only overlapping changes are replaced; unrelated changes are kept.",
    );
    await expect(dialog).toContainText(
      "Your changes are saved in a recovery copy.",
    );
    for (const name of [
      "revision-discard",
      "revision-save-separately",
      "revision-overwrite",
    ]) {
      const action = dialog.getByTestId(name);
      await action.scrollIntoViewIfNeeded();
      await expect(action).toBeEnabled();
      await expect(action).toBeInViewport();
    }
  });

  test("keeps conflict attention and file identity from overlapping on desktop and phone", async ({
    page,
  }) => {
    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      const filename = `layout-conflict-${viewport.width}.md`;
      // The viewport suffix is outside the overlapping word. Discard must
      // retain that independent local insertion in the incoming version.
      const resolved = `# Conflict\n\nExternal body ${viewport.width}.\n`;
      await conflictingWrite(
        page,
        filename,
        `# Conflict\n\nLocal body ${viewport.width}.\n`,
      );
      const attention = page.getByTestId("revision-update-attention");
      const identity = page.getByTestId("revision-path");
      await expect(attention).toBeInViewport();
      const conflictBox = await attention.boundingBox();
      const identityBox = await identity.boundingBox();
      expect(conflictBox).not.toBeNull();
      expect(identityBox).not.toBeNull();
      if (!conflictBox || !identityBox)
        throw new Error(
          "Expected conflict attention and document identity bounds",
        );
      const intersects =
        conflictBox.x < identityBox.x + identityBox.width &&
        conflictBox.x + conflictBox.width > identityBox.x &&
        conflictBox.y < identityBox.y + identityBox.height &&
        conflictBox.y + conflictBox.height > identityBox.y;
      expect(intersects).toBe(false);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        ),
      ).toBeLessThanOrEqual(1);

      await expect(fileConflictNotice(page)).toContainText(
        "Your changes are saved in a recovery copy.",
      );
      await attention.click();
      const dialog = page.getByTestId("revision-update-dialog");
      await expect(dialog).toBeVisible();
      for (const name of [
        "revision-discard",
        "revision-save-separately",
        "revision-overwrite",
      ]) {
        const action = dialog.getByTestId(name);
        // A trial click performs the user's scroll/actionability checks and
        // reacquires a button replaced while the conflict finishes updating.
        await action.click({ trial: true });
        await expect(action).toBeEnabled();
        await expect(action).toBeInViewport();
        const bounds = await action.boundingBox();
        if (!bounds) throw new Error("A conflict action has no visible bounds");
        expect(bounds.height).toBeGreaterThanOrEqual(44);
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
      }
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByTestId("revision-discard").click();
      await page.getByTestId("revision-resolve-confirm").click();
      await expect(fileConflictNotice(page)).toHaveCount(0);
      await expect(codeEditor(page)).toContainText(
        `External body ${viewport.width}.`,
      );
      expect(readProjectFile(projectDir, filename)).toBe(resolved);
    }
  });
});
