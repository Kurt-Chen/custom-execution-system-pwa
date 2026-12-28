/**
 * 只提交 docs/performance-history 下的指标归档。
 * 工作区其它脏文件只记录、不阻断，避免 CI 残留把归档整段打失败。
 * 禁止改 golden-v1、ci-baseline.json 或业务代码。
 */
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { gitRaw, parsePorcelainPaths } from "./git-porcelain.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const allowedPrefix = "docs/performance-history/";
const blocked = [
  "docs/performance-history/_ci_cache/",
  "docs/performance-history/light/baseline.json",
  "docs/PERFORMANCE_GOLDEN_BASELINE.md",
  "perf/ci/ci-baseline.json"
];

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function isAllowedHistoryFile(file) {
  const norm = String(file || "").replace(/\\/g, "/");
  if (!norm.startsWith(allowedPrefix)) return false;
  if (blocked.some((b) => norm === b || norm.startsWith(b))) return false;
  if (/\/light\/run-[^/]+\.json$/.test(norm)) return false;
  if (norm.endsWith("/baseline.json") && norm.includes("/light/")) return false;
  return true;
}

function writeFailure(reason, extra) {
  const dir = path.join(root, "docs/performance-history");
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    at: new Date().toISOString(),
    step: "publish-history",
    reason,
    extra: extra || null
  };
  fs.writeFileSync(path.join(dir, "last-archive-error.json"), JSON.stringify(payload, null, 2));
}

function main() {
  let statusAll = "";
  try {
    statusAll = gitRaw(["status", "--porcelain", "--untracked-files=all"], root);
  } catch (err) {
    writeFailure("git-status-failed", String(err && err.message ? err.message : err));
    throw err;
  }
  const allPaths = parsePorcelainPaths(statusAll);
  const historyPaths = allPaths.filter((file) => file.replace(/\\/g, "/").startsWith(allowedPrefix));
  const outside = allPaths.filter((file) => !file.replace(/\\/g, "/").startsWith(allowedPrefix));
  if (outside.length) {
    console.log("ignoring dirty paths outside performance history:");
    outside.forEach((f) => console.log(" - " + f));
  }
  if (!historyPaths.length) {
    console.log("no history changes");
    return;
  }
  const add = [];
  for (let i = 0; i < historyPaths.length; i++) {
    const file = historyPaths[i];
    if (isAllowedHistoryFile(file)) add.push(file);
    else console.log("skip non-archive history path: " + file);
  }
  if (!add.length) {
    console.log("no history files");
    return;
  }
  git(["add", "--", ...add]);
  const cached = git(["diff", "--cached", "--name-only"]);
  const cachedBad = cached
    .split("\n")
    .filter(Boolean)
    .filter((f) => !isAllowedHistoryFile(f));
  if (cachedBad.length) {
    git(["reset", "HEAD"]);
    writeFailure("cached-unexpected-files", cachedBad);
    console.error("cached unexpected files");
    process.exit(1);
  }
  if (!git(["diff", "--cached", "--name-only"])) {
    console.log("nothing staged");
    return;
  }
  git(["config", "user.email", "github-actions[bot]@users.noreply.github.com"]);
  git(["config", "user.name", "github-actions[bot]"]);
  git(["commit", "-m", "Record isolated performance healthcheck metrics."]);
  console.log("committed performance history");
}

try {
  main();
} catch (err) {
  writeFailure("publish-exception", String(err && err.stack ? err.stack : err));
  console.error(err);
  process.exit(1);
}
