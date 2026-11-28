import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callTool, startMcpServer } from "./mcp";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("mcp", () => {
  let tempDir: string;
  let projectDir: string;
  let documentPath: string;

  beforeEach(() => {
    const temporaryRoot = path.join(repoRoot, ".test-tmp");
    fs.mkdirSync(temporaryRoot, { recursive: true });
    tempDir = fs.mkdtempSync(path.join(temporaryRoot, "roughdraft-mcp-"));
    projectDir = path.join(tempDir, "project");
    documentPath = path.join(projectDir, "draft.md");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(documentPath, "# Draft\n");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("advertises local inline feedback tools without the retired event watcher", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    try {
      const response = new Promise<string>((resolve) =>
        output.once("data", (chunk) => resolve(chunk.toString())),
      );
      startMcpServer({
        input: input as unknown as NodeJS.ReadStream,
        output: output as unknown as NodeJS.WriteStream,
      });
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
      );
      const listed = JSON.parse(await response) as {
        result: { tools: Array<{ name: string }> };
      };
      const names = listed.result.tools.map((tool) => tool.name);
      expect(names).not.toContain("roughdraft_watch_review_events");
      expect(names).toContain("roughdraft_get_review_index");
      expect(names).toContain("roughdraft_reply_to_comment");
      expect(names).toContain("roughdraft_mark_resolved");
    } finally {
      input.destroy();
      output.destroy();
    }
  });

  it("keeps existing inline feedback readable after replying and resolving", async () => {
    fs.writeFileSync(
      documentPath,
      '# Draft\n\n{>>Needs proof<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}\n',
    );
    expect(
      await callTool("roughdraft_get_pending_feedback", { documentPath }),
    ).toMatchObject({ items: [{ id: "c1", text: "Needs proof" }] });
    await callTool("roughdraft_reply_to_comment", {
      documentPath,
      parentId: "c1",
      message: "Added the evidence.",
    });
    await callTool("roughdraft_mark_resolved", {
      documentPath,
      targetId: "c1",
    });
    expect(
      await callTool("roughdraft_get_review_index", { documentPath }),
    ).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          id: "c1",
          text: "Needs proof",
          status: "resolved",
        }),
        expect.objectContaining({
          text: "Added the evidence.",
          parentId: "c1",
        }),
      ]),
    });
    expect(fs.readFileSync(documentPath, "utf8")).toContain("# Draft");
  });

  it("does not write a reply when the message contains a CriticMarkup close delimiter", async () => {
    const original =
      '# Draft\n\n{>>Needs proof<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}\n';
    fs.writeFileSync(documentPath, original);

    await expect(
      callTool("roughdraft_reply_to_comment", {
        documentPath,
        parentId: "c1",
        message: "This closes early <<} and breaks parsing.",
      }),
    ).rejects.toThrow(/CriticMarkup close delimiter/);

    expect(fs.readFileSync(documentPath, "utf8")).toBe(original);
  });
});
