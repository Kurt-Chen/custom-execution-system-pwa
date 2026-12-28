/**
 * 改代码后的轻量性能回归。
 * 只测本机回环：文件体积、冷/热启动、一次 render。
 * 不跑 Lighthouse，不打开正式站，不写正式房间。
 *
 *   node perf/ci/light-regression.mjs
 *   node perf/ci/light-regression.mjs --record-baseline
 */
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { chromium } from "playwright";
import { analyzeHtml } from "./page-weight.mjs";
import { assertLoopbackTarget, installDefaultDenyWall } from "./network-wall.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const HISTORY_DIR = path.join(ROOT, "docs/performance-history");
const LIGHT_DIR = path.join(HISTORY_DIR, "light");
const BASELINE_PATH = path.join(LIGHT_DIR, "baseline.json");
const LATEST_PATH = path.join(LIGHT_DIR, "latest.json");
const INDEX_PATH = path.join(LIGHT_DIR, "INDEX.md");
const PORT = Number(process.env.PERF_LIGHT_PORT || 18766);
const HOST = "127.0.0.1";
const RECORD_BASELINE = process.argv.includes("--record-baseline");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon"
};

function nowIso() {
  return new Date().toISOString();
}

function stampOf(iso) {
  return String(iso).replace(/[:.]/g, "-");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_e) {
    return null;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function safeJoin(root, reqPath) {
  const decoded = decodeURIComponent((reqPath || "/").split("?")[0]);
  const rel = decoded === "/" ? "/index.html" : decoded;
  const abs = path.normalize(path.join(root, rel));
  if (!abs.startsWith(path.normalize(root))) return null;
  return abs;
}

function startServer() {
  const server = http.createServer((req, res) => {
    const abs = safeJoin(ROOT, req.url || "/");
    if (!abs) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    fs.readFile(abs, (err, buf) => {
      if (err) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const ext = path.extname(abs).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      res.end(buf);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, HOST, () => resolve(server));
  });
}

function ratio(current, base) {
  if (base == null || !(Number(base) > 0)) return null;
  if (current == null || Number.isNaN(Number(current))) return null;
  return Number(current) / Number(base);
}

function classify(findings) {
  if (findings.some((f) => f.severity === "regression")) return "REGRESSION";
  if (findings.some((f) => f.severity === "warning")) return "PASS_WITH_WARNINGS";
  return "PASS";
}

function compareMetric(findings, name, current, baseline, warnRatio, regRatio, absLimit) {
  if (typeof current !== "number" || Number.isNaN(current)) {
    findings.push({
      metric: name,
      severity: "warning",
      message: name + " 未测到"
    });
    return;
  }
  if (typeof absLimit === "number" && current > absLimit) {
    findings.push({
      metric: name,
      severity: "regression",
      current,
      limit: absLimit,
      message: name + "=" + current + " 超过绝对上限 " + absLimit
    });
  }
  if (typeof baseline !== "number") return;
  /* 小于 100ms 的样本用差值，避免 29ms→57ms 被误判成近 2 倍退化 */
  if (baseline < 100) {
    const delta = current - baseline;
    if (delta >= 400) {
      findings.push({
        metric: name,
        severity: "regression",
        current,
        baseline,
        delta,
        message: name + " 相对轻量基线慢了 " + Math.round(delta) + "ms"
      });
    } else if (delta >= 100) {
      findings.push({
        metric: name,
        severity: "warning",
        current,
        baseline,
        delta,
        message: name + " 相对轻量基线慢了 " + Math.round(delta) + "ms"
      });
    }
    return;
  }
  const r = ratio(current, baseline);
  if (r == null) return;
  if (r >= regRatio) {
    findings.push({
      metric: name,
      severity: "regression",
      current,
      baseline,
      ratio: Math.round(r * 1000) / 1000,
      message: name + " 相对轻量基线退化到 " + (Math.round(r * 100) / 100) + " 倍"
    });
  } else if (r >= warnRatio) {
    findings.push({
      metric: name,
      severity: "warning",
      current,
      baseline,
      ratio: Math.round(r * 1000) / 1000,
      message: name + " 相对轻量基线升到 " + (Math.round(r * 100) / 100) + " 倍"
    });
  }
}

async function launchBrowser() {
  try {
    return await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage"]
    });
  } catch (_e) {
    return await chromium.launch({
      channel: "msedge",
      headless: true,
      args: ["--disable-dev-shm-usage"]
    });
  }
}

