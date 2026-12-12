/**
 * 只提交 docs/performance-history 下的指标归档。
 * 其它路径有改动则拒绝提交，避免体检把业务代码推上 main。
 */
import { execFileSync } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const allowedPrefix = "docs/performance-history/";

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function main() {
  const status = git(["status", "--porcelain", "--untracked-files=all"]);
  if (!status) {
    console.log("no history changes");
    return;
  }
  const lines = status.split("\n").filter(Boolean);
  const bad = [];
  const add = [];
  for (const line of lines) {
    const file = line.slice(3).trim();
    if (!file.startsWith(allowedPrefix)) bad.push(file);
    else add.push(file);
  }
  if (bad.length) {
    console.error("refusing to commit paths outside performance history:");
    bad.forEach((f) => console.error(" - " + f));
    process.exit(1);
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
    .filter((f) => !f.startsWith(allowedPrefix));
  if (cachedBad.length) {
    git(["reset", "HEAD"]);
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

main();
