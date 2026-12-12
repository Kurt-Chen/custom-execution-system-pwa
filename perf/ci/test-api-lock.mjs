/**
 * 确认 page.request 不能离开回环，且完成计数能从 0 增加。
 * 不访问正式云。
 */
import assert from "assert";
import { chromium } from "playwright";
import { installDefaultDenyWall, summarizeWall } from "./network-wall.mjs";

const browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage", "--no-sandbox"] });
const context = await browser.newContext();
const safety = await installDefaultDenyWall(context);
const page = await context.newPage();
let refused = false;
try {
  await page.request.get("https://example.com/perf-ci-api-lock");
} catch (err) {
  refused = String(err && err.message ? err.message : err).includes("拒绝非回环");
}
const wall = summarizeWall(safety);
assert.strictEqual(refused, true);
assert.strictEqual(wall.completedNonLoopback, 0);
assert.ok(wall.apiRequestRefused >= 1);
await browser.close();
console.log("api lock ok");
