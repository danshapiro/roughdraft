import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chromium, expect } from "@playwright/test";

// Read signed URLs only on stdin. Never forward Playwright diagnostics or traces.
let browser;
let stage = "launch";
try {
  const { url, targetPath, bundle, assets, feature } = JSON.parse(
    readFileSync(0, "utf8"),
  );
  browser = await chromium.launch({
    args: [
      "--no-proxy-server",
      "--host-resolver-rules=MAP roughdraft.home.danshapiro.com 192.168.3.185",
    ],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  stage = "route";
  assert.equal((await page.goto(url)).status(), 200);
  const editor = page.getByTestId("rich-text-editor");
  await expect(editor).toContainText("Start ABC end.");
  const base = await page.evaluate(() => document.baseURI);
  const id = new URL(url).searchParams.get("comparison");
  async function current() {
    const response = await page.request.get(
      new URL(`api/comparisons/${id}`, base).href,
    );
    assert.equal(response.status(), 200);
    const value = await response.json();
    assert.equal(value.targetPath, targetPath);
    return value;
  }
  await current();
  stage = "assets";
  for (const [selector, attribute] of [
    ["script[type=module][src]", "src"],
    ["link[rel=stylesheet]", "href"],
  ]) {
    const path = await page.locator(selector).first().getAttribute(attribute);
    const asset = new URL(path, base);
    if (bundle) assert.ok(asset.pathname.includes(`/_editor/${bundle}/`));
    const response = await page.request.get(asset.href);
    assert.equal(response.status(), 200);
    const hash = createHash("sha256")
      .update(await response.body())
      .digest("hex");
    assert.equal(hash, assets[asset.pathname.split("/").pop()]);
  }
  stage = "pending";
  const pending = page.getByTestId("revision-pending");
  await expect(pending).toHaveText("1");
  const mode = page.getByTestId("revision-mode");
  if ((await mode.textContent()).trim() !== "Edit") {
    await mode.click();
    await page.getByTestId("revision-mode-edit").click();
  }
  const rich = editor.locator(".ProseMirror");
  await rich.focus();
  await rich.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.data.indexOf("ABC");
      if (index < 0) continue;
      window.getSelection().setBaseAndExtent(node, index + 1, node, index + 3);
      document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
      return;
    }
    throw Error();
  });
  await page.keyboard.type("X");
  await expect
    .poll(async () => (await current()).draft?.markdown, { timeout: 20000 })
    .toContain("Start AX end.");
  await page.reload();
  await expect(editor).toContainText("Start AX end.");
  await expect(pending).toHaveText("1");
  stage = "revert";
  await page.getByTestId(/^comment-rail-.*-action-reject$/).click();
  await expect
    .poll(async () => (await current()).draft?.reviewed?.length, {
      timeout: 20000,
    })
    .toBe(1);
  await page.reload();
  await expect(editor).toContainText("Start end.");
  if (feature) {
    stage = "feature";
    assert.equal(
      await (await import(feature)).default({ page, current, expect }),
      true,
    );
  }
  console.log("verified");
} catch {
  console.log(stage);
  process.exitCode = 1;
} finally {
  await browser?.close();
}
