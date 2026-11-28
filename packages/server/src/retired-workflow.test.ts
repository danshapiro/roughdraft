import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "./cli";
import { callTool } from "./mcp";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("retired inline review workflow", () => {
  let fixture: string;
  let documentPath: string;

  beforeEach(() => {
    const temporaryRoot = path.join(repoRoot, ".test-tmp");
    fs.mkdirSync(temporaryRoot, { recursive: true });
    fixture = fs.mkdtempSync(path.join(temporaryRoot, "retired-workflow-"));
    documentPath = path.join(fixture, "draft.md");
    fs.writeFileSync(documentPath, "# Preserve this draft\n");
  });

  afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

  it.each([
    "open",
    "watch",
  ])("rejects %s with migration guidance before contacting or starting a server", async (command) => {
    const errors: string[] = [];
    let sideEffects = 0;
    const exitCode = await runCli([command, documentPath], {
      env: { ROUGHDRAFT_HOST: "http://legacy.invalid" },
      cwd: fixture,
      fetchImpl: async () => {
        sideEffects += 1;
        throw new Error("Retired command contacted a server");
      },
      spawnServerProcess: () => {
        sideEffects += 1;
        throw new Error("Retired command started a server");
      },
      openUrl: () => {
        sideEffects += 1;
        return "browser";
      },
      log: () => {},
      error: (message) => errors.push(message),
    });

    expect(exitCode).toBe(2);
    expect(errors.join("\n")).toMatch(/removed|retired/);
    expect(errors.join("\n")).toContain(
      command === "open" ? "roughdraft edit" : "roughdraft comparison",
    );
    expect(sideEffects).toBe(0);
    expect(fs.readFileSync(documentPath, "utf8")).toBe(
      "# Preserve this draft\n",
    );
  });

  it("rejects the retired MCP watcher without needing a running server", async () => {
    await expect(
      callTool("roughdraft_watch_review_events", { documentPath }),
    ).rejects.toThrow(/removed|retired/);
    expect(fs.readFileSync(documentPath, "utf8")).toBe(
      "# Preserve this draft\n",
    );
  });
});
