/**
 * 解析 git status --porcelain。禁止对整段输出 trim()：
 * 未暂存修改的首列是空格，trim 会吃掉它，随后 slice(3) 把
 * `docs/performance-history/INDEX.md` 误读成 `ocs/performance-history/INDEX.md`。
 */
import { execFileSync } from "child_process";

export function gitRaw(args, cwd, allowFail) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8" });
  } catch (err) {
    if (allowFail) {
      return { failed: true, message: String(err && err.stderr ? err.stderr : err) };
    }
    throw err;
  }
}

export function parsePorcelainPaths(text) {
  const out = [];
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let pathPart = "";
    if (line.length >= 3 && line.charAt(2) === " ") {
      pathPart = line.slice(3);
    } else if (/^[MADRCU?!] /.test(line)) {
      pathPart = line.slice(2);
    } else {
      pathPart = line.trim();
    }
    pathPart = pathPart.trim();
    if (pathPart.includes(" -> ")) {
      pathPart = pathPart.split(" -> ").pop().trim();
    }
    if (pathPart.startsWith("\"") && pathPart.endsWith("\"")) {
      pathPart = pathPart.slice(1, -1).replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
    }
    if (pathPart) out.push(pathPart.replace(/\\/g, "/"));
  }
  return out;
}
