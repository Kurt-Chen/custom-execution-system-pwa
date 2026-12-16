/**
 * 年岁目标原文保护回归。
 * 只读取 index.html 里的函数，用合成句子跑合并 / 保存时间戳 / 空槽。
 * 不打开应用，不读不写 IndexedDB、localStorage 或云端。
 */
import fs from "fs";
import path from "path";
import vm from "vm";
import { fileURLToPath } from "url";

const root = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

const OLD_TITLE = "关系：和家人每周有一次不被打断的晚饭";
const NEW_TITLE = "关系：不缺高质量的女朋友";
const WEALTH = "财富：①净资产高于$100万（>￥700万），②还清跟爸妈借的钱，并给再他们50万。";
const USER_WHY = "用户自己写的原因，不要被替换。";
const LONGER_WHY = "这是一段更长的为什么，如果按字数合并，会把用户较短的新目标整槽盖掉。";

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
  "normalizeAgeGoalSlot",
  "ageGoalSlotHasAnyContent",
  "ageGoalSlotFingerprint",
  "withAgeGoalSlotEditStamp",
  "readAgeGoalSlotDeletes",
  "ageGoalSlotDeleteMapKey",
  "ageGoalSlotSuppressedByDelete",
  "mergeAgeGoalSlotDeletes",
  "aliyunGoalsRealSlotContentScore",
  "ageGoalSlotSyncUpdatedAt",
  "aliyunGoalsRealPickAgeGoalSlot",
  "aliyunGoalsRealMergeAgeGoals",
  "ensureDefaultAge40Goals"
];

const prelude = 'var AGE_GOAL_SLOT_DELETES_KEY = "__slotDeletes";\n';
const code = prelude + names.map((name) => extractFunction(html, name)).join("\n");
const ctx = {};
vm.createContext(ctx);
vm.runInContext(code, ctx);

const {
  withAgeGoalSlotEditStamp,
  ageGoalSlotFingerprint,
  aliyunGoalsRealMergeAgeGoals,
  aliyunGoalsRealSlotContentScore,
  ensureDefaultAge40Goals
} = ctx;

let failed = 0;
function check(name, ok) {
  console.log(ok ? "OK  " : "FAIL", name);
  if (!ok) failed += 1;
}

