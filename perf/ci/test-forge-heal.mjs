/**
 * Forge 打卡在拉取合并期间不得丢队列；今天缺失的行要随下一次上传补上。
 * 只打本地页面，网络墙拒绝正式云。
 */
import assert from "assert";
import http from "http";
import { chromium } from "playwright";
import { installDefaultDenyWall, summarizeWall } from "./network-wall.mjs";

const root = new URL("../../", import.meta.url);
const server = http.createServer((req, res) => {
  const path = decodeURIComponent((req.url || "/").split("?")[0]);
  const file = path === "/" ? "/index.html" : path;
  const target = new URL("." + file, root);
  if (!target.pathname.endsWith("index.html") && !target.pathname.endsWith("sw.js")) {
    res.writeHead(404);
    res.end();
    return;
  }
  import("fs").then((fs) => {
    fs.readFile(target, (err, buf) => {
      if (err) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buf);
    });
  });
});

await new Promise((resolve) => server.listen(8766, "127.0.0.1", resolve));

const browser = await chromium.launch({
  headless: true,
  args: ["--disable-dev-shm-usage", "--no-sandbox"]
});
const context = await browser.newContext();
const safety = await installDefaultDenyWall(context);
const page = await context.newPage();
await page.addInitScript(() => {
  localStorage.setItem("todo-app-aliyun-sync-primary-v1", "0");
  window.__ALIYUN_FORGE_REAL_SYNC_ENABLED = true;
  window.__PERF_CI_ISOLATED = false;
});
const errors = [];
page.on("pageerror", (err) => errors.push(String(err && err.message ? err.message : err)));
await page.goto("http://127.0.0.1:8766/index.html", { waitUntil: "domcontentloaded", timeout: 120000 });
await page.waitForFunction(() => typeof notifyAliyunForgeRealUpsert === "function" && typeof state !== "undefined" && state, null, {
  timeout: 120000
});

