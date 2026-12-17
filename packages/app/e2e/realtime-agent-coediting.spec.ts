import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import {
  createMarkdownProject,
  documentSaveStatus,
  fileConflictNotice,
  logE2eEvent,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  writeProjectFile,
} from "./helpers";

const apiPort = Number(process.env.API_PORT ?? 4317);
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const api = `${apiOrigin}/api/comparisons`;
const cliEntryPath = fileURLToPath(
  new URL("../../server/bin/roughdraft.mjs", import.meta.url),
);
const headers = { Connection: "close" };
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function atomicWriteMarkdown(targetPath: string, content: string) {
  const staging = path.join(
    path.dirname(targetPath),
    `.agent-edit-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  fs.writeFileSync(staging, content);
  fs.renameSync(staging, targetPath);
}

async function runCliRead(reviewId: string, stateDir: string) {
  const startedAt = performance.now();
  const child = spawn(
    process.execPath,
    [
      cliEntryPath,
      "comparison",
      `${apiOrigin}/?comparison=${reviewId}`,
      "--read",
      "--no-open",
      "--json",
    ],
    {
      cwd: path.dirname(cliEntryPath),
      env: {
        ...process.env,
        ROUGHDRAFT_HOST: "",
        ROUGHDRAFT_PUBLIC_URL: "",
        ROUGHDRAFT_STATE_DIR: stateDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const durationMs = Math.round(performance.now() - startedAt);
  expect(code, `CLI read failed: ${stderr}`).toBe(0);
  const events = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { durationMs, comparison: events[0]?.comparison };
}

async function expectResponsiveHealth(page: Page, expectedTexts: string[]) {
  const editor = richTextEditor(page);
  for (const text of expectedTexts) {
    await expect(editor).toContainText(text);
  }
  const metrics = await page.evaluate(() => {
    const prose = document.querySelector(".ProseMirror");
    const fontSize = prose
      ? Number.parseFloat(getComputedStyle(prose).fontSize)
      : 0;
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      fontSize,
    };
  });
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(metrics.fontSize).toBeGreaterThanOrEqual(16);
}

test.describe("realtime human and agent co-editing", () => {
  test("propagates agent disk edits into the open editor immediately and human edits back to disk and CLI reads while preserving comments, suggestions, and selection", async ({
    page,
    request,
  }) => {
    const project = createMarkdownProject("realtime-bidirectional");
    try {
      writeProjectFile(project, "diagram.png", TINY_PNG);
      const initialDisk =
        "# Synthetic Collaboration Guide\n\n![Architecture](diagram.png)\n\nFirst paragraph with selected anchor phrase for review.\n\nSecond paragraph with replaceable wording here.\n\nThird paragraph awaiting agent revision.\n";
      const target = writeProjectFile(project, "guide.md", initialDisk);
      const opened = await request.post(`${api}/document`, {
        headers,
        data: {
          targetPath: target,
          autosave: target,
          title: "Synthetic collaboration guide",
        },
      });
      await expect(opened).toBeOK();
      const created = await opened.json();

      const comment = {
        id: "c1",
        changeId: "document",
        content: "Check clarity here.",
        createdAt: "2026-01-01T00:00:00.000Z",
        authorType: "user",
        authorId: "reviewer",
      };
      const seededMarkdown =
        '# Synthetic Collaboration Guide\n![Architecture](diagram.png)\n\nFirst paragraph with {==selected anchor phrase==}{>>Check clarity here.<<}{#c1} for review.\n\nSecond paragraph with {~~replaceable wording~>polished phrasing~~}{#s1} here.\n\nThird paragraph awaiting agent revision.\n\n---\ncomments:\n  c1:\n    by: reviewer\n    at: "2026-01-01T00:00:00.000Z"\nsuggestions:\n  s1:\n    by: AI\n    at: "2026-01-01T00:00:00.000Z"\n';
      const seeded = await request.post(`${api}/${created.id}/draft`, {
        headers,
        data: {
          revision: created.revision,
          markdown: seededMarkdown,
          cleanMarkdown: initialDisk,
          decisions: {},
          reviewComments: [comment],
        },
      });
      await expect(seeded).toBeOK();

      await page.goto(`/?comparison=${created.id}`);
      const editor = richTextEditor(page);
      await expect(editor).toBeVisible();
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      // Anchor selection in paragraph 1 before agent updates paragraph 3.
      await selectRichText(page, "selected anchor phrase");
      const urlBeforeAgentEdit = page.url();

      // 1. Agent atomically edits bound file on disk while browser editor is open.
      const agentStart = performance.now();
      const agentUpdatedDisk = initialDisk.replace(
        "Third paragraph awaiting agent revision.",
        "Third paragraph updated atomically by agent.",
      );
      atomicWriteMarkdown(target, agentUpdatedDisk);

      await expect(editor).toContainText(
        "Third paragraph updated atomically by agent.",
      );
      const agentToEditorMs = Math.round(performance.now() - agentStart);
      expect(page.url()).toBe(urlBeforeAgentEdit);
      await expect(fileConflictNotice(page)).toHaveCount(0);
      await expect(page.getByTestId("comment-thread-c1")).toBeVisible();
      await expect(editor).toContainText("polished phrasing");

      const selectionText = await page.evaluate(
        () => window.getSelection()?.toString() ?? "",
      );
      expect(selectionText).toContain("selected anchor phrase");

      // 2. Human edits paragraph 1 in the open editor and verifies disk + CLI read.
      await selectRichText(page, "for review.");
      await page.keyboard.press("ArrowRight");
      const humanStart = performance.now();
      await page.keyboard.type(" Added human note.");

      await expect
        .poll(() => fs.readFileSync(target, "utf8"))
        .toContain("Added human note.");
      const editorToDiskMs = Math.round(performance.now() - humanStart);
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      const cliRead = await runCliRead(
        created.id,
        path.join(project, "cli-state"),
      );
      expect(cliRead.comparison).toMatchObject({
        targetChanged: false,
        liveSourceChanged: false,
        savedText: expect.stringContaining("Added human note."),
        draft: {
          cleanMarkdown: expect.stringContaining(
            "Third paragraph updated atomically by agent.",
          ),
        },
        reviewComments: [expect.objectContaining({ id: "c1" })],
      });
      expect(cliRead.comparison.savedText).toContain(
        "Third paragraph updated atomically by agent.",
      );
      logE2eEvent("realtime.bidirectional-latencies", {
        agentToEditorMs,
        editorToDiskMs,
        cliReadMs: cliRead.durationMs,
      });
    } finally {
      removeMarkdownProject(project);
    }
  });

  test("preserves simultaneous human typing, clean block-separator parity, and safe Undo during concurrent agent disk writes", async ({
    page,
    request,
  }) => {
    const project = createMarkdownProject("realtime-simultaneous");
    let releaseReconcile = () => {};
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    try {
      writeProjectFile(project, "diagram.png", TINY_PNG);
      const initialDisk =
        "# Synthetic Guide\n\n![Architecture](diagram.png)\n\nParagraph one baseline.\n\nParagraph two spacer.\n\nParagraph three baseline.\n";
      const target = writeProjectFile(project, "guide.md", initialDisk);
      const opened = await request.post(`${api}/document`, {
        headers,
        data: {
          targetPath: target,
          autosave: target,
          title: "Simultaneous edits guide",
        },
      });
      await expect(opened).toBeOK();
      const created = await opened.json();

      await page.goto(`/?comparison=${created.id}`);
      const editor = richTextEditor(page);
      await expect(editor).toBeVisible();
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      // Pause the browser's first Paragraph 1 /reconcile briefly so both edits overlap in flight.
      let intercepted = false;
      await page.route(
        `**/api/comparisons/${created.id}/reconcile`,
        async (route) => {
          if (
            !intercepted &&
            route.request().postDataJSON()?.draft?.markdown?.includes("alpha")
          ) {
            intercepted = true;
            await reconcileGate;
          }
          await route.continue();
        },
      );

      await selectRichText(page, "Paragraph one baseline.");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.insertText(" alpha");
      await expect.poll(() => intercepted).toBe(true);

      // Agent updates Paragraph 3 while human's Paragraph 1 save is in flight and typing continues.
      atomicWriteMarkdown(
        target,
        initialDisk.replace(
          "Paragraph three baseline.",
          "Paragraph three written concurrently by agent.",
        ),
      );
      await page.keyboard.insertText(" omega");
      releaseReconcile();

      await expect(editor).toContainText("Paragraph one baseline. alpha omega");
      await expect(editor).toContainText(
        "Paragraph three written concurrently by agent.",
      );
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      // Second sequential agent edit while human edits again without gate.
      atomicWriteMarkdown(
        target,
        fs
          .readFileSync(target, "utf8")
          .replace(
            "Paragraph three written concurrently by agent.",
            "Paragraph three second agent edit.",
          ),
      );
      await expect(editor).toContainText("Paragraph three second agent edit.");
      await selectRichText(page, "alpha omega");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.type(" tail");

      await expect(editor).toContainText(
        "Paragraph one baseline. alpha omega tail",
      );
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      const convergedDisk = fs.readFileSync(target, "utf8");
      expect(convergedDisk).toContain(
        "# Synthetic Guide\n\n![Architecture](diagram.png)",
      );
      expect(convergedDisk).toContain(
        "Paragraph one baseline. alpha omega tail",
      );
      expect(convergedDisk).toContain("Paragraph three second agent edit.");

      const cliRead = await runCliRead(
        created.id,
        path.join(project, "cli-state"),
      );
      expect(cliRead.comparison.savedText).toBe(convergedDisk);

      // Human Undo reverts recent human typing without erasing the agent paragraph.
      await editor.focus();
      await page.keyboard.press(
        process.platform === "darwin" ? "Meta+z" : "Control+z",
      );
      await expect(editor).not.toContainText("alpha omega tail");
      await expect(editor).toContainText("Paragraph three second agent edit.");
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );
      expect(fs.readFileSync(target, "utf8")).toContain(
        "Paragraph three second agent edit.",
      );
    } finally {
      releaseReconcile();
      removeMarkdownProject(project);
    }
  });

  test("surfaces genuine same-passage conflicts without silent loss and converges after resolution", async ({
    page,
    request,
  }) => {
    const project = createMarkdownProject("realtime-conflict");
    let releaseReconcile = () => {};
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    try {
      const initialDisk =
        "# Conflict Test\n\nShared sentence original.\n\nUntouched closing paragraph.\n";
      const target = writeProjectFile(project, "conflict.md", initialDisk);
      const opened = await request.post(`${api}/document`, {
        headers,
        data: {
          targetPath: target,
          autosave: target,
          title: "Conflict test guide",
        },
      });
      await expect(opened).toBeOK();
      const created = await opened.json();

      await page.goto(`/?comparison=${created.id}`);
      const editor = richTextEditor(page);
      await expect(editor).toBeVisible();
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      let intercepted = false;
      await page.route(
        `**/api/comparisons/${created.id}/reconcile`,
        async (route) => {
          if (
            !intercepted &&
            route.request().postDataJSON()?.draft?.markdown?.includes("human")
          ) {
            intercepted = true;
            await reconcileGate;
          }
          await route.continue();
        },
      );

      await selectRichText(page, "Shared sentence original.");
      await page.keyboard.insertText("Shared sentence human edit.");
      await expect.poll(() => intercepted).toBe(true);

      atomicWriteMarkdown(
        target,
        initialDisk.replace(
          "Shared sentence original.",
          "Shared sentence agent edit.",
        ),
      );
      releaseReconcile();

      await expect(page.getByTestId("revision-conflict")).toBeVisible();
      // Disk keeps the agent edit rather than being overwritten silently.
      expect(fs.readFileSync(target, "utf8")).toContain(
        "Shared sentence agent edit.",
      );
      await expect(editor).toContainText("Shared sentence human edit.");

      await page.getByTestId("revision-compare-changes").click();
      const compareDialog = page.getByTestId("revision-compare-dialog");
      await expect(compareDialog).toContainText("human");
      await expect(compareDialog).toContainText("agent");
      await page.getByTestId("revision-compare-done").click();

      await page.getByTestId("revision-overwrite").click();
      await page.getByTestId("revision-resolve-confirm").click();
      await expect(page.getByTestId("revision-conflict")).toHaveCount(0);
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );
      expect(fs.readFileSync(target, "utf8")).toContain(
        "Shared sentence human edit.",
      );
    } finally {
      releaseReconcile();
      removeMarkdownProject(project);
    }
  });

  test("catches up automatically after background visibility and SSE reconnect without losing edits", async ({
    page,
    request,
  }) => {
    const project = createMarkdownProject("realtime-reconnect");
    try {
      const initialDisk =
        "# Reconnect Guide\n\nParagraph one stays local.\n\nParagraph two awaits reconnect.\n";
      const target = writeProjectFile(project, "reconnect.md", initialDisk);
      const opened = await request.post(`${api}/document`, {
        headers,
        data: {
          targetPath: target,
          autosave: target,
          title: "Reconnect test",
        },
      });
      await expect(opened).toBeOK();
      const created = await opened.json();

      await page.goto(`/?comparison=${created.id}`);
      const editor = richTextEditor(page);
      await expect(editor).toBeVisible();
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      // Pause live event stream while tab is backgrounded and offline.
      await page.route("**/api/comparisons/events*", (route) => route.abort());
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("offline"));
      });

      atomicWriteMarkdown(
        target,
        initialDisk.replace(
          "Paragraph two awaits reconnect.",
          "Paragraph two arrived while disconnected.",
        ),
      );

      await selectRichText(page, "Paragraph one stays local.");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.type(" (local edit)");

      await page.unroute("**/api/comparisons/events*");
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("online"));
      });

      await expect(editor).toContainText(
        "Paragraph two arrived while disconnected.",
      );
      await expect(editor).toContainText(
        "Paragraph one stays local. (local edit)",
      );
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );
      const finalDisk = fs.readFileSync(target, "utf8");
      expect(finalDisk).toContain("Paragraph one stays local. (local edit)");
      expect(finalDisk).toContain("Paragraph two arrived while disconnected.");
    } finally {
      removeMarkdownProject(project);
    }
  });

  test("stays readable and interactive across Galaxy Fold 8 Ultra cover, unfolded portrait, and landscape viewports", async ({
    page,
    request,
  }) => {
    const project = createMarkdownProject("realtime-fold-ux");
    try {
      const initialDisk =
        "# Fold Viewport Guide\n\nPrimary paragraph stays legible.\n\nTarget sentence original.\n\nBottom paragraph for agent updates.\n";
      const target = writeProjectFile(project, "fold.md", initialDisk);
      const opened = await request.post(`${api}/document`, {
        headers,
        data: {
          targetPath: target,
          autosave: target,
          title: "Fold UX test",
        },
      });
      await expect(opened).toBeOK();
      const created = await opened.json();

      // 1. Folded narrow cover screen (360x800).
      await page.setViewportSize({ width: 360, height: 800 });
      await page.goto(`/?comparison=${created.id}`);
      const editor = richTextEditor(page);
      await expect(editor).toBeVisible();
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      await selectRichText(page, "Primary paragraph stays legible.");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.type(" (cover)");
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved to file",
      );

      const step1 = fs
        .readFileSync(target, "utf8")
        .replace(
          "Bottom paragraph for agent updates.",
          "Bottom paragraph updated on cover.",
        );
      atomicWriteMarkdown(target, step1);
      await expectResponsiveHealth(page, [
        "(cover)",
        "Bottom paragraph updated on cover.",
      ]);

      // 2. Unfold to inner portrait (884x1104).
      await page.setViewportSize({ width: 884, height: 1104 });
      const step2 = fs
        .readFileSync(target, "utf8")
        .replace(
          "Bottom paragraph updated on cover.",
          "Bottom paragraph updated unfolded.",
        );
      atomicWriteMarkdown(target, step2);
      await expectResponsiveHealth(page, [
        "(cover)",
        "Bottom paragraph updated unfolded.",
      ]);

      // 3. Rotate to inner landscape (1104x884).
      await page.setViewportSize({ width: 1104, height: 884 });
      await expectResponsiveHealth(page, [
        "(cover)",
        "Bottom paragraph updated unfolded.",
      ]);

      // 4. Fold back to 360x800 and verify conflict controls remain >= 44px and reachable.
      await page.setViewportSize({ width: 360, height: 800 });
      let conflictGateResolve = () => {};
      const conflictGate = new Promise<void>((resolve) => {
        conflictGateResolve = resolve;
      });
      let gated = false;
      await page.route(
        `**/api/comparisons/${created.id}/reconcile`,
        async (route) => {
          if (
            !gated &&
            route
              .request()
              .postDataJSON()
              ?.draft?.markdown?.includes("Fold human")
          ) {
            gated = true;
            await conflictGate;
          }
          await route.continue();
        },
      );
      await selectRichText(page, "Target sentence original.");
      await page.keyboard.insertText("Fold human conflict.");
      await expect.poll(() => gated).toBe(true);
      atomicWriteMarkdown(
        target,
        step2.replace("Target sentence original.", "Fold agent conflict."),
      );
      conflictGateResolve();

      const attention = page.getByTestId("revision-update-attention");
      await expect(attention).toBeVisible();
      const box = await attention.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      await attention.click();
      const dialog = page.getByTestId("revision-update-dialog");
      await expect(dialog).toBeVisible();
      for (const actionId of [
        "revision-discard",
        "revision-overwrite",
        "revision-save-separately",
      ]) {
        const button = dialog.getByTestId(actionId);
        await button.scrollIntoViewIfNeeded();
        await expect(button).toBeInViewport();
        const buttonBox = await button.boundingBox();
        expect(buttonBox?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
    } finally {
      removeMarkdownProject(project);
    }
  });
});
