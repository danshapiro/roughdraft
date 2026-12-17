import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createApp } from "../../packages/server/dist/index.js";

mkdirSync("test-results", { recursive: true });
const homeDir = mkdtempSync(resolve("test-results/rollout-"));
const { app, dispose } = createApp({
  projectDir: homeDir,
  serverRoot: homeDir,
  homeDir,
  comparisonsDir: join(homeDir, "comparisons"),
  processStateDir: join(homeDir, "state"),
});
let base = "";
let enforceBrowserOrigin = false;
const server = createServer((req, res) => {
  if (
    enforceBrowserOrigin &&
    !["GET", "HEAD", "OPTIONS"].includes(req.method ?? "GET") &&
    req.headers.origin !== base
  ) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "origin_rejected" }));
    return;
  }
  app(req, res);
});
server.listen(0, "127.0.0.1");
try {
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
  const beforePath = join(homeDir, "Before.md"),
    targetPath = join(homeDir, "Draft.md");
  writeFileSync(beforePath, "# Release proof\n\nStart end.\n");
  writeFileSync(targetPath, "# Release proof\n\nStart ABC end.\n");
  const response = await fetch(`${base}/api/comparisons`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      beforePath,
      targetPath,
      mode: "applied",
      autosave: "none",
      editor: "unified",
      handoff: "chat",
    }),
  });
  assert.equal(response.status, 201);
  enforceBrowserOrigin = true;
  const url = `${base}/?comparison=${(await response.json()).id}`;
  const dir = "packages/app/dist/assets";
  const assets = Object.fromEntries(
    readdirSync(dir).map((k) => [
      k,
      createHash("sha256")
        .update(readFileSync(join(dir, k)))
        .digest("hex"),
    ]),
  );
  const child = spawn("node", ["scripts/rollout/proof.mjs"], {
    stdio: ["pipe", "inherit", "inherit"],
  });
  child.stdin.end(
    JSON.stringify({
      url,
      targetPath,
      assets,
      feature: new URL("./feature.mjs", import.meta.url).href,
    }),
  );
  assert.equal((await once(child, "exit"))[0], 0);
} finally {
  server.closeAllConnections();
  server.close();
  dispose();
  rmSync(homeDir, { recursive: true, force: true });
}
