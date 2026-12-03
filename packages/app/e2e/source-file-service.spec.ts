import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { RoutedFileAccess } from "../../server/dist/file-access.js";
import { createApp } from "../../server/dist/index.js";
import { startSourceFileService } from "../../server/dist/source-file-service.js";
import {
  createMarkdownProject,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
} from "./helpers";

const original =
  "# Release notes\n\nThe planting schedule is ready.\n\nOutside owner: original.\n\nReconnect owner: original.\n";

for (const viewport of [
  { width: 390, height: 844 },
  { width: 840, height: 900 },
  { width: 840, height: 480 },
]) {
  test(`@smoke source-host originals reconnect without losing edits at ${viewport.width}x${viewport.height}`, async ({
    page,
    request,
  }, info) => {
    test.setTimeout(60_000);
    const project = createMarkdownProject("source-file-service-browser");
    const socketParent = path.join(os.homedir(), ".cache");
    fs.mkdirSync(socketParent, { recursive: true });
    const socketDirectory = fs.mkdtempSync(
      path.join(socketParent, `roughdraft-source-browser-${process.pid}-`),
    );
    const filename = path.join(project, "Release notes 文書 with spaces.md");
    const visible = "/connected/release notes 文書 with spaces.md";
    fs.writeFileSync(filename, original, { mode: 0o640 });
    const initialStat = fs.statSync(filename);
    const sourceConfig = {
      sourceId: "browser-source",
      stateDirectory: path.join(project, "source-state"),
      socketPath: path.join(socketDirectory, "source.sock"),
      grants: [{ path: filename, kind: "file" as const }],
    };
    let source: Awaited<ReturnType<typeof startSourceFileService>> | undefined;
    const files = new RoutedFileAccess(
      [
        {
          sourceId: sourceConfig.sourceId,
          socketPath: sourceConfig.socketPath,
          mappings: [
            { localPath: visible, sourcePath: filename, kind: "file" },
          ],
        },
      ],
      { pollIntervalMs: 100 },
    );
    const { app, dispose } = createApp({
      homeDir: path.join(project, "home"),
      comparisonsDir: path.join(project, "reviews"),
      processStateDir: path.join(project, "process-state"),
      staticDirPath: fileURLToPath(new URL("../dist/", import.meta.url)),
      fileAccess: files,
    });
    const server = createServer(app);
    const replaceOriginal = (text: string) => {
      const replacement = `${filename}.replacement`;
      fs.writeFileSync(replacement, text, { mode: 0o640 });
      fs.renameSync(replacement, filename);
    };
    try {
      source = await startSourceFileService(sourceConfig);
      const firstEpoch = source.epoch;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("The source-host browser fixture has no HTTP port");
      const origin = `http://127.0.0.1:${address.port}`;
      const api = `${origin}/api/comparisons`;
      const opened = await request.post(`${api}/document`, {
        data: { targetPath: visible, autosave: visible, handoff: "chat" },
      });
      await expect(opened).toBeOK();
      const { id } = await opened.json();
      await page.setViewportSize(viewport);
      await page.goto(`${origin}/?comparison=${id}`);
      await expect(richTextEditor(page)).toContainText("planting schedule");
      // The HTTP server has no local copy at the visible path. Every write
      // and observation must cross the real Unix socket to the original.
      expect(fs.existsSync(visible)).toBe(false);
      await selectRichText(page, "planting schedule");
      await page.keyboard.insertText("orchard schedule");
      const firstSave = original.replace(
        "planting schedule",
        "orchard schedule",
      );
      await expect
        .poll(() => fs.readFileSync(filename, "utf8"))
        .toBe(firstSave);
      expect(fs.statSync(filename).mode & 0o777).toBe(0o640);

      const outside = firstSave.replace(
        "Outside owner: original.",
        "Outside owner: changed live.",
      );
      const beforeReplacement = fs.statSync(filename).ino;
      replaceOriginal(outside);
      expect(fs.statSync(filename).ino).not.toBe(beforeReplacement);
      await expect(richTextEditor(page)).toContainText(
        "Outside owner: changed live.",
      );
      await expect(richTextEditor(page)).toContainText("orchard schedule");
      await expect(page.getByTestId("revision-conflict")).toHaveCount(0);

      await source.close();
      source = undefined;
      const notice = page.getByTestId("revision-conflict");
      await expect(notice).toContainText("File saving is paused");
      await expect(
        page.getByTestId(
          /^(revision-conflict|revision-file-observation-warning)$/,
        ),
      ).toHaveCount(1);
      await selectRichText(page, "orchard schedule");
      await page.keyboard.insertText("offline orchard schedule");
      await expect(richTextEditor(page)).toContainText(
        "offline orchard schedule",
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
                "offline orchard schedule",
              )
            )
              return true;
          }
          return false;
        })
        .toBe(true);
      expect(fs.readFileSync(filename, "utf8")).toBe(outside);
      await page.screenshot({
        path: info.outputPath("source-unavailable.png"),
      });
      await page.reload();
      await expect(richTextEditor(page)).toContainText(
        "offline orchard schedule",
      );
      await expect(notice).toContainText("File saving is paused");
      await expect(
        page.getByTestId(
          /^(revision-conflict|revision-file-observation-warning)$/,
        ),
      ).toHaveCount(1);

      const newestOutside = outside.replace(
        "Reconnect owner: original.",
        "Reconnect owner: replaced while disconnected.",
      );
      replaceOriginal(newestOutside);
      source = await startSourceFileService(sourceConfig);
      expect(source.epoch).not.toBe(firstEpoch);
      const merged = newestOutside.replace(
        "orchard schedule",
        "offline orchard schedule",
      );
      await expect(richTextEditor(page)).toContainText(
        "Reconnect owner: replaced while disconnected.",
      );
      await expect(richTextEditor(page)).toContainText(
        "offline orchard schedule",
      );
      await expect(notice).toHaveCount(0);
      await expect.poll(() => fs.readFileSync(filename, "utf8")).toBe(merged);
      const finalStat = fs.statSync(filename);
      expect(finalStat.mode & 0o777).toBe(0o640);
      expect([finalStat.uid, finalStat.gid]).toEqual([
        initialStat.uid,
        initialStat.gid,
      ]);
      await page.reload();
      await expect(richTextEditor(page)).toContainText(
        "offline orchard schedule",
      );
      await expect(richTextEditor(page)).toContainText(
        "Reconnect owner: replaced while disconnected.",
      );
      await expect(notice).toHaveCount(0);
      expect(fs.readFileSync(filename, "utf8")).toBe(merged);
      await page.screenshot({
        path: info.outputPath("source-reconnected.png"),
      });
    } finally {
      dispose();
      files.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await source?.close();
      fs.rmSync(socketDirectory, { recursive: true, force: true });
      removeMarkdownProject(project);
    }
  });
}