async function measureBoot(page, url) {
  const t0 = Date.now();
  const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  if (!resp || !resp.ok()) throw new Error("http_status:" + (resp && resp.status()));
  await page.waitForFunction(
    () => typeof window.__APP_CACHE_NAME_FOR_BADGE !== "undefined" || typeof saveState === "function",
    null,
    { timeout: 90000 }
  );
  return Date.now() - t0;
}

async function main() {
  ensureDir(LIGHT_DIR);
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const sw = fs.readFileSync(path.join(ROOT, "sw.js"), "utf8");
  const pageWeight = analyzeHtml(html);
  const cacheMatch = html.match(/APP_CACHE_NAME_FOR_BADGE\s*=\s*"([^"]+)"/);
  const swMatch = sw.match(/CACHE_NAME\s*=\s*"([^"]+)"/);
  const url = "http://" + HOST + ":" + PORT + "/?perf=1";
  assertLoopbackTarget(url, false);

  const report = {
    kind: "pwa-perf-light-regression",
    at: nowIso(),
    targetUrl: url,
    isolation: {
      loopbackOnly: true,
      realUserData: false,
      productionRoom: false
    },
    measured: {
      cacheName: cacheMatch ? cacheMatch[1] : null,
      swCacheName: swMatch ? swMatch[1] : null,
      pageWeight,
      swBytes: Buffer.byteLength(sw, "utf8"),
      coldToInteractiveMs: null,
      warmToInteractiveMs: null,
      renderMs: null
    },
    comparison: { findings: [] },
    verdict: "INFRA_OR_SCRIPT_FAILURE",
    unverifiable: [
      "physical_device",
      "true_dual_device_sync",
      "lighthouse_lab_score",
      "long_run_memory_leak"
    ],
    note: "轻量回归。视口为模拟桌面 1440x900，不是真机。绝对上限通过不能写成没有退化。"
  };

  let server = null;
  let browser = null;
  try {
    server = await startServer();
    browser = await launchBrowser();
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      serviceWorkers: "allow"
    });
    await context.addInitScript(() => {
      window.__PERF_CI_ISOLATED = true;
    });
    await installDefaultDenyWall(context);
    const page = await context.newPage();
    report.measured.coldToInteractiveMs = await measureBoot(page, url);
    const warmSamples = [];
    for (let i = 0; i < 3; i++) {
      const warmT0 = Date.now();
      await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });
      await page.waitForFunction(
        () => typeof window.__APP_CACHE_NAME_FOR_BADGE !== "undefined" || typeof saveState === "function",
        null,
        { timeout: 90000 }
      );
      warmSamples.push(Date.now() - warmT0);
    }
    warmSamples.sort((a, b) => a - b);
    report.measured.warmToInteractiveMs = warmSamples[1];
    report.measured.warmSamplesMs = warmSamples;
    report.measured.renderMs = await page.evaluate(() => {
      if (typeof render !== "function") return null;
      const samples = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        render();
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      return Math.round(samples[2] * 10) / 10;
    });
    await context.close();
    report.verdict = "MEASURED";
  } catch (err) {
    report.infraError = String(err && err.message ? err.message : err);
    report.verdict = "INFRA_OR_SCRIPT_FAILURE";
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise((resolve) => server.close(resolve));
  }

  const baseline = readJson(BASELINE_PATH);
  const findings = report.comparison.findings;
  if (report.verdict !== "INFRA_OR_SCRIPT_FAILURE") {
    if (!baseline || !baseline.metrics) {
      compareMetric(findings, "coldToInteractiveMs", report.measured.coldToInteractiveMs, null, 1.25, 1.6, 60000);
      compareMetric(findings, "warmToInteractiveMs", report.measured.warmToInteractiveMs, null, 1.25, 1.6, 60000);
      compareMetric(findings, "renderMs", report.measured.renderMs, null, 1.25, 1.6, 2000);
      report.verdict = findings.some((f) => f.severity === "regression")
        ? "REGRESSION"
        : "BASELINE_MISSING";
      report.note =
        "尚无轻量基线。本次只做绝对上限检查，不能证明没有退化。可用 --record-baseline 写入本机轻量基线。";
    } else {
      compareMetric(
        findings,
        "indexHtmlBytes",
        pageWeight.totalBytes,
        baseline.metrics.indexHtmlBytes,
        1.08,
        1.15,
        null
      );
      compareMetric(
        findings,
        "coldToInteractiveMs",
        report.measured.coldToInteractiveMs,
        baseline.metrics.coldToInteractiveMs,
        1.25,
        1.6,
        60000
      );
      compareMetric(
        findings,
        "warmToInteractiveMs",
        report.measured.warmToInteractiveMs,
        baseline.metrics.warmToInteractiveMs,
        1.25,
        1.6,
        60000
      );
      compareMetric(
        findings,
        "renderMs",
        report.measured.renderMs,
        baseline.metrics.renderMs,
        1.25,
        1.6,
        2000
      );
      report.verdict = classify(findings);
      report.baselineRef = {
        at: baseline.at,
        cacheName: baseline.cacheName,
        environment: baseline.environment
      };
    }
  }

  if (RECORD_BASELINE && report.verdict !== "INFRA_OR_SCRIPT_FAILURE") {
    const nextBaseline = {
      baselineId: "light-local-v1",
      at: report.at,
      cacheName: report.measured.cacheName,
      note: "本机轻量对照，不是 golden-v1，也不得写入 perf/ci/ci-baseline.json。",
      environment: {
        runnerOs: process.platform,
        browser: "playwright-chromium-or-msedge",
        viewport: "1440x900-simulation"
      },
      metrics: {
        indexHtmlBytes: pageWeight.totalBytes,
        coldToInteractiveMs: report.measured.coldToInteractiveMs,
        warmToInteractiveMs: report.measured.warmToInteractiveMs,
        renderMs: report.measured.renderMs
      }
    };
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(nextBaseline, null, 2));
    report.recordedBaseline = true;
    if (report.verdict === "BASELINE_MISSING") report.verdict = "BASELINE_RECORDED";
  }

  fs.writeFileSync(LATEST_PATH, JSON.stringify(report, null, 2));
  const stamp = stampOf(report.at);
  fs.writeFileSync(path.join(LIGHT_DIR, "run-" + stamp + ".json"), JSON.stringify(report, null, 2));
  if (!fs.existsSync(INDEX_PATH)) {
    fs.writeFileSync(
      INDEX_PATH,
      "# 轻量性能回归索引\n\n> 改代码后的短测。不是 golden-v1，也不是 CI 同环境基线。\n\n| 时间 | 判定 | 缓存 | 冷启动ms | 热启动ms | render ms | HTML字节 |\n|------|------|------|----------|----------|-----------|----------|\n"
    );
  }
  fs.appendFileSync(
    INDEX_PATH,
    "| " +
      report.at +
      " | " +
      report.verdict +
      " | " +
      (report.measured.cacheName || "?") +
      " | " +
      (report.measured.coldToInteractiveMs ?? "?") +
      " | " +
      (report.measured.warmToInteractiveMs ?? "?") +
      " | " +
      (report.measured.renderMs ?? "?") +
      " | " +
      pageWeight.totalBytes +
      " |\n"
  );

  console.log(JSON.stringify(report, null, 2));
  if (report.verdict === "REGRESSION" || report.verdict === "INFRA_OR_SCRIPT_FAILURE") {
    process.exit(1);
  }
}

main();