function slot(title, extra) {
  return Object.assign(
    { title: title, detail: "", why: "", giveUp: "", cost: "" },
    extra || {}
  );
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

check("sample goals removed from index", !html.includes("净值达到300万"));
check("no length winner in age merge", !html.includes("lScore >= rScore"));
check("picker present", html.includes("function aliyunGoalsRealPickAgeGoalSlot"));
check("left reads ageGoals title", /state\.ageGoals && state\.ageGoals\[String\(age\)\][\s\S]{0,400}title: slot\.title/.test(html));
const saveFn = extractFunction(html, "saveSingleAgeGoalSlot");
const deleteFn = extractFunction(html, "deleteAgeGoalSlot");
check(
  "save paints left without redrawing every row",
  /forgetAgeGoalRowOpen\(age, slotIdx\);\s*try \{\s*renderTodayPlanCurrentAgeGoals\(\);/.test(saveFn) &&
    !saveFn.includes("render();")
);
check("single save does not read other rows", !saveFn.includes("captureAgeGoalEditDraftsFromDom"));
check("single save does not leave edit for every row", !saveFn.includes("exitAgeGoalsEditMode"));
check("delete does not redraw the age list", !deleteFn.includes("renderAgeGoalsCountdown") && !deleteFn.includes("captureAgeGoalEditDraftsFromDom"));
check("group save is disabled", html.includes("禁止整组覆盖保存") && !html.includes("全部保存"));
check("row edit does not rebuild the whole age", html.includes("const editThisAge = false;"));
check("cloud apply rebases onto live slots", html.includes("aliyunGoalsRealMergeAgeGoals(state.ageGoals, slice.ageGoals)"));
check("blue slot save button removed", !html.includes("age-goal-slot-save-btn"));
check("focus-title menu removed", !html.includes("聚焦标题"));
check("view save starts disabled", /menuSave\.disabled = true;/.test(html));
check("edit opens one row", html.includes("function beginAgeGoalRowEdit"));
check("dinner sentence is not hardcoded", !html.includes(OLD_TITLE));
check("girlfriend sentence is not hardcoded", !html.includes(NEW_TITLE));
check("old dinner text is longer", OLD_TITLE.length > NEW_TITLE.length);

const stamped = withAgeGoalSlotEditStamp(slot(OLD_TITLE, { updatedAt: 10, why: USER_WHY }), {
  title: NEW_TITLE,
  why: USER_WHY
});
check("save keeps new title verbatim", stamped.title === NEW_TITLE);
check("save does not keep old title", stamped.title !== OLD_TITLE);
check("save keeps why verbatim", stamped.why === USER_WHY);
check("save stamps newer time", stamped.updatedAt > 10);

const restamp = withAgeGoalSlotEditStamp(stamped, { title: NEW_TITLE, why: USER_WHY });
check("unchanged save keeps the same stamp", restamp.updatedAt === stamped.updatedAt);
check("unchanged save keeps the same title", restamp.title === NEW_TITLE);

const emptyState = { ageGoals: { "40": [] } };
const seeded = ensureDefaultAge40Goals();
check("empty age does not get sample text", seeded === false && emptyState.ageGoals["40"].length === 0);

const localSaved = {
  "41": [slot(WEALTH), stamped]
};
const cloudOld = {
  "41": [slot(WEALTH), slot(OLD_TITLE, { why: LONGER_WHY })]
};
check(
  "old cloud slot scores higher by length",
  aliyunGoalsRealSlotContentScore(cloudOld["41"][1]) > aliyunGoalsRealSlotContentScore(localSaved["41"][1])
);

let merged = aliyunGoalsRealMergeAgeGoals(clone(localSaved), clone(cloudOld));
check("sync keeps shorter saved title", merged["41"][1].title === NEW_TITLE);
check("sync does not restore dinner text", merged["41"][1].title !== OLD_TITLE);
check("sync keeps the other goal verbatim", merged["41"][0].title === WEALTH);
check("sync does not borrow the longer why", merged["41"][1].why === USER_WHY);

const persisted = clone(merged);
const cloudAfterUpload = clone(persisted);
merged = aliyunGoalsRealMergeAgeGoals(clone(persisted), clone(cloudAfterUpload));
check("second sync stays on the saved title", merged["41"][1].title === NEW_TITLE);

const refreshed = clone(persisted);
check("refresh reads the saved title", refreshed["41"][1].title === NEW_TITLE);

const noStampLocal = { "41": [slot(NEW_TITLE, { why: USER_WHY })] };
const noStampRemote = { "41": [slot(OLD_TITLE, { why: LONGER_WHY })] };
merged = aliyunGoalsRealMergeAgeGoals(clone(noStampLocal), clone(noStampRemote));
check("without timestamps local shorter text still wins", merged["41"][1] ? false : merged["41"][0].title === NEW_TITLE);
check("without timestamps why stays local", merged["41"][0].why === USER_WHY);
check("conflict seal does not rewrite title", merged["41"][0].title === NEW_TITLE);

const olderLocal = { "41": [slot(OLD_TITLE, { updatedAt: 100 })] };
const newerRemote = { "41": [slot(NEW_TITLE, { updatedAt: 300, why: USER_WHY })] };
merged = aliyunGoalsRealMergeAgeGoals(clone(olderLocal), clone(newerRemote));
check("newer remote short text wins by time", merged["41"][0].title === NEW_TITLE);
check("newer remote why kept verbatim", merged["41"][0].why === USER_WHY);

const deletedFp = ageGoalSlotFingerprint(slot(OLD_TITLE));
const deletedLocal = {
  "41": [slot("")],
  __slotDeletes: { "41:0": { at: 50, fp: deletedFp } }
};
const deletedRemote = { "41": [slot(OLD_TITLE)] };
merged = aliyunGoalsRealMergeAgeGoals(clone(deletedLocal), clone(deletedRemote));
check("tombstone blocks old text from returning", ageGoalSlotFingerprint(merged["41"][0]) === "");

const emptyLocal = { "42": [slot("")] };
const filledRemote = { "42": [slot(NEW_TITLE)] };
merged = aliyunGoalsRealMergeAgeGoals(clone(emptyLocal), clone(filledRemote));
check("other device content can fill a never-written empty slot", merged["42"][0].title === NEW_TITLE);

const clearedLocal = { "41": [slot("", { updatedAt: 400 })] };
const longRemote = { "41": [slot(OLD_TITLE, { updatedAt: 100, why: LONGER_WHY })] };
merged = aliyunGoalsRealMergeAgeGoals(clone(clearedLocal), clone(longRemote));
check("newer clear beats older long cloud text", ageGoalSlotFingerprint(merged["41"][0]) === "");
check("clear keeps its stamp", Number(merged["41"][0].updatedAt) === 400);
const clearedAgain = aliyunGoalsRealMergeAgeGoals(clone(merged), clone(longRemote));
check("clear survives a second sync", ageGoalSlotFingerprint(clearedAgain["41"][0]) === "");

const replaced = aliyunGoalsRealMergeAgeGoals(
  { "41": [slot(NEW_TITLE, { updatedAt: 500, why: USER_WHY })] },
  { "41": [slot(OLD_TITLE, { updatedAt: 120, why: LONGER_WHY })] }
);
check("newer short replace beats older long text", replaced["41"][0].title === NEW_TITLE);
check("replace does not take the longer why", replaced["41"][0].why === USER_WHY);

const rowA = slot("甲行原文", { updatedAt: 111, why: USER_WHY });
const rowB = slot("乙行原文", { updatedAt: 222, why: "乙的原因保持不变" });
const stampedRow = withAgeGoalSlotEditStamp(rowA, { title: "甲行改短", why: USER_WHY });
check("stamping one row does not rewrite the sibling object", rowB.title === "乙行原文" && rowB.updatedAt === 222 && rowB.why === "乙的原因保持不变");
check("stamped row keeps its own new text", stampedRow.title === "甲行改短" && stampedRow.updatedAt > 111);

const deviceA = {
  "43": [
    slot("甲行新文案", { updatedAt: 500, why: USER_WHY }),
    slot("乙行旧文案", { updatedAt: 100, why: LONGER_WHY })
  ]
};
const deviceB = {
  "43": [
    slot("甲行旧的更长文案" + OLD_TITLE, { updatedAt: 120, why: LONGER_WHY }),
    slot("乙行新短句", { updatedAt: 700, why: USER_WHY })
  ]
};
const concurrent = aliyunGoalsRealMergeAgeGoals(clone(deviceA), clone(deviceB));
check("concurrent edit keeps the newer first row", concurrent["43"][0].title === "甲行新文案" && Number(concurrent["43"][0].updatedAt) === 500);
check("concurrent edit keeps the newer second row", concurrent["43"][1].title === "乙行新短句" && Number(concurrent["43"][1].updatedAt) === 700);
check("concurrent first row does not take the longer why", concurrent["43"][0].why === USER_WHY);
check("concurrent second row keeps its own why", concurrent["43"][1].why === USER_WHY);

const liveAfterRowSave = {
  "43": [
    slot("甲原样", { updatedAt: 200, why: USER_WHY }),
    slot("乙刚保存", { updatedAt: 900, why: "刚写下的短原因" })
  ]
};
const staleSnapshot = {
  "43": [
    slot("甲来自另一台", { updatedAt: 800, why: USER_WHY }),
    slot("乙的旧快照" + LONGER_WHY, { updatedAt: 100, why: LONGER_WHY })
  ]
};
const rebased = aliyunGoalsRealMergeAgeGoals(clone(liveAfterRowSave), clone(staleSnapshot));
check("stale snapshot cannot cover a newer sibling", rebased["43"][1].title === "乙刚保存" && Number(rebased["43"][1].updatedAt) === 900);
check("newer other-device row still wins its own slot", rebased["43"][0].title === "甲来自另一台" && Number(rebased["43"][0].updatedAt) === 800);
check("rebased sibling why stays the newer short one", rebased["43"][1].why === "刚写下的短原因");

console.log(failed ? "FAILED " + failed : "ALL_PASS");
process.exit(failed ? 1 : 0);
