/**
 * 归档脚本回归：历史目录以外的脏文件不得再阻断提交。
 * 在临时 git 仓库运行，不碰正式工作区业务文件。
 */
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { parsePorcelainPaths } from "./git-porcelain.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publisherSrc = path.join(__dirname, "publish-history.mjs");
const porcelainSrc = path.join(__dirname, "git-porcelain.mjs");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const parsed = parsePorcelainPaths(" M docs/performance-history/INDEX.md\n?? docs/performance-history/entries/run.json\n");
if (parsed[0] !== "docs/performance-history/INDEX.md" || parsed[1] !== "docs/performance-history/entries/run.json") {
  throw new Error("porcelain parser lost INDEX.md: " + JSON.stringify(parsed));
}
const trimmedTrap = parsePorcelainPaths("M docs/performance-history/INDEX.md\n");
if (trimmedTrap[0] !== "docs/performance-history/INDEX.md") {
  throw new Error("trimmed porcelain line was not recovered: " + JSON.stringify(trimmedTrap));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perf-publish-test-"));
fs.mkdirSync(path.join(tmp, "perf/ci"), { recursive: true });
fs.mkdirSync(path.join(tmp, "docs/performance-history/entries"), { recursive: true });
fs.copyFileSync(publisherSrc, path.join(tmp, "perf/ci/publish-history.mjs"));
fs.copyFileSync(porcelainSrc, path.join(tmp, "perf/ci/git-porcelain.mjs"));
fs.writeFileSync(path.join(tmp, "index.html"), "shell\n");
fs.writeFileSync(path.join(tmp, "docs/performance-history/INDEX.md"), "index\n");
git(tmp, ["init"]);
git(tmp, ["config", "user.email", "test@example.com"]);
git(tmp, ["config", "user.name", "test"]);
git(tmp, ["add", "."]);
git(tmp, ["commit", "-m", "init"]);

fs.writeFileSync(path.join(tmp, "docs/performance-history/INDEX.md"), "index\nnew\n");
fs.writeFileSync(path.join(tmp, "docs/performance-history/entries/run.json"), "{}\n");
fs.mkdirSync(path.join(tmp, "docs/performance-history/_ci_cache"), { recursive: true });
fs.writeFileSync(path.join(tmp, "docs/performance-history/_ci_cache/streak.json"), "{}\n");
fs.writeFileSync(path.join(tmp, "ci-leftover.txt"), "dirty\n");

const run = spawnSync(process.execPath, ["perf/ci/publish-history.mjs"], {
  cwd: tmp,
  encoding: "utf8"
});
if (run.status !== 0) {
  console.error(run.stdout);
  console.error(run.stderr);
  throw new Error("publisher failed with leftover dirt");
}
const log = git(tmp, ["log", "-1", "--name-only", "--pretty=format:%s"]);
if (!log.includes("Record isolated performance healthcheck metrics.")) {
  throw new Error("missing history commit");
}
if (!log.includes("docs/performance-history/INDEX.md")) {
  throw new Error("INDEX.md was not archived");
}
if (/(^|[\s-])ocs\/performance-history\//.test(String(run.stdout || "") + String(run.stderr || ""))) {
  throw new Error("porcelain trim bug still present");
}
if (log.includes("ci-leftover.txt") || log.includes("_ci_cache")) {
  throw new Error("publisher committed non-archive files");
}
const leftover = git(tmp, ["status", "--porcelain", "--", "ci-leftover.txt"]);
if (!leftover) throw new Error("outside dirt disappeared unexpectedly");
console.log("publish-history closed-loop test PASS");
console.log(tmp);
