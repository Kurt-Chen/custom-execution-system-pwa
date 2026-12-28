/**
 * 把已提交的性能历史推到 main；失败则有限重试，仍失败再落到 perf-ci-history。
 * 不改业务代码，不覆盖 golden-v1。
 */
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { gitRaw, parsePorcelainPaths } from "./git-porcelain.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RETRIES = 3;

function git(args, allowFail) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  } catch (err) {
    if (allowFail) return { failed: true, message: String(err && err.stderr ? err.stderr : err) };
    throw err;
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeResult(payload) {
  const dir = path.join(root, "docs/performance-history");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "last-archive-push.json"), JSON.stringify(payload, null, 2));
}

function main() {
  const dirty = gitRaw(["status", "--porcelain", "--untracked-files=all", "--", "docs/performance-history"], root, true);
  if (dirty && dirty.failed) {
    writeResult({ ok: false, reason: "git-status-failed", detail: dirty.message });
    process.exit(1);
  }
  const leftover = parsePorcelainPaths(dirty).filter((file) => {
    const norm = file.replace(/\\/g, "/");
    if (!norm.startsWith("docs/performance-history/")) return false;
    if (norm.startsWith("docs/performance-history/_ci_cache/")) return false;
    if (norm === "docs/performance-history/light/baseline.json") return false;
    if (/\/light\/run-[^/]+\.json$/.test(norm)) return false;
    return true;
  });
  if (leftover.length) {
    writeResult({
      ok: false,
      reason: "history-still-dirty-after-commit",
      detail: leftover
    });
    console.error("history commit left uncommitted history files");
    process.exit(1);
  }

  let lastErr = null;
  for (let i = 1; i <= RETRIES; i++) {
    const pushed = git(["push", "origin", "HEAD:main"], true);
    if (!pushed || !pushed.failed) {
      writeResult({ ok: true, target: "main", attempts: i });
      console.log("pushed history to main on attempt " + i);
      return;
    }
    lastErr = pushed.message;
    console.error("push main failed attempt " + i + ": " + lastErr);
    if (i < RETRIES) sleep(2000 * i);
  }

  writeResult({
    ok: false,
    target: "main",
    attempts: RETRIES,
    reason: "push-main-failed",
    detail: lastErr
  });
  process.exit(1);
}

main();
