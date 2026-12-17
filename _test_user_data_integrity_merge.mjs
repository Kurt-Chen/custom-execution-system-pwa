/**
 * 用户原文合并回归。只抽取 index.html 里的纯函数，用合成句子。
 * 不打开应用，不读不写 IndexedDB、localStorage 或正式云端。
 */
import fs from "fs";
import path from "path";
import vm from "vm";
import { fileURLToPath } from "url";

const root = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const sw = fs.readFileSync(path.join(root, "sw.js"), "utf8");

const SHORT = "短句";
const LONG = "这是一段故意写得很长的旧句子，用来确认字数不能盖过较新的修改";
const OTHER = "另一台设备上已经保存的真实内容";

function extractFunction(src, name) {
  const sig = "function " + name + "(";
  const start = src.indexOf(sig);
  if (start < 0) throw new Error("missing " + name);
  let i = src.indexOf("{", start);
  let depth = 0;
  let quote = "";
  let escape = false;
  for (; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (escape) {
        escape = false;
        continue;
      }
      if (c === "\\") {
        escape = true;
        continue;
      }
      if (c === quote) quote = "";
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error("unclosed " + name);
}

const names = [
  "userTextStampAt",
  "userTextStampCleared",
  "aliyunGoalsRealMergeStringMap",
  "aliyunGoalsRealMergeLife4000",
  "pickUserProseByEditStamp",
  "assignHabitRemarkKeepingStamp",
  "ensureUserTextStampBag",
  "writeStampedUserText"
];
const prelude = "var state = { moneyGoalLabels: {}, goalWhys: {}, moneyGoalLabelStamps: {}, goalWhysStamps: {} };\n";
const ctx = {};
vm.createContext(ctx);
vm.runInContext(prelude + names.map((name) => extractFunction(html, name)).join("\n"), ctx);

const {
  aliyunGoalsRealMergeStringMap,
  aliyunGoalsRealMergeLife4000,
  pickUserProseByEditStamp,
  assignHabitRemarkKeepingStamp,
  writeStampedUserText
} = ctx;

let failed = 0;
function check(name, ok) {
  console.log(ok ? "OK  " : "FAIL", name);
  if (!ok) failed += 1;
}

function mergeLabels(local, remote, localStamps, remoteStamps) {
  return aliyunGoalsRealMergeStringMap(local, remote, localStamps, remoteStamps);
}

check("string length merge removed", !html.includes("lv.length >= rv.length") && !html.includes("ls.length >= rs.length"));
check("remark length merge removed", !html.includes("rmA.length >= rmB.length"));
check("forge longer-label dedupe removed", !html.includes("rowLabel.length > bestLabel.length"));
check("intentional punch reduce still present", html.includes("isHabitCheckinIntentionalReduce"));
check("cache html", html.includes('APP_CACHE_NAME_FOR_BADGE = "exec-system-pwa-v20261217a"'));
check("cache sw", sw.includes('CACHE_NAME = "exec-system-pwa-v20261217a"'));
check("old cache gone from shell", !html.includes("v20261216c") && !sw.includes("v20261216c"));
check("lunar clear is not refilled", html.includes("!(Number(state.life4000Weeks.birthLunarTextUpdatedAt) > 0)"));
check("sample age goals stay removed", !html.includes("净值达到300万"));

const newerShort = mergeLabels(
  { "40": SHORT },
  { "40": LONG },
  { "40": { updatedAt: 200, cleared: false } },
  { "40": { updatedAt: 100, cleared: false } }
);
check("newer short label beats older long label", newerShort.values["40"] === SHORT && newerShort.stamps["40"].updatedAt === 200);

const cleared = mergeLabels(
  {},
  { "40": LONG },
  { "40": { updatedAt: 300, cleared: true } },
  { "40": { updatedAt: 100, cleared: false } }
);
check("active clear does not resurrect", cleared.values["40"] == null && cleared.stamps["40"].cleared === true);

const again = mergeLabels(cleared.values, { "40": LONG }, cleared.stamps, {});
check("clear survives a second sync", again.values["40"] == null && again.stamps["40"].cleared === true);

const historical = mergeLabels({}, { "41": OTHER }, {}, {});
check("unstamped empty local adopts remote content", historical.values["41"] === OTHER);

const conflict = mergeLabels({ "42": SHORT }, { "42": LONG }, {}, {});
check(
  "unstamped conflict keeps local and seals",
  conflict.values["42"] === SHORT && conflict.stamps["42"].updatedAt > 0 && conflict.stamps["42"].cleared !== true
);
const reconnect = mergeLabels(conflict.values, { "42": LONG }, conflict.stamps, {});
check(
  "offline reconnect does not restore the long text",
  reconnect.values["42"] === SHORT && reconnect.stamps["42"].updatedAt === conflict.stamps["42"].updatedAt
);

const deviceA = { "43": SHORT };
const deviceB = { "43": LONG };
const stampA = { "43": { updatedAt: 1000, cleared: false } };
const stampB = { "43": { updatedAt: 2000, cleared: false } };
check("later device wins even if its text is longer", mergeLabels(deviceA, deviceB, stampA, stampB).values["43"] === LONG);
check(
  "later device wins even if its text is shorter",
  mergeLabels(deviceB, deviceA, stampA, stampB).values["43"] === SHORT
);

const why = mergeLabels(
  { "health:bodyfat": SHORT },
  { "health:bodyfat": LONG },
  { "health:bodyfat": { updatedAt: 9, cleared: false } },
  {}
);
check("why map uses the same stamp rule", why.values["health:bodyfat"] === SHORT);
check("merged values stay plain strings", typeof why.values["health:bodyfat"] === "string");

const life = aliyunGoalsRealMergeLife4000(
  { name: SHORT, nameUpdatedAt: 50, birthDate: "1986-12-02", birthDateUpdatedAt: 10, birthLunarText: "", lastDoneTuesdayKey: "2026-12-08" },
  { name: LONG, nameUpdatedAt: 10, birthDate: "1990-01-01", birthDateUpdatedAt: 40, birthLunarText: LONG, lastDoneTuesdayKey: "2026-12-15" }
);
check("life4000 name is field-scoped", life.name === SHORT && life.nameUpdatedAt === 50);
check("life4000 birth date does not follow the name", life.birthDate === "1990-01-01" && life.birthDateUpdatedAt === 40);
check("life4000 empty local lunar adopts remote", life.birthLunarText === LONG);
check("tuesday key stays chronological", life.lastDoneTuesdayKey === "2026-12-15");

const lifeClear = aliyunGoalsRealMergeLife4000(
  { name: "", nameUpdatedAt: 80, birthDate: "", birthLunarText: "" },
  { name: LONG, nameUpdatedAt: 20, birthDate: "", birthLunarText: "" }
);
check("newer empty name stays empty", lifeClear.name === "" && lifeClear.nameUpdatedAt === 80);

const remark = pickUserProseByEditStamp(SHORT, LONG, 500, 100);
check("newer short remark beats older long remark", remark.text === SHORT && remark.updatedAt === 500);
const remarkHist = pickUserProseByEditStamp("", LONG, 0, 0);
check("unstamped empty remark adopts the other side", remarkHist.text === LONG && remarkHist.updatedAt === 0);
const remarkConflict = pickUserProseByEditStamp(SHORT, LONG, 0, 0);
check("unstamped remark conflict does not pick by length", remarkConflict.text === SHORT && remarkConflict.updatedAt > 0);

const kept = {};
assignHabitRemarkKeepingStamp(kept, { remark: SHORT, remarkUpdatedAt: 42 }, SHORT);
check("unchanged remark keeps its stamp", kept.remark === SHORT && kept.remarkUpdatedAt === 42);
const edited = {};
assignHabitRemarkKeepingStamp(edited, { remark: LONG, remarkUpdatedAt: 42 }, SHORT);
check("changed remark gets a new stamp", edited.remark === SHORT && edited.remarkUpdatedAt > 42);
const blank = {};
check("empty remark helper does not invent text", assignHabitRemarkKeepingStamp(blank, { remark: LONG, remarkUpdatedAt: 42 }, "") === "" && blank.remark == null);

ctx.state = { moneyGoalLabels: {}, goalWhys: {}, moneyGoalLabelStamps: {}, goalWhysStamps: {} };
check("saving a why writes the text and a stamp", writeStampedUserText("goalWhys", "goalWhysStamps", "k", SHORT, false) === true);
check("why text is verbatim", ctx.state.goalWhys.k === SHORT && ctx.state.goalWhysStamps.k.cleared === false);
check("same why does not bump the stamp", writeStampedUserText("goalWhys", "goalWhysStamps", "k", SHORT, false) === false);
const whyAt = ctx.state.goalWhysStamps.k.updatedAt;
check("clearing a why removes the text and marks cleared", writeStampedUserText("goalWhys", "goalWhysStamps", "k", "", true) === true);
check("cleared why is absent", ctx.state.goalWhys.k == null && ctx.state.goalWhysStamps.k.cleared === true && ctx.state.goalWhysStamps.k.updatedAt >= whyAt);
const afterClear = mergeLabels(ctx.state.goalWhys, { k: LONG }, ctx.state.goalWhysStamps, { k: { updatedAt: 1, cleared: false } });
check("cleared why is not restored by the longer cloud string", afterClear.values.k == null);

console.log(failed ? "FAILED " + failed : "ALL_PASS");
process.exit(failed ? 1 : 0);
