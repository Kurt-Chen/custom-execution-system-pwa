/**
 * 数据持久化与版本冲突回归。
 * 每次改 index.html / sw.js / 同步 / 落盘后必跑。
 *
 * 前置：
 * 1. 本机静态服务指向仓库根目录，默认 http://127.0.0.1:8765
 * 2. 独立 Chrome，远程调试端口默认 9333，使用空白 user-data-dir
 * 3. 禁止连接正式房间。脚本会在打开 index.html 之前关闭阿里云主同步。
 *
 *   node perf/persist-sync-regression.mjs
 *
 * 环境变量：
 *   PERSIST_REGRESS_ORIGIN   默认 http://127.0.0.1:8765
 *   PERSIST_REGRESS_CDP      默认 9333
 */
const ORIGIN = process.env.PERSIST_REGRESS_ORIGIN || "http://127.0.0.1:8765";
const PORT = Number(process.env.PERSIST_REGRESS_CDP || 9333);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getJson(url) {
  const res = await fetch(url);
  return res.json();
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const pending = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) pending.reject(new Error(JSON.stringify(msg.error)));
        else pending.resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error("timeout " + method));
        }
      }, 60000);
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails;
      throw new Error((detail.exception && detail.exception.description) || detail.text || "eval failed");
    }
    return result.result ? result.result.value : undefined;
  }
  close() {
    try {
      this.ws.close();
    } catch (_e) {}
  }
}

const results = [];
function check(name, ok, detail) {
  const row = { name, status: ok ? "passed" : "failed", detail: detail == null ? "" : detail };
  results.push(row);
  if (ok) console.log("PASS", name);
  else console.error("FAIL", name, detail);
}

async function waitForLoaded(cdp, afterReload) {
  for (let i = 0; i < 240; i++) {
    try {
      const ready = await cdp.eval(`(function () {
        if (${afterReload ? "window.__persistRegressNav === \"pending\"" : "false"}) return false;
        if (typeof getAnniversaryTwWeekGoalEntry !== "function") return false;
        if (!window.__bootHealthSnapshot) return false;
        const notes = window.__bootHealthSnapshot().notes || [];
        return notes.some(function (n) { return n && n.msg === "loadState-done"; });
      })()`);
      if (ready) return;
    } catch (_e) {}
    await sleep(250);
  }
  throw new Error("loadState did not finish");
}

async function openIsolated(cdp, query) {
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Page.navigate", { url: ORIGIN + "/manifest.webmanifest" });
  await sleep(500);
  await cdp.eval(`
    localStorage.setItem("todo-app-aliyun-sync-primary-v1", "0");
    localStorage.setItem("todo-app-password-v1", "regress-local-only");
    localStorage.setItem("todo-app-auth-trust-device-v1", "1");
  `);
  await cdp.send("Page.navigate", { url: ORIGIN + "/index.html?" + query });
  await waitForLoaded(cdp);
  const sync = await cdp.eval(`({
    primary: typeof isAliyunSyncPrimaryEnabled === "function" ? isAliyunSyncPrimaryEnabled() : null,
    room: typeof getAliyunSyncRoomIdForDocs === "function" ? getAliyunSyncRoomIdForDocs() : null
  })`);
  if (sync.primary) throw new Error("refusing to test while Aliyun primary sync is on: " + JSON.stringify(sync));
  return sync;
}

async function reloadLoaded(cdp) {
  await cdp.eval(`window.__persistRegressNav = "pending"`);
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitForLoaded(cdp, true);
}

