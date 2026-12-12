/**
 * 不启动浏览器、不访问正式站。
 */
import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { compareToCiBaseline } from "./compare.mjs";
import { loadStreakState, saveStreakState, updateStreakAndEscalate } from "./history.mjs";
import {
  classifyCacheAdvance,
  isAliyunHost,
  isLooseSyncUrl,
  isProductionCloudHost,
  resourceNetworkBytes,
  sumNetworkBytes
} from "./metrics.mjs";
import { analyzeHtml } from "./page-weight.mjs";

function testBytes() {
  assert.strictEqual(resourceNetworkBytes({ transferSize: 0, encodedBodySize: 2322530 }), 0);
  assert.strictEqual(resourceNetworkBytes({ transferSize: 1200, encodedBodySize: 2322530 }), 1200);
  assert.strictEqual(
    sumNetworkBytes([
      { transferSize: 0, encodedBodySize: 2322530 },
      { transferSize: 40, encodedBodySize: 40 }
    ]),
    40
  );
}

function testHosts() {
  assert.strictEqual(isAliyunHost("https://bucket.oss-cn-hangzhou.aliyuncs.com/a"), true);
  assert.strictEqual(isAliyunHost("https://exec-smoke.example.cn-hangzhou.fcapp.run/x"), true);
  assert.strictEqual(isAliyunHost("https://kurt-chen.github.io/custom-execution-system-pwa/"), false);
  assert.strictEqual(isProductionCloudHost("https://foo.firebaseio.com/rooms/x.json"), true);
  assert.strictEqual(isLooseSyncUrl("https://example.com/sync-widget.js"), true);
  assert.strictEqual(isAliyunHost("https://example.com/sync-widget.js"), false);
}

function testCacheAdvanceDoesNotWarn() {
  const finding = classifyCacheAdvance("exec-system-pwa-v20261212b", "exec-system-pwa-v20261104m");
  assert.strictEqual(finding.severity, "info");
  const baseline = {
    baselineId: "ci-ubuntu-chromium-v1",
    metrics: null,
    formalReference: { expectedCacheName: "exec-system-pwa-v20261104m" },
    thresholds: { absoluteCeilings: { bootToInteractiveMs: 60000 } },
    environment: { runnerOs: "Linux", browser: "chromium" }
  };
  const compared = compareToCiBaseline(
    baseline,
    { cacheName: "exec-system-pwa-v20261212b", boot: { toInteractiveMs: 2000 } },
    { runnerOs: "Linux", browser: "chromium", chromiumVersion: null, targetUrl: "http://127.0.0.1/" }
  );
  assert.notStrictEqual(compared.severity, "warning");
  assert.notStrictEqual(compared.severity, "regression");
  const cacheFinding = compared.findings.find((f) => f.metric === "cacheName");
  assert.ok(cacheFinding);
  assert.strictEqual(cacheFinding.severity, "info");
}

function testStreakChainsOnDisk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-streak-"));
  const first = loadStreakState(dir);
  updateStreakAndEscalate(
    first,
    [{ metric: "persistCount_B", severity: "regression", message: "persist=10" }],
    2
  );
  saveStreakState(dir, first);
  const second = loadStreakState(dir);
  updateStreakAndEscalate(
    second,
    [{ metric: "persistCount_B", severity: "regression", message: "persist=10" }],
    2
  );
  assert.strictEqual(second.metrics.persistCount_B.consecutiveBad, 2);
  const cleared = loadStreakState(dir);
  updateStreakAndEscalate(cleared, [], 2);
  assert.strictEqual(cleared.metrics.persistCount_B.consecutiveBad, 0);
}

function testPageWeight() {
  const html = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../index.html"),
    "utf8"
  );
  const report = analyzeHtml(html);
  assert.ok(report.totalBytes > 5 * 1024 * 1024);
  assert.ok(report.scriptBytes > report.styleBytes);
  assert.ok(report.scriptBytes > report.totalBytes * 0.5);
}

function testCeilingStillFailsPersist10() {
  const baseline = {
    metrics: null,
    formalReference: { expectedCacheName: "exec-system-pwa-v20261104m" },
    thresholds: { absoluteCeilings: { persistCount_B: 8, stringifyCount_B: 8 } },
    environment: { runnerOs: "Linux", browser: "chromium" }
  };
  const compared = compareToCiBaseline(
    baseline,
    {
      cacheName: "exec-system-pwa-v20261104m",
      scenarioB: { persistCount: 10, stringifyCount: 10 }
    },
    { runnerOs: "Linux", browser: "chromium" }
  );
  assert.strictEqual(compared.severity, "regression");
}

testBytes();
testHosts();
testCacheAdvanceDoesNotWarn();
testStreakChainsOnDisk();
testPageWeight();
testCeilingStillFailsPersist10();
console.log("perf-ci unit checks ok");
