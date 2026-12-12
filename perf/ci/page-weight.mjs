/**
 * 离线拆 index.html 体积。不启动浏览器、不访问正式站。
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(__dirname, "../../index.html");

function sectionBytes(html, startRe, endRe) {
  const start = html.search(startRe);
  const end = html.search(endRe);
  if (start < 0 || end < 0 || end <= start) return null;
  return Buffer.byteLength(html.slice(start, end), "utf8");
}

export function analyzeHtml(html) {
  const total = Buffer.byteLength(html, "utf8");
  const style = sectionBytes(html, /<style\b/i, /<\/style>/i);
  const scriptStart = html.search(/<script\b/i);
  const scriptEnd = html.lastIndexOf("</script>");
  const script =
    scriptStart >= 0 && scriptEnd > scriptStart
      ? Buffer.byteLength(html.slice(scriptStart, scriptEnd + "</script>".length), "utf8")
      : null;
  const markup = total - (style || 0) - (script || 0);
  return {
    totalBytes: total,
    styleBytes: style,
    scriptBytes: script,
    markupBytes: markup,
    totalMiB: Math.round((total / (1024 * 1024)) * 100) / 100
  };
}

function main() {
  const html = fs.readFileSync(htmlPath, "utf8");
  const report = analyzeHtml(html);
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
