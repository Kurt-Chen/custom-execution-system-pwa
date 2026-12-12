/**
 * 不启动浏览器、不访问正式站。
 */
import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { compareToCiBaseline } from "./compare.mjs";
import { loadStreakState, saveStreakState, shouldSkipScheduledRerun, updateStreakAndEscalate } from "./history.mjs";
import { assertLoopbackTarget, noteFinishedRequest } from "./network-wall.mjs";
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
    2,
    { mode: "biweekly", testedMetrics: ["persistCount_B"] }
  );
  saveStreakState(dir, first);
  const second = loadStreakState(dir);
  updateStreakAndEscalate(
    second,
    [{ metric: "persistCount_B", severity: "regression", message: "persist=10" }],
    2,
    { mode: "biweekly", testedMetrics: ["persistCount_B"] }
  );
  assert.strictEqual(second.metrics["biweekly:persistCount_B"].consecutiveBad, 2);
  second.metrics["monthly:persistCount_spaced"] = { consecutiveBad: 2 };
  updateStreakAndEscalate(second, [], 2, {
    mode: "biweekly",
    testedMetrics: ["persistCount_B"]
  });
  assert.strictEqual(second.metrics["biweekly:persistCount_B"].consecutiveBad, 0);
  assert.strictEqual(second.metrics["monthly:persistCount_spaced"].consecutiveBad, 2);
}

function testSkipOnlySameDayPass() {
  const summaries = [
    { at: "2026-12-16T00:20:00.000Z", mode: "biweekly", verdict: "REGRESSION" },
    { at: "2026-12-16T00:30:00.000Z", mode: "monthly", verdict: "PASS" }
  ];
  assert.strictEqual(shouldSkipScheduledRerun(summaries, "biweekly", "2026-12-16T12:17:00.000Z"), null);
  const withPass = summaries.concat([
    { at: "2026-12-16T00:40:00.000Z", mode: "biweekly", verdict: "PASS" }
  ]);
  assert.ok(shouldSkipScheduledRerun(withPass, "biweekly", "2026-12-16T12:17:00.000Z"));
  assert.strictEqual(shouldSkipScheduledRerun(withPass, "biweekly", "2026-12-17T00:17:00.000Z"), null);
}

function testLoopbackOnly() {
  assert.throws(() => assertLoopbackTarget("https://kurt-chen.github.io/custom-execution-system-pwa/", false));
  assert.doesNotThrow(() => assertLoopbackTarget("http://127.0.0.1:8765/", false));
}

function testAbsoluteOnlySentence() {
  const compared = compareToCiBaseline(
    { metrics: null, thresholds: { absoluteCeilings: {} }, environment: {} },
    { boot: { toInteractiveMs: 1000 } },
    { runnerOs: "Linux", browser: "chromium" }
  );
  assert.ok(
    compared.findings.some((f) => f.message === "仅通过绝对上限检查，不能证明性能没有退化")
  );
}

function testImmediateFlushFailsBurstCeiling() {
  const compared = compareToCiBaseline(
    {
      metrics: null,
      thresholds: { absoluteCeilings: { persistCount_B: 3 } },
      environment: {}
    },
    { scenarioB: { burst: { persistCount: 12 } } },
    { runnerOs: "Linux", browser: "chromium" }
  );
  assert.strictEqual(compared.severity, "regression");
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
testSkipOnlySameDayPass();
testLoopbackOnly();
testAbsoluteOnlySentence();
testImmediateFlushFailsBurstCeiling();
testFinishedRequestCounterMoves();
testHarnessDoesNotUsePageRequest();
testRelativeDetection();
console.log("perf-ci unit checks ok");

function envOk() {
  return { runnerOs: "Linux", browser: "chromium", targetUrl: "http://127.0.0.1:8765/" };
}

function baselineWith(metrics) {
  return {
    metrics,
    thresholds: {
      warningRatio: 1.25,
      regressionRatio: 1.6,
      nearZeroWarningDeltaMs: 100,
      nearZeroRegressionDeltaMs: 400,
      absoluteCeilings: {
        bootToInteractiveMs: 60000,
        stringifyMs_B: 2000,
        persistCount_B: 3,
        longTaskMaxMs_B: 8000
      }
    },
    environment: { runnerOs: "Linux", browser: "chromium", targetUrl: "http://127.0.0.1:8765/" }
  };
}

function testFinishedRequestCounterMoves() {
  const safety = { completedNonLoopback: 0 };
  assert.strictEqual(noteFinishedRequest(safety, "http://127.0.0.1:8765/index.html"), false);
  assert.strictEqual(safety.completedNonLoopback, 0);
  assert.strictEqual(
    noteFinishedRequest(safety, "https://exec-smoke-a-gbhrcsrizq.cn-hangzhou.fcapp.run/"),
    true
  );
  assert.strictEqual(safety.completedNonLoopback, 1);
}

function testHarnessDoesNotUsePageRequest() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const files = ["biweekly-healthcheck.mjs", "fault-injection.mjs"];
  for (let i = 0; i < files.length; i++) {
    const text = fs.readFileSync(path.join(dir, files[i]), "utf8");
    assert.strictEqual(text.includes("page.request"), false, files[i]);
    assert.strictEqual(text.includes("context.request."), false, files[i]);
  }
}

function testRelativeDetection() {
  const normal = compareToCiBaseline(
    baselineWith({ bootToInteractiveMs: 1500, stringifyMs_B: 2, persistCount_B: 2 }),
    { boot: { toInteractiveMs: 1600 }, scenarioB: { burst: { stringifyMs: 3, persistCount: 2 } } },
    envOk()
  );
  assert.strictEqual(normal.severity, "ok");

  const mild = compareToCiBaseline(
    baselineWith({ bootToInteractiveMs: 1500 }),
    { boot: { toInteractiveMs: 1900 } },
    envOk()
  );
  assert.strictEqual(mild.severity, "warning");

  const severe = compareToCiBaseline(
    baselineWith({ bootToInteractiveMs: 1500 }),
    { boot: { toInteractiveMs: 5000 } },
    envOk()
  );
  assert.strictEqual(severe.severity, "regression");
  assert.ok(severe.findings.some((f) => f.kind === "relative"));

  const near = compareToCiBaseline(
    baselineWith({ stringifyMs_B: 2 }),
    { scenarioB: { burst: { stringifyMs: 500 } } },
    envOk()
  );
  assert.strictEqual(near.severity, "regression");
  assert.ok(near.findings.some((f) => f.kind === "relative_absolute_delta"));
}
