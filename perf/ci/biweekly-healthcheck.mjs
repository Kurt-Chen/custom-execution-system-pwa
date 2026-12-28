/**
 * 每半月 PWA 性能体检。
 * 默认同进程隔离：不解锁正式房间、不把 saveState 打到正式云。
 * 未设置 __PERF_CI_ISOLATED 时拒绝执行会落盘的突发保存。
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { chromium } from "playwright";
import { compareToCiBaseline, fingerprintEnv, testedMetricNames } from "./compare.mjs";
import {
  loadStreakState,
  saveStreakState,
  updateStreakAndEscalate,
  shouldSkipScheduledRerun,
  writeHistoryEntry,
  writeDiagnosisMarkdown
} from "./history.mjs";
import { CURRENT_HABIT_PROBE_KEYS, SIMULATED_VIEWPORTS, spread } from "./metrics.mjs";
import { assertLoopbackTarget, installDefaultDenyWall, summarizeWall } from "./network-wall.mjs";
import { analyzeHtml } from "./page-weight.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const DEFAULT_URL = "http://127.0.0.1:8765/";
const ALLOW_REMOTE_TARGET = process.env.PERF_CI_ALLOW_REMOTE_TARGET === "1";
const GLOBAL_TIMEOUT_MS = Number(process.env.PERF_CI_GLOBAL_TIMEOUT_MS || 12 * 60 * 1000);
const NAV_TIMEOUT_MS = 90_000;
const STEP_TIMEOUT_MS = 120_000;
const CHECK_MODE_RAW = String(process.env.PERF_CI_MODE || "biweekly").toLowerCase();
/** weekly 与 biweekly 跑同一套常规探针；monthly/full 才加规模与更多视口 */
const CHECK_MODE = CHECK_MODE_RAW === "weekly" ? "weekly" : CHECK_MODE_RAW;
const DEEP_MODE = CHECK_MODE === "monthly" || CHECK_MODE === "full";
const ISOLATED = process.env.PERF_CI_ISOLATED !== "0";
const ALLOW_PRODUCTION_UNLOCK = process.env.PERF_CI_ALLOW_PRODUCTION_UNLOCK === "1";
const HISTORY_DIR = process.env.PERF_HISTORY_DIR || path.join(ROOT, "docs/performance-history");
const STATE_DIR = process.env.PERF_CI_STATE_DIR || path.join(__dirname, ".ci-state");

function recordFxResponse(res, bucket) {
  if (!/fx-power-fireworks\.webp/i.test(res.url())) return;
  res
    .request()
    .sizes()
    .then((sz) => {
      let fromServiceWorker = false;
      try {
        fromServiceWorker = res.fromServiceWorker();
      } catch (_e) {}
      bucket.push({
        status: res.status(),
        fromServiceWorker,
        responseBodySize: sz ? sz.responseBodySize : null,
        contentLength: res.headers()["content-length"] || null
      });
    })
    .catch(() => {});
}