async function main() {
  let pages = null;
  for (let i = 0; i < 40; i++) {
    try {
      pages = await getJson("http://127.0.0.1:" + PORT + "/json/list");
      if (pages && pages.length) break;
    } catch (_e) {}
    await sleep(250);
  }
  const page = (pages || []).find((p) => p.type === "page") || (pages || [])[0];
  if (!page) throw new Error("Chrome CDP page not found on port " + PORT);
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.connect();

  const sync = await openIsolated(cdp, "persist-regress=1");
  check("sync-off-before-boot", sync.primary === false, sync);

  const unit = await cdp.eval(`(function () {
    const out = {};
    localStorage.setItem("todo-app-state-blob-rev-v1", JSON.stringify({ rev: 3, at: Date.now(), store: "idb", bytes: 10 }));
    out.pickIdb = pickNewerPersistedStateBlob("short-new", "much-longer-old-cache-text");
    localStorage.setItem("todo-app-state-blob-rev-v1", JSON.stringify({ rev: 4, at: Date.now(), store: "ls", bytes: 99 }));
    out.pickLs = pickNewerPersistedStateBlob("idb", "ls");
    localStorage.removeItem("todo-app-state-blob-rev-v1");
    out.pickDefault = pickNewerPersistedStateBlob("idb-bytes", "longer-ls-bytes-should-not-win");

    const merged = mergeAnniversaryWeekGoalEntryForSync(
      { goals: ["新目标"], criteria: ["新标准A", "新标准B"], updatedAt: 200, goalsUpdatedAt: 200, criteriaUpdatedAt: 100 },
      { goals: ["旧目标"], criteria: [], updatedAt: 300, goalsUpdatedAt: 100, criteriaUpdatedAt: 300 },
      true, "tw023", "1"
    );
    out.goalKept = merged && merged.goals && merged.goals[0];
    out.criteriaCleared = merged && Array.isArray(merged.criteria) ? merged.criteria.length : -1;

    const split = mergeAnniversaryWeekGoalEntryForSync(
      { goals: ["本机新目标"], criteria: ["本机标准"], updatedAt: 50, goalsUpdatedAt: 400, criteriaUpdatedAt: 50 },
      { goals: ["远端旧目标"], criteria: ["远端新标准"], updatedAt: 80, goalsUpdatedAt: 80, criteriaUpdatedAt: 500 },
      true, "tw023", "1"
    );
    out.splitGoal = split.goals[0];
    out.splitCriteria = split.criteria[0];

    const stale = mergeAnniversaryWeekGoalEntryForSync(
      { goals: ["已保存目标"], criteria: ["已保存标准"], updatedAt: 900, goalsUpdatedAt: 900, criteriaUpdatedAt: 900 },
      { goals: ["旧目标"], criteria: ["旧标准"], updatedAt: 100, goalsUpdatedAt: 100, criteriaUpdatedAt: 100 },
      true, "tw023", "1"
    );
    out.staleGoal = stale.goals[0];
    out.staleCriteria = stale.criteria[0];

    const tw = mergeTwOneTask(
      { id: "t1", text: "远端旧正文", done: true, updatedAt: 500, textUpdatedAt: 100, doneUpdatedAt: 500, subs: [] },
      { id: "t1", text: "本机新正文", done: false, updatedAt: 400, textUpdatedAt: 400, doneUpdatedAt: 200, subs: [] },
      true,
      { moduleKey: "tw023" }
    );
    out.twText = tw.text;
    out.twDone = tw.done;

    const sub = mergeTwSubsForSync(
      [{ id: "s1", text: "远端旧子任务", done: true, updatedAt: 500, textUpdatedAt: 100, doneUpdatedAt: 500 }],
      [{ id: "s1", text: "本机新子任务", done: false, updatedAt: 400, textUpdatedAt: 400, doneUpdatedAt: 200 }],
      true,
      { moduleKey: "tw020", taskId: "t1" }
    )[0];
    out.subText = sub.text;
    out.subDone = sub.done;

    const wp = mergeWeeklyPlanOneTaskForSync(
      { id: "w1", text: "本机新标题", lane: "life", mainDone: false, microTasks: [], updatedAt: 400, textUpdatedAt: 400, statusAt: 100 },
      { id: "w1", text: "远端旧标题", lane: "life", mainDone: true, microTasks: [], updatedAt: 500, textUpdatedAt: 100, statusAt: 500 },
      true
    );
    out.wpText = wp.text;
    out.wpDone = wp.mainDone;

    const micro = mergeWeeklyPlanMicroDoneForSync(
      { id: "m1", text: "本机新步骤", done: false, updatedAt: 400, statusAt: 100 },
      { id: "m1", text: "远端旧步骤", done: true, updatedAt: 100, statusAt: 500 },
      true,
      "w1"
    );
    out.microText = micro.text;
    out.microDone = micro.done;

    out.shell = mergeAnniversaryShellField(
      { futureStory: "短的新故事", futureStoryUpdatedAt: 20 },
      { futureStory: "更长的旧故事正文不应该赢", futureStoryUpdatedAt: 10 },
      "futureStory",
      true
    ).value;
    out.vision = mergeAnniversaryShellField(
      { longTermVision: "新愿景", longTermVisionUpdatedAt: 30 },
      { longTermVision: "旧愿景更长也不该覆盖", longTermVisionUpdatedAt: 10 },
      "longTermVision",
      true
    ).value;
    return out;
  })()`);

  check("blob-pick-idb-beats-longer-ls", unit.pickIdb === "idb", unit.pickIdb);
  check("blob-pick-ls-when-sidecar-ls", unit.pickLs === "ls", unit.pickLs);
  check("blob-pick-no-sidecar-keeps-idb", unit.pickDefault === "idb", unit.pickDefault);
  check("week-goal-newer-goal-survives-newer-criteria-clock", unit.goalKept === "新目标", unit.goalKept);
  check("week-goal-newer-empty-criteria-wins", unit.criteriaCleared === 0, unit.criteriaCleared);
  check("week-goal-fields-merge-independently", unit.splitGoal === "本机新目标" && unit.splitCriteria === "远端新标准", unit);
  check("stale-week-goal-cannot-overwrite-newer-save", unit.staleGoal === "已保存目标" && unit.staleCriteria === "已保存标准", unit);
  check("tw-task-text-independent-of-later-done", unit.twText === "本机新正文" && unit.twDone === true, unit);
  check("tw-sub-text-independent-of-later-done", unit.subText === "本机新子任务" && unit.subDone === true, unit);
  check("weekly-plan-text-independent-of-later-done", unit.wpText === "本机新标题" && unit.wpDone === true, unit);
  check("weekly-plan-micro-text-independent-of-later-done", unit.microText === "本机新步骤" && unit.microDone === true, unit);
  check("shell-newer-shorter-story-wins", unit.shell === "短的新故事", unit.shell);
  check("shell-newer-vision-wins", unit.vision === "新愿景", unit.vision);

  const seeded = await cdp.eval(`(async function () {
    if (typeof ensureAnniversaryTw023Cycle === "function") ensureAnniversaryTw023Cycle();
    persistAnniversaryTw023EngineWeekField(1, "goal", "隔离验收目标甲");
    persistAnniversaryTw023EngineWeekField(1, "criteria", ["隔离标准一", "隔离标准二"]);
    persistAnniversaryTw023EngineWeekField(2, "goal", "第二周目标");
    persistAnniversaryTw023EngineWeekField(2, "criteria", ["第二周标准"]);

    const twKey = "tw020";
    normalizeAnniversaryTw020State();
    if (!Array.isArray(state.anniversaryTw020.weeks["1"])) state.anniversaryTw020.weeks["1"] = [];
    const taskId = "regress-tw-task";
    state.anniversaryTw020.weeks["1"] = state.anniversaryTw020.weeks["1"].filter(function (t) { return t && t.id !== taskId; });
    state.anniversaryTw020.weeks["1"].push({
      id: taskId,
      text: "周年任务原文",
      done: false,
      textUpdatedAt: Date.now(),
      doneUpdatedAt: Date.now(),
      updatedAt: Date.now(),
      subs: [{ id: "regress-tw-sub", text: "子任务原文", done: false, textUpdatedAt: Date.now(), doneUpdatedAt: Date.now(), updatedAt: Date.now() }]
    });
    saveStateAfterAnniversaryWeekChange(twKey, 1);

    if (!state.weeklyPlan || typeof state.weeklyPlan !== "object") state.weeklyPlan = {};
    const weekKey = typeof getWeeklyPlanViewSprintStartKey === "function" ? getWeeklyPlanViewSprintStartKey() : Object.keys(state.weeklyPlan)[0];
    if (!weekKey) throw new Error("no weekly plan key");
    const tasks = Array.isArray(state.weeklyPlan[weekKey]) ? state.weeklyPlan[weekKey].slice() : [];
    const filtered = tasks.filter(function (t) { return t && t.id !== "regress-wp-task"; });
    filtered.push({
      id: "regress-wp-task",
      text: "周计划原文",
      lane: "life",
      mainDone: false,
      textUpdatedAt: Date.now(),
      updatedAt: Date.now(),
      microTasks: [{ id: "regress-wp-micro", text: "步骤原文", done: false, updatedAt: Date.now() }]
    });
    state.weeklyPlan[weekKey] = filtered;
    saveState({ lists: ["weeklyPlan"] });
    await flushStatePersistQueue();
    const task = (state.anniversaryTw020.weeks["1"] || []).find(function (t) { return t && t.id === "regress-tw-task"; });
    const wp = (state.weeklyPlan[weekKey] || []).find(function (t) { return t && t.id === "regress-wp-task"; });
    return {
      weekKey: weekKey,
      w1: getAnniversaryTwWeekGoalEntry("tw023", 1),
      w2: getAnniversaryTwWeekGoalEntry("tw023", 2),
      taskOk: Boolean(task && task.text === "周年任务原文" && task.subs && task.subs[0] && task.subs[0].text === "子任务原文"),
      wpOk: Boolean(wp && wp.text === "周计划原文" && wp.microTasks && wp.microTasks[0] && wp.microTasks[0].text === "步骤原文")
    };
  })()`);
  check(
    "save-week-goal-and-criteria",
    seeded.w1.goals[0] === "隔离验收目标甲" && seeded.w1.criteria.join("|") === "隔离标准一|隔离标准二",
    seeded.w1
  );
  check("save-other-week-independently", seeded.w2.goals[0] === "第二周目标" && seeded.w2.criteria[0] === "第二周标准", seeded.w2);
  check("save-anniversary-task-and-weekly-plan-task", seeded.taskOk && seeded.wpOk, seeded);

  await reloadLoaded(cdp);
  const afterReload = await cdp.eval(`(function () {
    const tasks = (state.anniversaryTw020.weeks["1"] || []).find(function (t) { return t && t.id === "regress-tw-task"; });
    const weekKey = ${JSON.stringify(seeded.weekKey)};
    const wp = (state.weeklyPlan[weekKey] || []).find(function (t) { return t && t.id === "regress-wp-task"; });
    return {
      w1: getAnniversaryTwWeekGoalEntry("tw023", 1),
      w2: getAnniversaryTwWeekGoalEntry("tw023", 2),
      task: tasks || null,
      wp: wp || null,
      primary: isAliyunSyncPrimaryEnabled()
    };
  })()`);
  check(
    "refresh-keeps-week-goals-and-criteria",
    afterReload.w1.goals[0] === "隔离验收目标甲" &&
      afterReload.w1.criteria.join("|") === "隔离标准一|隔离标准二" &&
      afterReload.w2.goals[0] === "第二周目标",
    afterReload
  );
  check(
    "refresh-keeps-anniversary-task-and-subtask",
    afterReload.task &&
      afterReload.task.text === "周年任务原文" &&
      afterReload.task.subs &&
      afterReload.task.subs[0] &&
      afterReload.task.subs[0].text === "子任务原文",
    afterReload.task
  );
  check(
    "refresh-keeps-weekly-plan-task-and-step",
    afterReload.wp &&
      afterReload.wp.text === "周计划原文" &&
      afterReload.wp.microTasks &&
      afterReload.wp.microTasks[0] &&
      afterReload.wp.microTasks[0].text === "步骤原文",
    afterReload.wp
  );
  check("refresh-sync-still-off", afterReload.primary === false, afterReload.primary);

  /* 启动空壳曾在 IndexedDB 就绪前写回 localStorage，再被修订号当成新副本。连刷多次才能抓住这个竞态。 */
  for (let i = 1; i <= 5; i++) {
    await reloadLoaded(cdp);
    const again = await cdp.eval(`(async function () {
      const task = (state.anniversaryTw020.weeks["1"] || []).find(function (t) { return t && t.id === "regress-tw-task"; });
      const weekKey = ${JSON.stringify(seeded.weekKey)};
      const wp = (state.weeklyPlan[weekKey] || []).find(function (t) { return t && t.id === "regress-wp-task"; });
      const raw = await idbGetJson("todo-app-data-v1");
      return {
        taskText: task && task.text,
        subText: task && task.subs && task.subs[0] && task.subs[0].text,
        wpText: wp && wp.text,
        idbHasTask: Boolean(raw && raw.indexOf("regress-tw-task") >= 0 && raw.indexOf("regress-wp-task") >= 0),
        goal: getAnniversaryTwWeekGoalEntry("tw023", 1).goals[0]
      };
    })()`);
    check(
      "repeated-refresh-" + i + "-keeps-saved-tasks-and-goal",
      again.taskText === "周年任务原文" &&
        again.subText === "子任务原文" &&
        again.wpText === "周计划原文" &&
        again.idbHasTask &&
        again.goal === "隔离验收目标甲",
      again
    );
  }

  const edited = await cdp.eval(`(async function () {
    persistAnniversaryTw023EngineWeekField(1, "goal", "隔离验收目标乙");
    await flushStatePersistQueue();
    const afterGoal = getAnniversaryTwWeekGoalEntry("tw023", 1);
    persistAnniversaryTw023EngineWeekField(1, "criteria", ["隔离标准一", "隔离标准二改", "隔离标准三"]);
    await flushStatePersistQueue();
    const afterCriteria = getAnniversaryTwWeekGoalEntry("tw023", 1);

    const task = (state.anniversaryTw020.weeks["1"] || []).find(function (t) { return t && t.id === "regress-tw-task"; });
    task.text = "周年任务已改";
    stampAnniversaryTwTextRevision(task);
    task.subs[0].done = true;
    stampAnniversaryTwDoneRevision(task.subs[0]);
    saveStateAfterAnniversaryWeekChange("tw020", 1);

    const weekKey = ${JSON.stringify(seeded.weekKey)};
    const wp = (state.weeklyPlan[weekKey] || []).find(function (t) { return t && t.id === "regress-wp-task"; });
    wp.text = "周计划已改";
    touchWeeklyPlanTaskTextRevision(wp);
    wp.mainDone = true;
    stampWeeklyPlanMainDone(wp, true);
    wp.microTasks[0].done = true;
    stampWeeklyPlanMicroDone(wp.microTasks[0], true);
    saveState({ lists: ["weeklyPlan"] });
    await flushStatePersistQueue();
    return { afterGoal: afterGoal, afterCriteria: afterCriteria };
  })()`);
  check(
    "goal-edit-does-not-roll-criteria",
    edited.afterGoal.goals[0] === "隔离验收目标乙" && edited.afterGoal.criteria.join("|") === "隔离标准一|隔离标准二",
    edited.afterGoal
  );
  check(
    "criteria-edit-does-not-roll-goal",
    edited.afterCriteria.goals[0] === "隔离验收目标乙" &&
      edited.afterCriteria.criteria.join("|") === "隔离标准一|隔离标准二改|隔离标准三",
    edited.afterCriteria
  );

  await reloadLoaded(cdp);
  const afterEditReload = await cdp.eval(`(function () {
    const task = (state.anniversaryTw020.weeks["1"] || []).find(function (t) { return t && t.id === "regress-tw-task"; });
    const weekKey = ${JSON.stringify(seeded.weekKey)};
    const wp = (state.weeklyPlan[weekKey] || []).find(function (t) { return t && t.id === "regress-wp-task"; });
    return { w1: getAnniversaryTwWeekGoalEntry("tw023", 1), task: task, wp: wp };
  })()`);
  check(
    "refresh-keeps-edited-goal-and-criteria",
    afterEditReload.w1.goals[0] === "隔离验收目标乙" &&
      afterEditReload.w1.criteria.join("|") === "隔离标准一|隔离标准二改|隔离标准三",
    afterEditReload.w1
  );
  check(
    "refresh-keeps-edited-text-and-done",
    afterEditReload.task &&
      afterEditReload.task.text === "周年任务已改" &&
      afterEditReload.task.subs[0].done === true &&
      afterEditReload.wp &&
      afterEditReload.wp.text === "周计划已改" &&
      afterEditReload.wp.mainDone === true &&
      afterEditReload.wp.microTasks[0].done === true,
    afterEditReload
  );

  const deleted = await cdp.eval(`(async function () {
    persistAnniversaryTw023EngineWeekField(1, "criteria", ["只留一条"]);
    state.anniversaryTw020.weeks["1"] = (state.anniversaryTw020.weeks["1"] || []).filter(function (t) {
      return t && t.id !== "regress-tw-task";
    });
    saveStateAfterAnniversaryWeekChange("tw020", 1);
    const weekKey = ${JSON.stringify(seeded.weekKey)};
    state.weeklyPlan[weekKey] = (state.weeklyPlan[weekKey] || []).filter(function (t) {
      return t && t.id !== "regress-wp-task";
    });
    saveState({ lists: ["weeklyPlan"] });
    await flushStatePersistQueue();
    return true;
  })()`);
  check("delete-issued", deleted === true, deleted);
  await reloadLoaded(cdp);
  const afterDelete = await cdp.eval(`(function () {
    const task = (state.anniversaryTw020.weeks["1"] || []).find(function (t) { return t && t.id === "regress-tw-task"; });
    const weekKey = ${JSON.stringify(seeded.weekKey)};
    const wp = (state.weeklyPlan[weekKey] || []).find(function (t) { return t && t.id === "regress-wp-task"; });
    return { w1: getAnniversaryTwWeekGoalEntry("tw023", 1), task: task || null, wp: wp || null };
  })()`);
  check(
    "refresh-keeps-criteria-delete-and-goal",
    afterDelete.w1.criteria.join("|") === "只留一条" && afterDelete.w1.goals[0] === "隔离验收目标乙",
    afterDelete.w1
  );
  check("refresh-keeps-task-delete", !afterDelete.task && !afterDelete.wp, afterDelete);

  const journalGuard = await cdp.eval(`(function () {
    const stale = JSON.parse(JSON.stringify(state.anniversaryTw023.weekGoals || {}));
    stale["1"] = { goals: ["日志旧目标"], criteria: ["日志旧标准"], updatedAt: 1, goalsUpdatedAt: 1, criteriaUpdatedAt: 1 };
    localStorage.setItem("todo-app-anniv-weekgoals-journal-v1", JSON.stringify({ at: 1, modules: { anniversaryTw023: stale } }));
    reconcileAnniversaryWeekGoalsJournal();
    return getAnniversaryTwWeekGoalEntry("tw023", 1);
  })()`);
  check(
    "stale-journal-cannot-overwrite-saved-week",
    journalGuard.goals[0] === "隔离验收目标乙" && journalGuard.criteria[0] === "只留一条",
    journalGuard
  );

  const fail = await cdp.eval(`(async function () {
    const alerts = [];
    const orig = window.alert;
    window.alert = function (msg) { alerts.push(String(msg || "")); };
    if (typeof syncAnniversaryTw023ActionEngineView === "function") syncAnniversaryTw023ActionEngineView({ keepFocus: true });
    window.__weekGoalsPersistFailOnce = true;
    const engine = document.querySelector('#anniversaryModule [data-tw-module-key="tw023"] .tw023-action-engine[data-engine-ver="9"]');
    if (!engine) {
      window.alert = orig;
      return { missingEngine: true };
    }
    if (typeof beginAnniversaryTw023EngineFieldEdit === "function") beginAnniversaryTw023EngineFieldEdit("criteria");
    const area = engine.querySelector(".tw023-engine-criteria-editor textarea");
    if (area) area.value = "失败后仍应保留的草稿";
    saveAnniversaryTw023EngineFieldEdit("criteria");
    await new Promise(function (r) { setTimeout(r, 80); });
    const still = engine.querySelector(".tw023-engine-criteria-editor textarea");
    const stored = getAnniversaryTwWeekGoalEntry("tw023", 1);
    window.alert = orig;
    return { alerts: alerts, draft: still ? still.value : "", stored: stored.criteria[0], editing: Boolean(still) };
  })()`);
  check(
    "save-failure-keeps-draft-and-previous-save",
    fail.draft === "失败后仍应保留的草稿" &&
      fail.stored === "只留一条" &&
      Array.isArray(fail.alerts) &&
      fail.alerts.some(function (a) { return a.indexOf("保存失败") >= 0; }),
    fail
  );

  const okSave = await cdp.eval(`(async function () {
    const engine = document.querySelector('#anniversaryModule [data-tw-module-key="tw023"] .tw023-action-engine[data-engine-ver="9"]');
    const area = engine && engine.querySelector(".tw023-engine-criteria-editor textarea");
    if (area) area.value = "成功保存后的标准";
    saveAnniversaryTw023EngineFieldEdit("criteria");
    await flushStatePersistQueue();
    await new Promise(function (r) { setTimeout(r, 900); });
    const stored = getAnniversaryTwWeekGoalEntry("tw023", 1);
    return { stored: stored.criteria[0], goal: stored.goals[0] };
  })()`);
  check(
    "save-success-only-after-durable-write",
    okSave.stored === "成功保存后的标准" && okSave.goal === "隔离验收目标乙",
    okSave
  );

  const concurrent = await cdp.eval(`(async function () {
    persistAnniversaryTw023EngineWeekField(1, "criteria", ["并发先写"]);
    persistAnniversaryTw023EngineWeekField(1, "goal", "并发目标");
    persistAnniversaryTw023EngineWeekField(1, "criteria", ["并发后写"]);
    await flushStatePersistQueue();
    return getAnniversaryTwWeekGoalEntry("tw023", 1);
  })()`);
  check(
    "concurrent-field-saves-keep-both-latest-fields",
    concurrent.goals[0] === "并发目标" && concurrent.criteria.join("|") === "并发后写",
    concurrent
  );

  await cdp.eval(`window.__persistRegressNav = "pending"`);
  await cdp.send("Page.navigate", { url: ORIGIN + "/manifest.webmanifest" });
  await sleep(400);
  await cdp.send("Page.navigate", { url: ORIGIN + "/index.html?persist-regress=reopen" });
  await waitForLoaded(cdp, true);
  const reopen = await cdp.eval(`({
    week: getAnniversaryTwWeekGoalEntry("tw023", 1),
    primary: isAliyunSyncPrimaryEnabled()
  })`);
  check(
    "close-and-reopen-keeps-latest-save",
    reopen.week.goals[0] === "并发目标" && reopen.week.criteria[0] === "并发后写" && reopen.primary === false,
    reopen
  );

  for (const vp of [
    { name: "desktop", width: 1280, height: 900, mobile: false },
    { name: "tablet", width: 820, height: 1100, mobile: false },
    { name: "phone", width: 390, height: 844, mobile: true }
  ]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: 1,
      mobile: vp.mobile
    });
    const ui = await cdp.eval(`(function () {
      if (typeof syncAnniversaryTw023ActionEngineView === "function") syncAnniversaryTw023ActionEngineView({ keepFocus: true });
      const entry = getAnniversaryTwWeekGoalEntry("tw023", 1);
      return { goal: entry.goals[0], criteria: entry.criteria[0] };
    })()`);
    check("viewport-" + vp.name + "-reads-latest-saved-week", ui.goal === "并发目标" && ui.criteria === "并发后写", ui);
  }

  const failed = results.filter((r) => r.status === "failed");
  const report = {
    passed: results.length - failed.length,
    failed: failed.length,
    unverified: [
      "真实双设备阿里云同步：本次隔离测试关闭了主同步，未连接正式房间",
      "真机手机/平板：本次只用视口模拟",
      "浏览器进程被强制杀死且 localStorage 配额不足：未验证"
    ],
    results
  };
  console.log(JSON.stringify(report, null, 2));
  cdp.close();
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
