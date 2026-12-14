import fs from "node:fs";
import { expect, test } from "@playwright/test";
import type { SyncState } from "@roughdraft/rfm";
import {
  createMarkdownProject,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
} from "./helpers";
import path from "node:path";

const api = `http://127.0.0.1:${process.env.API_PORT ?? 4317}/api/comparisons`;
const original = "# Shared file\n\nThe planting schedule is ready.\n";

for (const viewport of [
  { width: 390, height: 844 },
  { width: 840, height: 480 },
]) {
  test(`@smoke unavailable file observation preserves typing without saving stale bytes at ${viewport.width}px`, async ({
    page,
    request,
  }) => {
    const project = createMarkdownProject("mounted-file-safety");
    const target = path.join(project, "practice.md");
    fs.writeFileSync(target, original);
    const fileWrites: unknown[] = [];
    try {
      const created = await request.post(`${api}/document`, {
        data: { targetPath: target, autosave: target, handoff: "chat" },
      });
      await expect(created).toBeOK();
      const { id } = await created.json();
      // The real-container regression proves detection. This boundary injects
      // its observation result into actual HTTP state and exercises the UI,
      // storage and recovery endpoints without giving the test a host mount.
      await page.route(`**/api/comparisons/${id}/state`, async (route) => {
        const response = await route.fetch();
        if (response.status() !== 200) {
          await route.fulfill({ response });
          return;
        }
        const state = (await response.json()) as SyncState;
        if (!state.disk) throw new Error("Expected a bound practice file");
        state.disk.observation = "unobservable";
        state.disk.message =
          "Outside replacements cannot be detected for this mounted file. File saving is paused; your draft is preserved.";
        await route.fulfill({ response, json: state });
      });
      page.on("request", (outgoing) => {
        if (
          outgoing.url().endsWith(`/${id}/reconcile`) &&
          outgoing.postDataJSON()?.writeFile
        )
          fileWrites.push(outgoing.postDataJSON());
      });
      await page.setViewportSize(viewport);
      await page.goto(`/?comparison=${id}`);
      const notice = page.getByTestId("revision-conflict");
      await expect(notice).toContainText("File saving is paused");
      await selectRichText(page, "planting schedule");
      await page.keyboard.insertText("preserved orchard schedule");
      await expect(richTextEditor(page)).toContainText(
        "preserved orchard schedule",
      );
      await expect(notice).toContainText("saved in a recovery copy");
      await expect
        .poll(async () => {
          const state = await (await request.get(`${api}/${id}/state`)).json();
          for (const checkpoint of state.review.recoveryCheckpoints ?? []) {
            const retained = await (
              await request.get(`${api}/${id}/checkpoints/${checkpoint.id}`)
            ).json();
            if (
              retained.workingDraft?.markdown.includes(
                "preserved orchard schedule",
              )
            )
              return true;
          }
          return false;
        })
        .toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(original);
      expect(fileWrites).toHaveLength(0);
      await page.reload();
      await expect(richTextEditor(page)).toContainText(
        "preserved orchard schedule",
      );
      await expect(notice).toContainText("File saving is paused");
      expect(fs.readFileSync(target, "utf8")).toBe(original);
    } finally {
      try {
        // Reload can still have a state request in flight when assertions finish.
        await page.unrouteAll({ behavior: "wait" });
        await page.goto("about:blank");
      } finally {
        removeMarkdownProject(project);
      }
    }
  });
}
