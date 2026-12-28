/**
 * 体检入口：基础设施失败最多再试 2 次。性能退化不重试，避免把退化跑成通过。
 */
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reportsDir = path.join(__dirname, "reports");
const MAX_ATTEMPTS = 3;

function readVerdict() {
  try {
    return JSON.parse(fs.readFileSync(path.join(reportsDir, "latest.json"), "utf8"));
  } catch (_e) {
    return null;
  }
}

function runOnce() {
  return spawnSync(process.execPath, ["biweekly-healthcheck.mjs"], {
    cwd: __dirname,
    stdio: "inherit",
    env: process.env
  });
}

const attempts = [];
let lastCode = 1;
for (let i = 1; i <= MAX_ATTEMPTS; i++) {
  const result = runOnce();
  lastCode = result.status == null ? 1 : result.status;
  const report = readVerdict();
  attempts.push({
    attempt: i,
    exitCode: lastCode,
    verdict: report && report.verdict,
    infraError: report && report.infraError ? String(report.infraError).slice(0, 500) : null
  });
  const infra = lastCode === 2 || (report && report.verdict === "INFRA_OR_SCRIPT_FAILURE");
  if (!infra) break;
  if (i < MAX_ATTEMPTS) {
    console.error("[perf-ci] infra failure, retry " + (i + 1) + "/" + MAX_ATTEMPTS);
  }
}

fs.mkdirSync(reportsDir, { recursive: true });
fs.writeFileSync(
  path.join(reportsDir, "retry-log.json"),
  JSON.stringify({ at: new Date().toISOString(), attempts }, null, 2)
);
process.exit(lastCode);
