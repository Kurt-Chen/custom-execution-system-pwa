/**
 * 只在隔离浏览器里对比正常保存和「每次保存都立刻 flush」。
 * 不改产品代码。结果写到 stdout，供选定 350ms 上限。
 */
import { chromium } from "playwright";
import { assertLoopbackTarget, installDefaultDenyWall, summarizeWall } from "./network-wall.mjs";

const url = process.env.PERF_CI_URL || "http://127.0.0.1:8765/";
assertLoopbackTarget(url, false);

const browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage", "--no-sandbox"] });
const context = await browser.newContext();
const safety = await installDefaultDenyWall(context);
await context.addInitScript(() => {
  window.__PERF_CI_ISOLATED = true;
});
const page = await context.newPage();
await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
await page.waitForFunction(() => typeof saveState === "function" && window.__PERF_CI_ISOLATED === true, null, {
  timeout: 90000
});

async function measure(label, breakDebounce) {
  return page.evaluate(async (opts) => {
    function sleep(ms) {
      return new Promise((r) => setTimeout(r, ms));
    }
    if (typeof perfCiSeedSyntheticState === "function") perfCiSeedSyntheticState(2000);
    if (typeof setCloudSyncPerfEnabled === "function") setCloudSyncPerfEnabled(true);
    if (typeof perfCiHoldCoalesceWindow === "function") perfCiHoldCoalesceWindow(!!opts.hold);
    if (typeof resetCloudSyncPerfCounters === "function") resetCloudSyncPerfCounters();
    const original = window.saveState;
    if (opts.breakDebounce) {
      window.saveState = function () {
        const r = original.apply(this, arguments);
        try {
          if (typeof flushLocalPersistedState === "function") flushLocalPersistedState("force");
        } catch (_e) {}
        return r;
      };
    }
    for (let i = 0; i < 12; i++) {
      if (typeof perfCiTouchSynthetic === "function") perfCiTouchSynthetic(i + (opts.breakDebounce ? 1000 : 0));
      window.saveState();
      await sleep(opts.gap);
    }
    await sleep(opts.tail);
    const before = typeof getCloudSyncPerfSnapshot === "function" ? getCloudSyncPerfSnapshot() : {};
    if (!opts.breakDebounce && typeof flushLocalPersistedState === "function") flushLocalPersistedState("force");
    const after = typeof getCloudSyncPerfSnapshot === "function" ? getCloudSyncPerfSnapshot() : {};
    window.saveState = original;
    if (typeof perfCiHoldCoalesceWindow === "function") perfCiHoldCoalesceWindow(false);
    const integrity = typeof perfCiSyntheticIntegrity === "function" ? perfCiSyntheticIntegrity() : { ok: false };
    return {
      label: opts.label,
      persistBeforeForce: before.persistCount,
      persistAfter: after.persistCount,
      stringifyCount: after.stringifyCount,
      integrityOk: !!integrity.ok
    };
  }, { label, breakDebounce, gap: breakDebounce ? argumentsGap(label) : argumentsGap(label), hold: label.indexOf("burst") === 0, tail: label.indexOf("burst") === 0 ? 2400 : 500 });
}

function argumentsGap(label) {
  return label.indexOf("spaced") >= 0 ? 350 : 40;
}

const goodSpaced = await measure("spaced-good", false);
const badSpaced = await measure("spaced-broken", true);
const goodBurst = await measure("burst-good", false);
const badBurst = await measure("burst-broken", true);
const spacedAfterBurst = await measure("spaced-after-burst", false);

const off = await browser.newContext();
const offWall = await installDefaultDenyWall(off);
const offPage = await off.newPage();
await offPage.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
await offPage.waitForTimeout(2500);
const offIsolated = await offPage.evaluate(() => {
  try {
    return typeof isPerfCiNetworkIsolated === "function" ? isPerfCiNetworkIsolated() : null;
  } catch (_e) {
    return null;
  }
});

await browser.close();
const out = {
  adopted: false,
  goodBurst,
  badBurst,
  goodSpaced,
  badSpaced,
  spacedAfterBurst,
  flagOff: {
    isolated: offIsolated,
    wall: summarizeWall(offWall)
  },
  flagOnWall: summarizeWall(safety)
};
console.log(JSON.stringify(out, null, 2));