const result = await page.evaluate(async () => {
  const today = formatDateInputValue(new Date());
  const yesterdayDate = new Date(Date.now() - 36 * 60 * 60 * 1000);
  const yesterday = formatDateInputValue(yesterdayDate);
  const now = Date.now();
  const kegel = {
    id: "probe-slow-kegel",
    text: "【Forge·Body】慢速凯格尔 · 10",
    createdAt: now - 1000,
    completedAt: now - 1000,
    forgeBodyMeta: { dateKey: today, amount: "10", rowKey: "慢速凯格尔" }
  };
  const oldItem = {
    id: "probe-old-kegel",
    text: "【Forge·Body】慢速凯格尔 · 10",
    createdAt: now - 3 * 86400000,
    completedAt: now - 3 * 86400000,
    forgeBodyMeta: { dateKey: yesterday, amount: "10", rowKey: "慢速凯格尔" }
  };
  if (!state.forge || typeof state.forge !== "object") state.forge = {};
  state.done = [kegel, oldItem];
  aliyunForgeRealQueue = [];
  aliyunForgeRealUploadConfirmed = Object.create(null);
  if (aliyunForgeRealFlushTimer) {
    clearTimeout(aliyunForgeRealFlushTimer);
    aliyunForgeRealFlushTimer = null;
  }

  aliyunForgeRealSuppressPush = true;
  notifyAliyunForgeRealUpsert("checkin-body", kegel);
  const queuedDuringSuppress = aliyunForgeRealQueue.length;
  await flushAliyunForgeRealQueue();
  const stillQueued = aliyunForgeRealQueue.filter((q) => q && q.mutation && q.mutation.id === "probe-slow-kegel").length;
  aliyunForgeRealSuppressPush = false;
  if (aliyunForgeRealFlushTimer) {
    clearTimeout(aliyunForgeRealFlushTimer);
    aliyunForgeRealFlushTimer = null;
  }

  const calls = [];
  const realFetch = aliyunExpFetchJson;
  aliyunExpFetchJson = async function (method, url, body) {
    calls.push({ method: String(method || ""), url: String(url || ""), body: body || null });
    if (String(method || "").toUpperCase() === "GET") {
      return {
        ok: true,
        status: 200,
        data: {
          data: {
            attrs: {
              payload: {
                kind: "forge-real-v1",
                items: {},
                tombstones: {},
                settings: null
              }
            }
          }
        }
      };
    }
    return { ok: true, status: 200, data: { ok: true } };
  };
  aliyunForgeRealQueue = [
    {
      reason: "settings",
      mutation: {
        op: "settings",
        id: "__forgeSettings__",
        settings: { updatedAt: now, kbWeightKg: { probe: 16 } }
      },
      queuedAt: now
    }
  ];
  await flushAliyunForgeRealQueue();
  const post = calls.find((c) => c.method.toUpperCase() === "POST");
  const postedItems = post && post.body && post.body.payload && post.body.payload.items;
  const absorbed = !!(postedItems && postedItems["probe-slow-kegel"]);
  const absorbedOld = !!(postedItems && postedItems["probe-old-kegel"]);
  const postedText = postedItems && postedItems["probe-slow-kegel"] && postedItems["probe-slow-kegel"].text;

  calls.length = 0;
  state.done = [kegel];
  aliyunForgeRealUploadConfirmed = Object.create(null);
  aliyunExpFetchJson = async function (method, url, body) {
    calls.push({ method: String(method || ""), body: body || null });
    if (String(method || "").toUpperCase() === "GET") {
      return {
        ok: true,
        status: 200,
        data: {
          data: {
            attrs: {
              payload: {
                kind: "forge-real-v1",
                items: {},
                tombstones: {
                  "probe-slow-kegel": {
                    id: "probe-slow-kegel",
                    deleted: true,
                    deletedAt: now + 5000,
                    updatedAt: now + 5000
                  }
                },
                settings: null
              }
            }
          }
        }
      };
    }
    return { ok: true, status: 200, data: { ok: true } };
  };
  aliyunForgeRealQueue = [
    {
      reason: "settings",
      mutation: {
        op: "settings",
        id: "__forgeSettings__",
        settings: { updatedAt: now, kbWeightKg: { probe: 16 } }
      },
      queuedAt: now
    }
  ];
  await flushAliyunForgeRealQueue();
  const postTomb = calls.find((c) => String(c.method).toUpperCase() === "POST");
  const tombItems = postTomb && postTomb.body && postTomb.body.payload && postTomb.body.payload.items;
  const resurrected = !!(tombItems && tombItems["probe-slow-kegel"]);

  aliyunExpFetchJson = realFetch;
  aliyunForgeRealQueue = [];
  aliyunForgeRealUploadConfirmed = Object.create(null);
  state.done = [kegel, oldItem];
  const healed = aliyunForgeRealHealLocalOnlyItemsAfterPull({ items: {}, tombstones: {} });
  const healedIds = aliyunForgeRealQueue.map((q) => q && q.mutation && q.mutation.id);
  aliyunForgeRealQueue = [];
  const healedTomb = aliyunForgeRealHealLocalOnlyItemsAfterPull({
    items: {},
    tombstones: {
      "probe-slow-kegel": { id: "probe-slow-kegel", deleted: true, deletedAt: now + 8000, updatedAt: now + 8000 }
    }
  });

  return {
    today: today,
    yesterday: yesterday,
    queuedDuringSuppress: queuedDuringSuppress,
    stillQueued: stillQueued,
    absorbed: absorbed,
    absorbedOld: absorbedOld,
    postedText: postedText || "",
    resurrected: resurrected,
    healed: healed,
    healedIds: healedIds,
    healedTomb: healedTomb,
    primary: isAliyunSyncPrimaryEnabled(),
    forgeOn: isAliyunForgeRealSyncEnabled()
  };
});

await browser.close();
server.close();
const wall = summarizeWall(safety);
assert.strictEqual(result.primary, false);
assert.strictEqual(result.forgeOn, true);
assert.strictEqual(result.queuedDuringSuppress, 1);
assert.strictEqual(result.stillQueued, 1);
assert.strictEqual(result.absorbed, true);
assert.strictEqual(result.absorbedOld, false);
assert.strictEqual(result.postedText, "【Forge·Body】慢速凯格尔 · 10");
assert.strictEqual(result.resurrected, false);
assert.strictEqual(result.healed, 1);
assert.deepStrictEqual(result.healedIds, ["probe-slow-kegel"]);
assert.strictEqual(result.healedTomb, 0);
assert.strictEqual(wall.completedNonLoopback, 0);
if (errors.length) {
  console.log("page errors", errors.slice(0, 5));
}
console.log("forge heal ok", JSON.stringify({ today: result.today, nonLoopback: wall.completedNonLoopback }));