function argUrl() {
  const i = process.argv.indexOf("--url");
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env.PERF_CI_URL || DEFAULT_URL;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function nowIso() {
  return new Date().toISOString();
}

async function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`timeout:${label}:${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(t);
  }
}

function recentPassingRun(historyDir, mode, nowIso) {
  const entries = path.join(historyDir, "entries");
  if (!fs.existsSync(entries)) return null;
  const summaries = [];
  const names = fs.readdirSync(entries);
  for (let i = 0; i < names.length; i++) {
    if (!names[i].endsWith(".json")) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(entries, names[i]), "utf8"));
      if (j.summary) summaries.push(j.summary);
    } catch (_e) {}
  }
  return shouldSkipScheduledRerun(summaries, mode, nowIso);
}

async function unlock(page) {
  if (ISOLATED || !ALLOW_PRODUCTION_UNLOCK) return;
  await page.evaluate(() => {
    try {
      sessionStorage.removeItem("todo-app-auth-session-lock-v1");
    } catch (_e) {}
    try {
      if (typeof unlockApp === "function") unlockApp();
    } catch (_u) {}
  });
  const pwd = process.env.PERF_UNLOCK_PASSWORD;
  if (pwd) {
    try {
      const input = page.locator("#loginPasswordInput");
      if (await input.count()) {
        await input.fill(pwd);
        const btn = page.locator("button", { hasText: /解锁|进入|登录/ }).first();
        if (await btn.count()) await btn.click({ timeout: 3000 }).catch(() => {});
        await page.evaluate(() => {
          try {
            if (typeof unlockApp === "function") unlockApp();
          } catch (_e) {}
        });
      }
    } catch (_login) {}
  }
}

async function waitAppReady(page) {
  await page.waitForFunction(
    () => typeof window.__APP_CACHE_NAME_FOR_BADGE !== "undefined" || typeof saveState === "function",
    null,
    { timeout: NAV_TIMEOUT_MS }
  );
  await unlock(page);
  await sleep(800);
  await unlock(page);
}

function pageHelpers() {
  return {
    async sampleFps(sec) {
      sec = Math.max(1, Number(sec) || 3);
      return await new Promise((resolve) => {
        const start = performance.now();
        let last = start;
        let frames = 0;
        const gaps = [];
        function tick(t) {
          frames += 1;
          const g = t - last;
          last = t;
          if (g > 50) gaps.push(Math.round(g));
          if (t - start < sec * 1000) requestAnimationFrame(tick);
          else {
            resolve({
              fps: Math.round((frames / ((t - start) / 1000)) * 10) / 10,
              frames,
              longFrameGapMax: gaps.reduce((m, x) => Math.max(m, x), 0)
            });
          }
        }
        requestAnimationFrame(tick);
      });
    },
    observeLongTasks(bucket) {
      try {
        const obs = new PerformanceObserver((list) => {
          list.getEntries().forEach((e) => {
            const d = Number(e.duration) || 0;
            bucket.count += 1;
            if (d > bucket.maxMs) bucket.maxMs = d;
            bucket.samples.push(Math.round(d * 10) / 10);
          });
        });
        obs.observe({ type: "longtask", buffered: false });
        return obs;
      } catch (_e) {
        return null;
      }
    }
  };
}

async function main() {
  const started = Date.now();
  const url = argUrl().replace(/\/?$/, "/");
  assertLoopbackTarget(url, ALLOW_REMOTE_TARGET);
  if (process.env.PERF_CI_SKIP_IF_RECENT === "1") {
    const previous = recentPassingRun(HISTORY_DIR, CHECK_MODE, new Date().toISOString());
    if (previous) {
      console.log(JSON.stringify({ verdict: "SKIPPED_RECENT", previous, mode: CHECK_MODE }));
      process.exit(0);
    }
  }
  const baselinePath = path.join(__dirname, "ci-baseline.json");
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const reportsDir = path.join(__dirname, "reports");
  fs.mkdirSync(reportsDir, { recursive: true });

  const report = {
    ok: false,
    kind: "pwa-perf-healthcheck",
    mode: CHECK_MODE,
    at: nowIso(),
    targetUrl: url,
    infraError: null,
    measured: {},
    comparison: null,
    goldenReference: baseline.formalReference || null,
    unverifiable: [
      "aliyun_monthly_bill_cny",
      "true_dual_device_sync",
      "github_actions_schedule_disabled_status",
      "physical_device",
      "long_run_memory_leak"
    ],
    absoluteCeilingOnly: !baseline.metrics,
    note: baseline.metrics
      ? "隔离体检。视口为模拟。未测项保持未验证。黄金基准不改写。"
      : "仅通过绝对上限检查，不能证明性能没有退化"
  };

  let browser;
  const deadline = started + GLOBAL_TIMEOUT_MS;

  function remain() {
    return Math.max(5_000, deadline - Date.now());
  }

  try {
    browser = await withTimeout(
      chromium.launch({
        headless: true,
        args: ["--disable-dev-shm-usage", "--no-sandbox"]
      }),
      60_000,
      "chromium.launch"
    );
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1
    });
    if (ISOLATED) {
      await context.addInitScript(() => {
        window.__PERF_CI_ISOLATED = true;
      });
    }
    const safety = await installDefaultDenyWall(context);
    const fxTraffic = [];
    const page = await context.newPage();
    page.on("response", (res) => {
      recordFxResponse(res, fxTraffic);
    });
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    let cdp = null;
    try {
      cdp = await context.newCDPSession(page);
      await cdp.send("Performance.enable");
    } catch (_cdp) {
      cdp = null;
    }
    const chromeVer = await browser.version();

    const bootT0 = Date.now();
    const resp = await withTimeout(
      page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }),
      NAV_TIMEOUT_MS + 5_000,
      "goto"
    );
    if (!resp || !resp.ok()) {
      throw new Error(`infra:http_status:${resp && resp.status()}`);
    }
    await withTimeout(waitAppReady(page), remain(), "waitAppReady");
    const bootMs = Date.now() - bootT0;

    const bootInfo = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      return {
        cacheName: window.__APP_CACHE_NAME_FOR_BADGE || null,
        readyState: document.readyState,
        domContentLoaded:
          nav && nav.domContentLoadedEventEnd
            ? Math.round(nav.domContentLoadedEventEnd)
            : null,
        loadEventEnd: nav && nav.loadEventEnd ? Math.round(nav.loadEventEnd) : null,
        machine:
          typeof getCloudSyncMachineStatus === "function" ? getCloudSyncMachineStatus() : null
      };
    });

    report.measured.boot = {
      toInteractiveMs: bootMs,
      httpStatus: resp.status(),
      ...bootInfo
    };
    report.measured.cacheName = bootInfo.cacheName;
    try {
      const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
      report.measured.pageWeight = analyzeHtml(html);
    } catch (_w) {}
    const warmT0 = Date.now();
    await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    await withTimeout(waitAppReady(page), remain(), "warmReady");
    report.measured.boot.warmToInteractiveMs = Date.now() - warmT0;
    report.measured.boot.coldToInteractiveMs = bootMs;
    try {
      if (!cdp) throw new Error("cdp-unavailable");
      const metrics = await cdp.send("Performance.getMetrics");
      const pick = {};
      const list = (metrics && metrics.metrics) || [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].name === "ScriptDuration" || list[i].name === "TaskDuration") {
          const ms = Math.round(Number(list[i].value) * 1000);
          pick[list[i].name] = ms > 0 ? ms : null;
        }
      }
      report.measured.boot.cdpMs = pick;
      await cdp.detach();
    } catch (_cdp) {
      report.measured.boot.cdpMs = null;
    }

    /* ---- 场景 A：隔离时只观察主线程，不拉正式云 ---- */
    const scenarioA = await withTimeout(
      page.evaluate(async () => {
        function sleep(ms) {
          return new Promise((r) => setTimeout(r, ms));
        }
        if (typeof setCloudSyncPerfEnabled === "function") setCloudSyncPerfEnabled(true);
        if (typeof resetCloudSyncPerfCounters === "function") resetCloudSyncPerfCounters();
        const lt = { count: 0, maxMs: 0, samples: [] };
        let obs = null;
        try {
          obs = new PerformanceObserver((list) => {
            list.getEntries().forEach((e) => {
              const d = Number(e.duration) || 0;
              lt.count += 1;
              if (d > lt.maxMs) lt.maxMs = d;
              lt.samples.push(Math.round(d * 10) / 10);
            });
          });
          obs.observe({ type: "longtask", buffered: false });
        } catch (_o) {}
        const netBefore = performance.getEntriesByType("resource").length;
        const t0 = performance.now();
        if (window.__PERF_CI_ISOLATED === true) {
          await sleep(2000);
        } else {
        try {
          if (typeof __diagClearAliyunPullInFlight === "function") __diagClearAliyunPullInFlight();
        } catch (_c) {}
        try {
          if (typeof scheduleAliyunSyncPrimaryNearRealtimePull === "function") {
            scheduleAliyunSyncPrimaryNearRealtimePull("perf-ci-A");
          } else if (typeof runAliyunSyncPrimaryNearRealtimePull === "function") {
            await runAliyunSyncPrimaryNearRealtimePull("poll");
          }
        } catch (_p) {}
        }
        let waited = 0;
        while (waited < 20000) {
          let inflight = false;
          try {
            inflight = !!aliyunSyncPrimaryPullInFlight;
          } catch (_i) {}
          const m =
            typeof getCloudSyncMachineStatus === "function" ? getCloudSyncMachineStatus() : "";
          if (!inflight && m !== "syncing") break;
          await sleep(400);
          waited += 400;
        }
        await sleep(1500);
        if (obs) {
          try {
            obs.disconnect();
          } catch (_d) {}
        }
        const perf =
          typeof getCloudSyncPerfSnapshot === "function" ? getCloudSyncPerfSnapshot() : null;
        const fresh = performance.getEntriesByType("resource").slice(netBefore);
        const loose = fresh.filter((e) => /aliyun|oss|fc\.|execute-api|sync|rooms/i.test(String(e.name || "")));
        const precise = fresh.filter((e) => {
          try {
            const h = new URL(String(e.name || "")).hostname;
            return /(^|\.)aliyuncs\.com$|(^|\.)aliyun\.com$|(^|\.)alicdn\.com$/i.test(h);
          } catch (_h) {
            return false;
          }
        });
        return {
          elapsedMs: Math.round(performance.now() - t0),
          waitedMs: waited,
          isolatedIdle: window.__PERF_CI_ISOLATED === true,
          longTaskMaxMs: Math.round(lt.maxMs * 10) / 10,
          longTaskCount: lt.count,
          stringifyCount: perf && perf.stringifyCount,
          stringifyMs: perf && perf.stringifyMs,
          persistCount: perf && perf.persistCount,
          persistMs: perf && perf.persistMs,
          aliyunReqCount: precise.length,
          aliyunReqCountLoose: loose.length,
          machine:
            typeof getCloudSyncMachineStatus === "function" ? getCloudSyncMachineStatus() : null
        };
      }),
      Math.min(remain(), 90_000),
      "scenarioA"
    );
    report.measured.scenarioA = scenarioA;

    /* 合成数据只活在这次浏览器里，用来测大体量 stringify，不上传。 */
    report.measured.synthetic = await page.evaluate(() => {
      if (typeof perfCiSeedSyntheticState !== "function") return { seeded: false, reason: "helper-missing" };
      return perfCiSeedSyntheticState();
    });

    /* ---- 场景 B：隔离后的合并窗口保存。未隔离则不调用 saveState ---- */
    const scenarioB = await withTimeout(
      page.evaluate(async () => {
        function sleep(ms) {
          return new Promise((r) => setTimeout(r, ms));
        }
        if (typeof setCloudSyncPerfEnabled === "function") setCloudSyncPerfEnabled(true);
        if (typeof resetCloudSyncPerfCounters === "function") resetCloudSyncPerfCounters();
        const lt = { count: 0, maxMs: 0 };
        let obs = null;
        try {
          obs = new PerformanceObserver((list) => {
            list.getEntries().forEach((e) => {
              const d = Number(e.duration) || 0;
              lt.count += 1;
              if (d > lt.maxMs) lt.maxMs = d;
            });
          });
          obs.observe({ type: "longtask", buffered: false });
        } catch (_o) {}
        const mem0 =
          performance.memory && performance.memory.usedJSHeapSize
            ? performance.memory.usedJSHeapSize
            : null;
        /* 未隔离时禁止 saveState，避免写正式房间。先做 350ms，避免合并窗把防抖留在 2200ms。 */
        if (typeof perfCiHoldCoalesceWindow !== "function" || !perfCiHoldCoalesceWindow(false)) {
          return { skipped: true, reason: "refused-without-isolation" };
        }
        function snap() {
          const perf = typeof getCloudSyncPerfSnapshot === "function" ? getCloudSyncPerfSnapshot() : {};
          return {
            stringifyCount: perf.stringifyCount,
            stringifyMs: perf.stringifyMs,
            persistCount: perf.persistCount,
            persistMs: perf.persistMs,
            persistCoalesceRescheduleCount: perf.persistCoalesceRescheduleCount,
            saveStateCount: perf.saveStateCount
          };
        }
        if (typeof resetCloudSyncPerfCounters === "function") resetCloudSyncPerfCounters();
        /* 350ms 间隔：普通 400ms 防抖。每次改一条合成字段，避免空保存被跳过。 */
        for (let i = 0; i < 12; i++) {
          try {
            if (typeof perfCiTouchSynthetic === "function") perfCiTouchSynthetic(100 + i);
            if (typeof saveState === "function") saveState();
          } catch (_s) {}
          await sleep(350);
        }
        await sleep(500);
        const spacedBeforeFlush = snap();
        try {
          if (typeof flushLocalPersistedState === "function") flushLocalPersistedState("force");
          await (typeof statePersistQueue !== "undefined" ? statePersistQueue : Promise.resolve());
        } catch (_f2) {}
        const spaced = snap();
        spaced.persistBeforeForceFlush = spacedBeforeFlush.persistCount;
        spaced.forceFlushAdded = (spaced.persistCount || 0) - (spacedBeforeFlush.persistCount || 0);
        if (typeof resetCloudSyncPerfCounters === "function") resetCloudSyncPerfCounters();
        if (!perfCiHoldCoalesceWindow(true)) {
          return { skipped: true, reason: "refused-without-isolation" };
        }
        /* 40ms 突发：12 次都落在 2200ms 合并窗内。 */
        for (let i = 0; i < 12; i++) {
          try {
            if (typeof perfCiTouchSynthetic === "function") perfCiTouchSynthetic(i);
            if (typeof saveState === "function") saveState();
          } catch (_s) {}
          await sleep(40);
        }
        await sleep(2400);
        const burstBeforeFlush = snap();
        try {
          if (typeof flushLocalPersistedState === "function") flushLocalPersistedState("force");
          await (typeof statePersistQueue !== "undefined" ? statePersistQueue : Promise.resolve());
        } catch (_f) {}
        const burst = snap();
        burst.persistBeforeForceFlush = burstBeforeFlush.persistCount;
        burst.forceFlushAdded = (burst.persistCount || 0) - (burstBeforeFlush.persistCount || 0);
        burst.longTaskMaxMs = Math.round(lt.maxMs * 10) / 10;
        try {
          perfCiHoldCoalesceWindow(false);
        } catch (_restore) {}
        const integrity = typeof perfCiSyntheticIntegrity === "function" ? perfCiSyntheticIntegrity() : { ok: false };
        /* FPS 取样 3s */
        const fps = await new Promise((resolve) => {
          const start = performance.now();
          let last = start;
          let frames = 0;
          function tick(t) {
            frames += 1;
            last = t;
            if (t - start < 3000) requestAnimationFrame(tick);
            else resolve({ fps: Math.round((frames / ((t - start) / 1000)) * 10) / 10 });
          }
          requestAnimationFrame(tick);
        });
        if (obs) {
          try {
            obs.disconnect();
          } catch (_d) {}
        }
        const mem1 =
          performance.memory && performance.memory.usedJSHeapSize
            ? performance.memory.usedJSHeapSize
            : null;
        return {
          burst,
          spaced,
          integrity,
          longTaskMaxMs: Math.round(lt.maxMs * 10) / 10,
          longTaskCount: lt.count,
          stringifyCount: burst.stringifyCount,
          stringifyMs: burst.stringifyMs,
          persistCount: burst.persistCount,
          persistMs: burst.persistMs,
          persistCoalesceRescheduleCount: burst.persistCoalesceRescheduleCount,
          saveStateCount: burst.saveStateCount,
          fps: fps.fps,
          heapUsed0: mem0,
          heapUsed1: mem1
        };
      }),
      Math.min(remain(), 100_000),
      "scenarioB"
    );
    report.measured.scenarioB = scenarioB;
    if (DEEP_MODE) {
      report.measured.scale = await page.evaluate(async () => {
        function sleep(ms) {
          return new Promise((r) => setTimeout(r, ms));
        }
        async function once(count) {
          if (typeof perfCiSeedSyntheticState !== "function") return { count, seeded: false };
          perfCiSeedSyntheticState(count);
          if (typeof resetCloudSyncPerfCounters === "function") resetCloudSyncPerfCounters();
          if (typeof setCloudSyncPerfEnabled === "function") setCloudSyncPerfEnabled(true);
          const lt = { maxMs: 0 };
          let obs = null;
          try {
            obs = new PerformanceObserver((list) => {
              list.getEntries().forEach((e) => {
                const d = Number(e.duration) || 0;
                if (d > lt.maxMs) lt.maxMs = d;
              });
            });
            obs.observe({ type: "longtask", buffered: false });
          } catch (_o) {}
          const t0 = performance.now();
          try {
            if (typeof saveState === "function") saveState();
          } catch (_s) {}
          await sleep(500);
          try {
            if (typeof flushLocalPersistedState === "function") flushLocalPersistedState("force");
          } catch (_f) {}
          if (typeof window.invalidateHabitDoneDayIndex === "function") window.invalidateHabitDoneDayIndex();
          const tIndex = performance.now();
          if (typeof getHabitDoneRowsForDay === "function") getHabitDoneRowsForDay("mauiHabit", "2020-03-01");
          const indexMs = Math.round((performance.now() - tIndex) * 10) / 10;
          if (obs) {
            try { obs.disconnect(); } catch (_d) {}
          }
          const perf = typeof getCloudSyncPerfSnapshot === "function" ? getCloudSyncPerfSnapshot() : {};
          const integrity = typeof perfCiSyntheticIntegrity === "function" ? perfCiSyntheticIntegrity() : { ok: false };
          return {
            count,
            seeded: integrity.synthetic,
            elapsedMs: Math.round(performance.now() - t0),
            stringifyCount: perf.stringifyCount,
            stringifyMs: perf.stringifyMs,
            persistCount: perf.persistCount,
            persistMs: perf.persistMs,
            indexMs,
            longTaskMaxMs: Math.round(lt.maxMs * 10) / 10,
            integrityOk: !!integrity.ok
          };
        }
        const rows = [];
        rows.push(await once(5000));
        rows.push(await once(10000));
        if (typeof perfCiSeedSyntheticState === "function") perfCiSeedSyntheticState(2000);
        return rows;
      });
    }

    /* ---- Habit / Forge 探针（本地计算，不写云） ---- */
    const habitForge = await page.evaluate(() => {
      const out = { habit: null, forge: null };
      try {
        if (typeof window.invalidateHabitDoneDayIndex === "function") window.invalidateHabitDoneDayIndex();
        if (window.__habitDoneDayIndex && typeof window.__habitDoneDayIndex.stats === "function") {
          const t0 = performance.now();
          let n = 0;
          /* 索引通过 getHabitDoneRowsForDay 命中；无独立 query API */
          if (typeof getHabitDoneRowsForDay === "function") {
            const keys = ["earlyWake", "mauiHabit", "tabata", "coldShower", "weightAndBodyFat", "drinkWater", "dailyAtLeastOnePhoto", "highFiveHabit"];
            for (let i = 0; i < 40; i++) {
              getHabitDoneRowsForDay(keys[i % keys.length], "2099-01-01");
              n++;
            }
          }
          const sampleQueryMs = Math.round(((performance.now() - t0) / Math.max(1, n)) * 1000) / 1000;
          const st0 = window.__habitDoneDayIndex.stats();
          out.habit = {
            stats: st0,
            sampleQueryMs,
            queries: n,
            datedRows: st0.lastBuildRows
          };
        }
      } catch (e) {
        out.habit = { error: String(e && e.message ? e.message : e) };
      }
      try {
        if (window.__forgeWpCanonKeyCache) {
          if (typeof window.__forgeWpCanonKeyCache.resetStats === "function") {
            window.__forgeWpCanonKeyCache.resetStats();
          }
          if (typeof window.__forgeWpCanonKeyCache.clear === "function") {
            window.__forgeWpCanonKeyCache.clear();
          }
          const labels = ["深蹲", "卧推", "硬拉", "引体向上", "绕颈", "深蹲", "卧推", "硬拉"];
          for (let i = 0; i < 2000; i++) {
            if (typeof forgeWpCanonicalPrimaryTaskKey === "function") {
              forgeWpCanonicalPrimaryTaskKey(labels[i % labels.length]);
            }
          }
          const st =
            typeof window.__forgeWpCanonKeyCache.stats === "function"
              ? window.__forgeWpCanonKeyCache.stats()
              : null;
          const hits = (st && st.hits) || 0;
          const misses = (st && st.misses) || 0;
          const total = hits + misses;
          out.forge = {
            stats: st,
            hitRatePct: total ? Math.round((hits / total) * 100000) / 1000 : null
          };
        }
      } catch (e2) {
        out.forge = { error: String(e2 && e2.message ? e2.message : e2) };
      }
      return out;
    });
    report.measured.habit = habitForge.habit;
    report.measured.forge = habitForge.forge;
    report.measured.habitProbeKeys = CURRENT_HABIT_PROBE_KEYS.slice();


    /* 打卡放在烟花之前的空闲页，量的是点击到按钮状态变化后的下一帧。 */
    report.measured.interaction = await page.evaluate(async () => {
      const samples = [];
      try {
        if (typeof setActiveHabitDesktopCategory === "function") setActiveHabitDesktopCategory("health");
      } catch (_c) {}
      const btn = document.querySelector('[data-habit-key="mauiHabit"] .habit-en-check-btn');
      if (!btn) return { kind: "viewport-simulation", habitClick: { skipped: true, reason: "button-missing" } };
      for (let i = 0; i < 5; i++) {
        const before = btn.className;
        const t0 = performance.now();
        btn.click();
        await new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        });
        samples.push(Math.round(performance.now() - t0));
        if (btn.className === before && i === 0) {
          return { kind: "viewport-simulation", habitClick: { skipped: true, reason: "visual-state-unchanged", samples } };
        }
      }
      const sorted = samples.slice().sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return {
        kind: "viewport-simulation",
        habitClick: {
          samples,
          medianMs: sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2),
          minMs: sorted[0],
          maxMs: sorted[sorted.length - 1],
          note: "idle page, click to next frame after class change; not a physical device"
        }
      };
    });

    /* ---- 场景 C：烟花（显式 kind，避免随机；测缓存/重放网络） ---- */
    const scenarioC = await withTimeout(
      page.evaluate(async () => {
        function sleep(ms) {
          return new Promise((r) => setTimeout(r, ms));
        }
        const kinds = [
          "fireworks",
          "hearts",
          "trophy",
          "stars",
          "victory",
          "energy-ring",
          "blossom",
          "energy-burst",
          "meteor",
          "phoenix",
          "galaxy",
          "thunder",
          "crystal",
          "wings",
          "prism",
          "sigil",
          "solar-flare"
        ];
        const treason = ["-1", "-2", "-10"];
        const plays = [];
        async function playOne(kind, mode) {
          const netBefore = performance.getEntriesByType("resource").length;
          const t0 = performance.now();
          let readyMs = null;
          try {
            if (typeof playDoneVictoryFx === "function") {
              if (mode === "treason") playDoneVictoryFx({ mode: "treason", score: Number(kind) });
              else playDoneVictoryFx({ mode: "power", kind: kind });
            }
          } catch (e) {
            return { kind, error: String(e && e.message ? e.message : e) };
          }
          /* 等待 img 出现 */
          for (let i = 0; i < 40; i++) {
            const img = document.querySelector(".victory-celebration img, .done-victory-fx img, img[src*='fx-power'], img[src*='fx-warning'], img[src^='blob:']");
            if (img) {
              if (img.complete) {
                readyMs = Math.round(performance.now() - t0);
                break;
              }
              await new Promise((res) => {
                img.addEventListener("load", () => res(), { once: true });
                setTimeout(res, 200);
              });
              readyMs = Math.round(performance.now() - t0);
              break;
            }
            await sleep(50);
          }
          await sleep(400);
          const net = performance
            .getEntriesByType("resource")
            .slice(netBefore)
            .filter((e) => /fx-power|fx-warning|\.webp/i.test(String(e.name || "")));
          const bytes = net.reduce((s, e) => s + (Number(e.transferSize) > 0 ? Number(e.transferSize) : 0), 0);
          const bust = net.some((e) => /\?t=/.test(String(e.name || "")));
          try {
            if (typeof clearDoneVictoryFx === "function") clearDoneVictoryFx();
          } catch (_c) {}
          await sleep(100);
          return {
            kind,
            mode: mode || "power",
            mountToReadyMs: readyMs,
            netBytes: bytes,
            netCount: net.length,
            cacheBustQuery: bust,
            blobSrc: !!(document.querySelector && false)
          };
        }
        /* 预热一轮 fireworks，再测重放网络 */
        const warm = await playOne("fireworks", "power");
        const replay = await playOne("fireworks", "power");
        const sampleKinds = [];
        for (const k of kinds.slice(0, 8)) {
          sampleKinds.push(await playOne(k, "power"));
        }
        for (const k of treason) {
          sampleKinds.push(await playOne(k, "treason"));
        }
        const readyVals = sampleKinds
          .map((x) => x.mountToReadyMs)
          .filter((x) => typeof x === "number");
        const avg =
          readyVals.length > 0
            ? Math.round(readyVals.reduce((a, b) => a + b, 0) / readyVals.length)
            : null;
        return {
          warm,
          replay,
          sampleCount: sampleKinds.length,
          kindsTried: kinds.length + treason.length,
          mountToReadyMsAvg: avg,
          repeatNetBytes: replay && typeof replay.netBytes === "number" ? replay.netBytes : null,
          replayCacheBust: !!(replay && replay.cacheBustQuery),
          samples: sampleKinds
        };
      }),
      Math.min(remain(), 180_000),
      "scenarioC"
    );
    report.measured.scenarioC = scenarioC;
    report.measured.fireworksAssetBytes = fs.statSync(path.join(ROOT, "icons/fx/fx-power-fireworks.webp")).size;
    const coldHits = [];
    const cold = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block"
    });
    if (ISOLATED) {
      await cold.addInitScript(() => {
        window.__PERF_CI_ISOLATED = true;
      });
    }
    await installDefaultDenyWall(cold);
    const coldPage = await cold.newPage();
    coldPage.on("response", (res) => {
      recordFxResponse(res, coldHits);
    });
    await coldPage.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    await withTimeout(waitAppReady(coldPage), remain(), "coldFxReady");
    await coldPage.evaluate(() => {
      if (typeof playDoneVictoryFx === "function") playDoneVictoryFx({ mode: "power", kind: "fireworks" });
    });
    await coldPage.waitForTimeout(800);
    report.measured.fireworksCold = {
      serviceWorkers: "block",
      hits: coldHits,
      note: "首次实际加载。同页重放仍看 scenarioC.repeatNetBytes（只计 transferSize>0）。跨源且无 Timing-Allow-Origin 时 transferSize 会是 0，不能当成没有下载。"
    };
    await cold.close();

    /* ---- 场景 D 轻量：烟花 hold 期间点一次模块切换，看 LT ---- */
    const scenarioD = await withTimeout(
      page.evaluate(async () => {
        function sleep(ms) {
          return new Promise((r) => setTimeout(r, ms));
        }
        const lt = { count: 0, maxMs: 0 };
        let obs = null;
        try {
          obs = new PerformanceObserver((list) => {
            list.getEntries().forEach((e) => {
              const d = Number(e.duration) || 0;
              lt.count += 1;
              if (d > lt.maxMs) lt.maxMs = d;
            });
          });
          obs.observe({ type: "longtask", buffered: false });
        } catch (_o) {}
        try {
          if (typeof playDoneVictoryFx === "function") {
            playDoneVictoryFx({ mode: "power", kind: "fireworks" });
          }
        } catch (_p) {}
        await sleep(200);
        try {
          if (typeof activateKineticTab === "function") activateKineticTab("habit");
          else if (typeof setPrimaryModuleFocus === "function") setPrimaryModuleFocus("habit");
        } catch (_a) {}
        await sleep(1200);
        try {
          if (typeof clearDoneVictoryFx === "function") clearDoneVictoryFx();
        } catch (_c) {}
        if (obs) {
          try {
            obs.disconnect();
          } catch (_d) {}
        }
        return {
          longTaskMaxMs: Math.round(lt.maxMs * 10) / 10,
          longTaskCount: lt.count,
          note: "qualitative companion to golden D"
        };
      }),
      Math.min(remain(), 60_000),
      "scenarioD"
    );
    report.measured.scenarioD = scenarioD;

    const viewportSamples = [];
    const ports =
      DEEP_MODE
        ? SIMULATED_VIEWPORTS
        : SIMULATED_VIEWPORTS.filter((v) => v.id === "desktop-wide" || v.id === "phone");
    for (let i = 0; i < ports.length; i++) {
      const vp = ports[i];
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const repeats = [];
      for (let r = 0; r < 5; r++) {
        const sample = await page.evaluate(async (meta) => {
          const scroller = document.scrollingElement || document.documentElement;
          const start = performance.now();
          let frames = 0;
          let dropped = 0;
          let last = start;
          await new Promise((resolve) => {
            function tick(t) {
              frames += 1;
              if (t - last > 32) dropped += 1;
              last = t;
              scroller.scrollTop = (scroller.scrollTop + 120) % 2400;
              if (t - start < 800) requestAnimationFrame(tick);
              else resolve();
            }
            requestAnimationFrame(tick);
          });
          return {
            id: meta.id,
            width: meta.width,
            height: meta.height,
            kind: meta.kind,
            fps: Math.round((frames / ((performance.now() - start) / 1000)) * 10) / 10,
            droppedFrames: dropped,
            scrolled: true
          };
        }, vp);
        repeats.push(sample);
      }
      const fpsValues = repeats.map((s) => s.fps);
      viewportSamples.push({
        id: vp.id,
        width: vp.width,
        height: vp.height,
        kind: vp.kind,
        repeats,
        fps: spread(fpsValues)
      });
    }
    report.measured.viewports = viewportSamples;
    report.measured.serviceWorker = await page.evaluate(async () => {
      let hasRegistration = false;
      try {
        if (navigator.serviceWorker) {
          const reg = await navigator.serviceWorker.getRegistration();
          hasRegistration = !!reg;
        }
      } catch (_e) {}
      return {
        controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
        hasRegistration,
        cacheName: window.__APP_CACHE_NAME_FOR_BADGE || null,
        note: "service worker on the loaded origin; not a cross-device sync test"
      };
    });

    /* 内存快照 */
    report.measured.memory = await page.evaluate(() => {
      const m = performance.memory;
      return m
        ? {
            usedJSHeapSize: m.usedJSHeapSize,
            totalJSHeapSize: m.totalJSHeapSize,
            jsHeapSizeLimit: m.jsHeapSizeLimit
          }
        : null;
    });

    const env = fingerprintEnv({
      runnerOs: process.env.RUNNER_OS || process.platform,
      browser: "chromium",
      chromiumVersion: chromeVer,
      targetUrl: url
    });
    report.environment = env;
    report.comparison = compareToCiBaseline(baseline, report.measured, env);

    /* 连续退化升级 + 归档（不 commit） */
    const streak = loadStreakState(STATE_DIR);
    updateStreakAndEscalate(streak, report.comparison.findings || [], 2, {
      mode: CHECK_MODE,
      testedMetrics: testedMetricNames(report.measured)
    });
    saveStreakState(STATE_DIR, streak);
    report.comparison.streak = streak;
    let sev = "ok";
    for (const f of report.comparison.findings || []) {
      if (f.severity === "regression" || f.severity === "infra") sev = f.severity === "infra" ? "infra" : "regression";
      else if (f.severity === "warning" && sev === "ok") sev = "warning";
    }
    report.comparison.severity = sev;

    report.ok = sev === "ok" || sev === "warning";
    report.verdict =
      sev === "ok"
        ? "PASS"
        : sev === "warning"
          ? "PASS_WITH_WARNINGS"
          : sev === "regression"
            ? "REGRESSION"
            : "FAIL";

    /* monthly/full：轻量稳定性探针（只读，不写云） */
    if (DEEP_MODE) {
      report.measured.stabilitySpotcheck = await page.evaluate(() => {
        const out = { ok: true, notes: [] };
        try {
          if (typeof state === "undefined" || !state) {
            out.ok = false;
            out.notes.push("state missing");
          } else {
            out.notes.push(Array.isArray(state.done) ? "done-array-present" : "done-array-missing");
            out.notes.push(state.syncTombstones ? "tombstones-present" : "tombstones-absent");
            out.notes.push(window.__PERF_CI_ISOLATED === true ? "isolated" : "not-isolated");
          }
          if (typeof saveState !== "function") {
            out.ok = false;
            out.notes.push("saveState missing");
          }
        } catch (e) {
          out.ok = false;
          out.notes.push(String(e && e.message ? e.message : e));
        }
        return out;
      });
      report.measured.aliyunCost = {
        status: "unverifiable_in_ci",
        hardCapCny: 30,
        note: "CI 无账单 API；不得用模拟金额冒充真实费用。请在阿里云控制台人工核对。"
      };
    }

    const wall = summarizeWall(safety);
    report.measured.fireworksNetwork = fxTraffic.slice();
    report.measured.safety = Object.assign({}, wall, {
      isolated: ISOLATED,
      cloudWritesCompleted: wall.completedNonLoopback,
      productionUnlock: ALLOW_PRODUCTION_UNLOCK,
      seeded: !!(report.measured.synthetic && report.measured.synthetic.seeded),
      saveBurstRan: !(report.measured.scenarioB && report.measured.scenarioB.skipped),
      integrityOk: !!(report.measured.scenarioB && report.measured.scenarioB.integrity && report.measured.scenarioB.integrity.ok)
    });
    if (
      ISOLATED &&
      (!report.measured.safety.seeded ||
        !report.measured.safety.saveBurstRan ||
        !report.measured.safety.integrityOk ||
        report.measured.safety.cloudWritesCompleted !== 0)
    ) {
      throw new Error("isolation proof failed: seed, save burst, integrity, or network wall did not hold");
    }
    await browser.close();
    browser = null;
  } catch (err) {
    report.ok = false;
    report.verdict = "INFRA_OR_SCRIPT_FAILURE";
    report.infraError = String(err && err.stack ? err.stack : err);
    report.comparison = {
      severity: "infra",
      findings: [
        {
          kind: "infra",
          severity: "infra",
          message: "测试环境/脚本失败，不判定为 PWA 性能退化",
          error: String(err && err.message ? err.message : err)
        }
      ]
    };
    try {
      if (browser) await browser.close();
    } catch (_e) {}
  }

  const stamp = nowIso().replace(/[:.]/g, "-");
  const outName = `healthcheck-${stamp}.json`;
  const outPath = path.join(reportsDir, outName);
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(reportsDir, "latest.json"), JSON.stringify(report, null, 2));

  try {
    writeHistoryEntry(HISTORY_DIR, report, stamp);
  } catch (histErr) {
    console.warn("[perf-ci] history write failed:", histErr && histErr.message ? histErr.message : histErr);
  }
  if (report.verdict === "REGRESSION" || report.verdict === "INFRA_OR_SCRIPT_FAILURE") {
    try {
      writeDiagnosisMarkdown(reportsDir, report, stamp);
    } catch (_d) {}
  }

  /* GitHub Step Summary */
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const lines = [
      `# PWA 性能体检 · ${report.verdict}`,
      "",
      `- 模式: ${report.mode}`,
      `- 时间: ${report.at}`,
      `- 目标: ${report.targetUrl}`,
      `- 缓存: ${(report.measured && report.measured.cacheName) || "?"}`,
      `- 严重度: ${(report.comparison && report.comparison.severity) || "?"}`,
      `- 不可验证: ${(report.unverifiable || []).join(", ")}`,
      "",
      "## Findings",
      ""
    ];
    const findings = (report.comparison && report.comparison.findings) || [];
    if (!findings.length) lines.push("- （无）");
    for (const f of findings) {
      lines.push(`- **${f.severity}** · ${f.message || f.kind}`);
    }
    lines.push("", `报告文件: \`perf/ci/reports/${outName}\``);
    fs.appendFileSync(summaryPath, lines.join("\n") + "\n");
  }

  console.log(
    JSON.stringify(
      {
        verdict: report.verdict,
        mode: report.mode,
        outPath,
        severity: report.comparison && report.comparison.severity
      },
      null,
      2
    )
  );

  if (report.verdict === "INFRA_OR_SCRIPT_FAILURE") process.exit(2);
  if (report.verdict === "REGRESSION") process.exit(1);
  process.exit(0);
}

main();
