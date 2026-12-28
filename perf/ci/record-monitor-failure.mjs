/**
 * 记录监控闭环失败原因，并累计连续失败次数。不改业务代码，不改基准。
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const historyDir = path.join(root, "docs/performance-history");
const statePath = path.join(historyDir, "monitor-state.json");

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_e) {
    return fallback;
  }
}

const kind = process.argv[2] || "unknown";
const detail = process.argv.slice(3).join(" ") || "";
fs.mkdirSync(historyDir, { recursive: true });
const state = readJson(statePath, {
  consecutiveFailures: 0,
  lastSuccessAt: null,
  lastFailureAt: null,
  lastKind: null,
  lastDetail: null
});

if (kind === "success") {
  state.consecutiveFailures = 0;
  state.lastSuccessAt = new Date().toISOString();
  state.lastKind = "success";
  state.lastDetail = detail || null;
} else {
  state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
  state.lastFailureAt = new Date().toISOString();
  state.lastKind = kind;
  state.lastDetail = detail || null;
}

fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
fs.writeFileSync(
  path.join(historyDir, "last-monitor-event.json"),
  JSON.stringify({ at: new Date().toISOString(), kind, detail, state }, null, 2)
);
console.log(JSON.stringify(state));
if (kind !== "success" && state.consecutiveFailures >= 2) process.exit(2);
