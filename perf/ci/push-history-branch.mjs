/**
 * 把本次 docs/performance-history 追加到 perf-ci-history。
 * 不删除已有条目。main 被分支保护拒绝时，历史仍留在这条分支。
 * 不修改分支保护，不推业务源码。
 */
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BRANCH = "perf-ci-history";

function git(args, cwd, allowFail) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  } catch (err) {
    if (allowFail) return "";
    throw err;
  }
}

function copyNewEntries(fromDir, toDir) {
  const src = path.join(fromDir, "entries");
  const dest = path.join(toDir, "entries");
  if (!fs.existsSync(src)) return [];
  fs.mkdirSync(dest, { recursive: true });
  const added = [];
  const names = fs.readdirSync(src);
  for (let i = 0; i < names.length; i++) {
    if (!names[i].endsWith(".json")) continue;
    const target = path.join(dest, names[i]);
    if (fs.existsSync(target)) continue;
    fs.copyFileSync(path.join(src, names[i]), target);
    added.push(names[i]);
  }
  return added;
}

function main() {
  const subject = git(["log", "-1", "--format=%s"], root, true);
  if (subject !== "Record isolated performance healthcheck metrics.") {
    console.log("no new history commit on this runner");
    return;
  }
  const remote = git(["remote", "get-url", "origin"], root);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perf-hist-branch-"));
  git(["init"], tmp);
  git(["remote", "add", "origin", remote], tmp);
  const fetched = git(["fetch", "origin", BRANCH], tmp, true);
  const hasBranch = git(["rev-parse", "--verify", "FETCH_HEAD"], tmp, true);
  if (hasBranch && fetched !== undefined) {
    git(["checkout", "-B", BRANCH, "FETCH_HEAD"], tmp);
  } else {
    git(["checkout", "--orphan", BRANCH], tmp);
  }
  const added = copyNewEntries(path.join(root, "docs/performance-history"), path.join(tmp, "docs/performance-history"));
  const indexSrc = path.join(root, "docs/performance-history/INDEX.md");
  const indexDest = path.join(tmp, "docs/performance-history/INDEX.md");
  if (fs.existsSync(indexSrc)) {
    fs.mkdirSync(path.dirname(indexDest), { recursive: true });
    const incoming = fs.readFileSync(indexSrc, "utf8");
    const prev = fs.existsSync(indexDest) ? fs.readFileSync(indexDest, "utf8") : "";
    if (!prev) fs.writeFileSync(indexDest, incoming);
    else if (!prev.includes(added[0] || "___none___")) {
      const extra = incoming.split("\n").filter((line) => line && !prev.includes(line));
      if (extra.length) fs.appendFileSync(indexDest, (prev.endsWith("\n") ? "" : "\n") + extra.join("\n") + "\n");
    }
  }
  for (const name of ["latest-summary.md", "streak-state.json"]) {
    const src = path.join(root, "docs/performance-history", name);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(tmp, "docs/performance-history", name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  git(["config", "user.email", "github-actions[bot]@users.noreply.github.com"], tmp);
  git(["config", "user.name", "github-actions[bot]"], tmp);
  git(["add", "--", "docs/performance-history"], tmp);
  const cached = git(["diff", "--cached", "--name-only"], tmp, true);
  if (!cached) {
    console.log("history branch already has these entries");
    return;
  }
  const bad = cached.split("\n").filter((f) => f && !f.startsWith("docs/performance-history/"));
  if (bad.length) {
    console.error("refusing to publish non-history files");
    process.exit(1);
  }
  git(["commit", "-m", "Archive performance history without deleting earlier entries."], tmp);
  git(["push", "origin", "HEAD:" + BRANCH], tmp);
  console.log("pushed " + BRANCH + " added=" + added.length);
}

main();
