/**
 * Forge 出箱隔离回归。只打 127.0.0.1，fetch 模拟回写 meta 版本。
 * 没跑完的断言不会被记成通过：任一失败直接 exit 1。
 */
import assert from "assert";
import http from "http";
import { chromium } from "playwright";
import { installDefaultDenyWall, summarizeWall } from "./network-wall.mjs";

const root = new URL("../../", import.meta.url);
const port = 8773;
const server = http.createServer((req, res) => {
  const path = decodeURIComponent((req.url || "/").split("?")[0]);
  const file = path === "/" ? "/index.html" : path;
  const target = new URL("." + file, root);
  if (!target.pathname.endsWith("index.html") && !target.pathname.endsWith("sw.js")) {
    res.writeHead(404);
    res.end();
    return;
  }
  import("fs").then((fs) => {
    fs.readFile(target, (err, buf) => {
      if (err) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buf);
    });
  });
});

await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));

const browser = await chromium.launch({
  headless: true,
  args: ["--disable-dev-shm-usage", "--no-sandbox"]
});

function installFetchMock() {
  const store = {
    docs: {},
    failPosts: 0,
    loseResponses: 0,
    metaWrites: 0,
    forgePosts: 0,
    metaRunaway: false,
    beforeForgePost: null
  };
  window.__isoForge = store;
  const origFetch = window.fetch.bind(window);
  window.fetch = async function (input, opts) {
    const u = typeof input === "string" ? input : (input && input.url) || "";
    if (u.indexOf("127.0.0.1") >= 0 || u.indexOf("localhost") >= 0 || u.indexOf(location.host) >= 0) {
      return origFetch(input, opts);
    }
    if (u.indexOf("/smoke") < 0) {
      return new Response(JSON.stringify({ error: "blocked" }), {
        status: 403,
        headers: { "Content-Type": "application/json" }
      });
    }
    const method = String((opts && opts.method) || "GET").toUpperCase();
    let body = null;
    try {
      body = opts && opts.body ? JSON.parse(opts.body) : null;
    } catch (_e) {
      body = null;
    }
    let id = "";
    if (body && body.id) id = String(body.id);
    else {
      const idx = u.indexOf("/smoke/");
      if (idx >= 0) id = decodeURIComponent(u.slice(idx + 7).split("?")[0]);
    }
    const isMeta = id.indexOf("aliyun-meta-v1-domains-") === 0;
    const json = function (status, obj) {
      return new Response(JSON.stringify(obj), {
        status: status,
        headers: { "Content-Type": "application/json" }
      });
    };
    if (method === "GET") {
      if (!store.docs[id]) return json(404, { error: "not_found" });
      let payload = store.docs[id];
      if (store.metaRunaway && isMeta && payload && payload.versions) {
        payload = JSON.parse(JSON.stringify(payload));
        Object.keys(payload.versions).forEach(function (k) {
          payload.versions[k] = 1000000;
        });
      }
      return json(200, { data: { attrs: { payload: payload } } });
    }
    if (method === "POST") {
      if (isMeta) {
        store.docs[id] = body && body.payload ? body.payload : body;
        store.metaWrites += 1;
        if (store.metaWrites > 60) store.metaRunaway = true;
        return json(200, { ok: true });
      }
      if (typeof store.beforeForgePost === "function") {
        try {
          store.beforeForgePost(body);
        } catch (_hook) {}
      }
      store.forgePosts += 1;
      if (store.failPosts > 0) {
        store.failPosts -= 1;
        return json(599, { error: "timeout" });
      }
      if (body && body.payload) store.docs[id] = body.payload;
      if (store.loseResponses > 0) {
        store.loseResponses -= 1;
        return json(599, { error: "lost-response" });
      }
      return json(200, { ok: true });
    }
    return json(400, { error: "bad-method" });
  };
}

async function openIsolatedPage(context) {
  await context.addInitScript(() => {
    localStorage.setItem("todo-app-aliyun-sync-primary-v1", "0");
    window.__ALIYUN_FORGE_REAL_SYNC_ENABLED = true;
    window.__PERF_CI_ISOLATED = false;
  });
  await context.addInitScript(installFetchMock);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(String(err && err.message ? err.message : err)));
  await page.goto("http://127.0.0.1:" + port + "/index.html", {
    waitUntil: "domcontentloaded",
    timeout: 120000
  });
  await page.waitForFunction(
    () =>
      typeof notifyAliyunForgeRealUpsert === "function" &&
      typeof forgeOutboxRemember === "function" &&
      typeof state !== "undefined" &&
      state &&
      window.__isoForge,
    null,
    { timeout: 120000 }
  );
  return { page: page, errors: errors };
}

const walls = [];
const context = await browser.newContext();
walls.push(await installDefaultDenyWall(context));
const opened = await openIsolatedPage(context);
const page = opened.page;
const errors = opened.errors;

await page.evaluate(() => {
  const store = window.__isoForge;
  aliyunExpFetchJson = async function (method, url, body) {
    const m = String(method || "GET").toUpperCase();
    const u = String(url || "");
    let id = "";
    if (body && body.id) id = String(body.id);
    else {
      const idx = u.indexOf("/smoke/");
      if (idx >= 0) id = decodeURIComponent(u.slice(idx + 7).split("?")[0]);
    }
    const isMeta = id.indexOf("aliyun-meta-v1-domains-") === 0;
    const pack = function (status, data) {
      return { ok: status >= 200 && status < 300, status: status, data: data, bytes: 0, elapsedMs: 0 };
    };
    if (m === "GET") {
      if (!store.docs[id]) return pack(404, { error: "not_found" });
      let payload = store.docs[id];
      if (store.metaRunaway && isMeta && payload && payload.versions) {
        payload = JSON.parse(JSON.stringify(payload));
        Object.keys(payload.versions).forEach(function (k) {
          payload.versions[k] = 1000000;
        });
      }
      return pack(200, { data: { attrs: { payload: payload } } });
    }
    if (m === "POST") {
      if (isMeta) {
        store.docs[id] = body && body.payload ? body.payload : body;
        store.metaWrites += 1;
        if (store.metaWrites > 60) store.metaRunaway = true;
        return pack(200, { ok: true });
      }
      if (typeof store.beforeForgePost === "function") {
        try {
          store.beforeForgePost(body);
        } catch (_hook) {}
      }
      store.forgePosts += 1;
      if (store.failPosts > 0) {
        store.failPosts -= 1;
        return pack(599, { error: "timeout" });
      }
      if (body && body.payload) store.docs[id] = body.payload;
      if (store.loseResponses > 0) {
        store.loseResponses -= 1;
        return pack(599, { error: "lost-response" });
      }
      return pack(200, { ok: true });
    }
    return pack(400, { error: "bad-method" });
  };
  if (aliyunForgeRealFlushTimer) {
    clearTimeout(aliyunForgeRealFlushTimer);
    aliyunForgeRealFlushTimer = null;
  }
  aliyunForgeRealFlushing = false;
});

const result = await page.evaluate(async () => {
  const cases = {};
  const docId = aliyunForgeRealDocId();
  const stopTimer = function () {
    if (aliyunForgeRealFlushTimer) {
      clearTimeout(aliyunForgeRealFlushTimer);
      aliyunForgeRealFlushTimer = null;
    }
  };
  const resetCloud = function () {
    window.__isoForge.docs = {};
    window.__isoForge.failPosts = 0;
    window.__isoForge.loseResponses = 0;
    window.__isoForge.beforeForgePost = null;
    window.__isoForge.metaRunaway = false;
  };
  const forgeEnv = function () {
    return window.__isoForge.docs[docId] || null;
  };
  const outboxOf = function (id) {
    const list = forgeOutboxRead();
    for (let i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  };
  const item = function (id, dateKey, ts, amount, text) {
    return {
      id: id,
      text: text || "【Forge·Body】慢速凯格尔 · " + amount,
      createdAt: ts,
      completedAt: ts,
      updatedAt: ts,
      forgeBodyMeta: { dateKey: dateKey, amount: String(amount), rowKey: "慢速凯格尔" }
    };
  };
  stopTimer();
  forgeOutboxLocalReady = true;
  forgeOutboxWrite([]);
  localStorage.removeItem("todo-app-forge-outbox-legacy-20261212-v1");
  aliyunForgeRealQueue = [];
  resetCloud();

  const now = Date.now();
  const today = formatDateInputValue(new Date());
  const kegel = item("probe-slow-kegel", today, now - 1000, "10");
  const oldItem = item("probe-old-kegel", "2026-12-11", now - 36 * 3600000, "10");
  const ancient = item("probe-ancient", "2026-10-02", now - 70 * 86400000, "4");
  state.done = [kegel, oldItem, ancient];
  if (!state.forge || typeof state.forge !== "object") state.forge = {};

  aliyunForgeRealSuppressPush = true;
  notifyAliyunForgeRealUpsert("checkin-body", kegel);
  cases.mergeWindowQueued = aliyunForgeRealQueue.length === 1;
  cases.mergeWindowOutbox = !!(outboxOf("probe-slow-kegel") && outboxOf("probe-slow-kegel").explicit);
  await flushAliyunForgeRealQueue();
  cases.mergeWindowKept =
    aliyunForgeRealQueue.filter(function (q) {
      return q && q.mutation && q.mutation.id === "probe-slow-kegel";
    }).length === 1;
  aliyunForgeRealSuppressPush = false;
  stopTimer();

  const metaBefore = window.__isoForge.metaWrites;
  aliyunForgeRealQueue = [
    {
      reason: "settings",
      mutation: {
        op: "settings",
        id: "__forgeSettings__",
        settings: { updatedAt: now, kbWeightKg: { probe: 16 } }
      },
      queuedAt: now
    }
  ];
  await flushAliyunForgeRealQueue();
  stopTimer();
  const posted = forgeEnv();
  cases.absorbedToday = !!(posted && posted.items && posted.items["probe-slow-kegel"]);
  cases.postedText =
    !!(posted &&
    posted.items &&
    posted.items["probe-slow-kegel"] &&
    posted.items["probe-slow-kegel"].text === "【Forge·Body】慢速凯格尔 · 10");
  cases.notFullHistory = !(posted && posted.items && posted.items["probe-ancient"]);
  cases.yesterdayNotWithoutOutbox = !(posted && posted.items && posted.items["probe-old-kegel"]);
  cases.metaDeltaBounded = window.__isoForge.metaWrites - metaBefore <= 4;
  cases.metaEchoed = !!(
    window.__isoForge.docs &&
    Object.keys(window.__isoForge.docs).some(function (k) {
      return k.indexOf("aliyun-meta-v1-domains-") === 0 && window.__isoForge.docs[k].versions;
    })
  );
  cases.ackedAfterSuccess = !outboxOf("probe-slow-kegel");

  resetCloud();
  forgeOutboxRemember({
    id: "probe-slow-kegel",
    op: "upsert",
    versionTs: kegel.updatedAt,
    reason: "checkin-body",
    explicit: true
  });
  window.__isoForge.docs[docId] = {
    kind: "forge-real-v1",
    items: {},
    tombstones: {
      "probe-slow-kegel": {
        id: "probe-slow-kegel",
        deleted: true,
        deletedAt: kegel.updatedAt + 30000,
        updatedAt: kegel.updatedAt + 30000
      }
    },
    settings: null
  };
  aliyunForgeRealQueue = [];
  await flushAliyunForgeRealQueue();
  stopTimer();
  const tombEnv = forgeEnv();
  cases.skewDoesNotResurrect = !(tombEnv && tombEnv.items && tombEnv.items["probe-slow-kegel"]);
  cases.tombKept = !!(tombEnv && tombEnv.tombstones && tombEnv.tombstones["probe-slow-kegel"]);

  const auto = item("probe-auto-tomb", "2026-12-12", now - 5000, "10");
  auto.updatedAt = now - 5000;
  state.done = [auto, kegel];
  forgeOutboxWrite([
    {
      id: "probe-auto-tomb",
      op: "upsert",
      versionTs: auto.updatedAt,
      enqueuedAt: now,
      reason: "legacy-20261212",
      explicit: false
    }
  ]);
  window.__isoForge.docs[docId] = {
    kind: "forge-real-v1",
    items: {},
    tombstones: {
      "probe-auto-tomb": {
        id: "probe-auto-tomb",
        deleted: true,
        deletedAt: auto.updatedAt - 600000,
        updatedAt: auto.updatedAt - 600000
      }
    },
    settings: null
  };
  aliyunForgeRealQueue = [];
  await flushAliyunForgeRealQueue();
  stopTimer();
  const autoEnv = forgeEnv();
  cases.autoSkipsOlderTomb = !(autoEnv && autoEnv.items && autoEnv.items["probe-auto-tomb"]);
  cases.autoKeepsTomb = !!(autoEnv && autoEnv.tombstones && autoEnv.tombstones["probe-auto-tomb"]);

  const restored = item("probe-explicit-restore", "2026-12-12", now, "10");
  restored.updatedAt = now + 180000;
  state.done = [restored];
  forgeOutboxWrite([
    {
      id: restored.id,
      op: "upsert",
      versionTs: restored.updatedAt,
      enqueuedAt: now,
      reason: "checkin-body",
      explicit: true
    }
  ]);
  window.__isoForge.docs[docId] = {
    kind: "forge-real-v1",
    items: {},
    tombstones: {
      "probe-explicit-restore": {
        id: "probe-explicit-restore",
        deleted: true,
        deletedAt: now,
        updatedAt: now
      }
    },
    settings: null
  };
  aliyunForgeRealQueue = [];
  await flushAliyunForgeRealQueue();
  stopTimer();
  const restoreEnv = forgeEnv();
  cases.explicitRestoreBeyondSkew = !!(
    restoreEnv &&
    restoreEnv.items &&
    restoreEnv.items["probe-explicit-restore"] &&
    !(restoreEnv.tombstones && restoreEnv.tombstones["probe-explicit-restore"])
  );

  const retryItem = item("probe-retry", "2026-12-11", now - 86400000, "10");
  state.done = [retryItem, ancient];
  forgeOutboxWrite([]);
  resetCloud();
  forgeOutboxRemember({
    id: retryItem.id,
    op: "upsert",
    versionTs: retryItem.updatedAt,
    reason: "checkin-body",
    explicit: true
  });
  window.__isoForge.failPosts = 1;
  aliyunForgeRealQueue = [];
  await flushAliyunForgeRealQueue();
  stopTimer();
  cases.timeoutKeepsOutbox = !!outboxOf(retryItem.id);
  cases.timeoutDoesNotStore = !(forgeEnv() && forgeEnv().items && forgeEnv().items[retryItem.id]);
  await flushAliyunForgeRealQueue();
  stopTimer();
  cases.retryAfterTimeout = !!(forgeEnv() && forgeEnv().items && forgeEnv().items[retryItem.id]);
  cases.retryAcrossMidnight = cases.retryAfterTimeout;
  cases.retryDoesNotUploadAncient = !(forgeEnv() && forgeEnv().items && forgeEnv().items["probe-ancient"]);
  cases.retryAcks = !outboxOf(retryItem.id);

  const lost = item("probe-lost", "2026-12-09", now - 3 * 86400000, "10");
  state.done = [lost];
  resetCloud();
  forgeOutboxWrite([]);
  forgeOutboxRemember({
    id: lost.id,
    op: "upsert",
    versionTs: lost.updatedAt,
    reason: "checkin-body",
    explicit: true
  });
  window.__isoForge.loseResponses = 1;
  aliyunForgeRealQueue = [];
  await flushAliyunForgeRealQueue();
  stopTimer();
  cases.lostResponseStoredOnce = !!(forgeEnv() && forgeEnv().items && forgeEnv().items[lost.id]);
  cases.lostResponseKeepsOutbox = !!outboxOf(lost.id);
  const postsAfterLost = window.__isoForge.forgePosts;
  await flushAliyunForgeRealQueue();
  stopTimer();
  const lostEnv = forgeEnv();
  cases.lostRetryIdempotent =
    !!(lostEnv && lostEnv.items && lostEnv.items[lost.id] && lostEnv.items[lost.id].forgeBodyMeta.amount === "10") &&
    Object.keys(lostEnv.items).length === 1;
  cases.lostRetryAcks = !outboxOf(lost.id);
  cases.offlineMultiDay = cases.lostRetryIdempotent;
  cases.secondPostHappened = window.__isoForge.forgePosts > postsAfterLost;

  const edited = item("probe-edit", "2026-12-12", now - 2000, "10");
  state.done = [edited];
  resetCloud();
  forgeOutboxWrite([]);
  forgeOutboxRemember({
    id: edited.id,
    op: "upsert",
    versionTs: edited.updatedAt,
    reason: "checkin-body",
    explicit: true
  });
  window.__isoForge.beforeForgePost = function () {
    edited.updatedAt = edited.updatedAt + 500000;
    edited.text = "【Forge·Body】慢速凯格尔 · 10 · edited";
    edited.forgeBodyMeta.amount = "12";
    forgeOutboxRemember({
      id: edited.id,
      op: "upsert",
      versionTs: edited.updatedAt,
      reason: "edit",
      explicit: true
    });
  };
  aliyunForgeRealQueue = [];
  await flushAliyunForgeRealQueue();
  stopTimer();
  cases.oldAckKeepsNewer = !!(outboxOf(edited.id) && outboxOf(edited.id).versionTs === edited.updatedAt);
  window.__isoForge.beforeForgePost = null;
  await flushAliyunForgeRealQueue();
  stopTimer();
  const editEnv = forgeEnv();
  cases.editUploadsNewer =
    !!(editEnv && editEnv.items && editEnv.items[edited.id] && editEnv.items[edited.id].text.indexOf("edited") >= 0) &&
    !outboxOf(edited.id);
  cases.editSingleSlot = !!(editEnv && Object.keys(editEnv.items).length === 1);

  const doomed = item("probe-delete", "2026-12-12", now - 4000, "10");
  state.done = [doomed];
  resetCloud();
  forgeOutboxWrite([]);
  forgeOutboxRemember({
    id: doomed.id,
    op: "upsert",
    versionTs: doomed.updatedAt,
    reason: "checkin-body",
    explicit: true
  });
  window.__isoForge.beforeForgePost = function () {
    forgeOutboxRemember({
      id: doomed.id,
      op: "tombstone",
      versionTs: doomed.updatedAt + 10000,
      reason: "delete-from-done",
      explicit: true
    });
  };
  aliyunForgeRealQueue = [];
  await flushAliyunForgeRealQueue();
  stopTimer();
  cases.deleteDuringUploadKeepsTombstoneOp = !!(outboxOf(doomed.id) && outboxOf(doomed.id).op === "tombstone");
  window.__isoForge.beforeForgePost = null;
  state.done = [ancient];
  await flushAliyunForgeRealQueue();
  stopTimer();
  const delEnv = forgeEnv();
  cases.deleteLands =
    !(delEnv && delEnv.items && delEnv.items[doomed.id]) &&
    !!(delEnv && delEnv.tombstones && delEnv.tombstones[doomed.id]) &&
    !outboxOf(doomed.id);

  state.done = [ancient, kegel];
  forgeOutboxWrite([
    {
      id: "probe-orphan",
      op: "upsert",
      versionTs: now,
      enqueuedAt: now,
      reason: "checkin-body",
      explicit: true
    }
  ]);
  forgeOutboxDropOrphans();
  cases.orphanDropped = !outboxOf("probe-orphan");

  const origFmt = formatDateInputValue;
  formatDateInputValue = function () {
    return "2026-12-13";
  };
  const legacyTs = Date.parse("2026-12-12T06:00:00.000Z");
  const legacy = item("legacy-1400", "2026-12-12", legacyTs, "10", "【Forge·Body】慢速凯格尔 · 10");
  const newer = item("legacy-newer", "2026-12-12", legacyTs, "99");
  newer.updatedAt = legacyTs + 60000;
  newer.forgeBodyMeta.amount = "99";
  const tombLegacy = item("legacy-tomb", "2026-12-12", legacyTs, "10");
  const future = item("legacy-future", "2026-12-13", legacyTs + 86400000, "3");
  const prior = item("legacy-prior", "2026-12-11", legacyTs - 86400000, "2");
  state.done = [legacy, newer, tombLegacy, future, prior, ancient];
  forgeOutboxWrite([]);
  localStorage.removeItem("todo-app-forge-outbox-legacy-20261212-v1");
  resetCloud();
  const seed = {
    kind: "forge-real-v1",
    items: {},
    tombstones: {
      "legacy-tomb": {
        id: "legacy-tomb",
        deleted: true,
        deletedAt: legacyTs + 1000,
        updatedAt: legacyTs + 1000
      }
    },
    settings: null
  };
  seed.items["legacy-newer"] = aliyunForgeRealCloneItemForCloud(newer);
  window.__isoForge.docs[docId] = seed;
  const queuedLegacy = forgeOutboxMigrateLegacy20261212(JSON.parse(JSON.stringify(seed)));
  formatDateInputValue = origFmt;
  stopTimer();
  cases.legacyQueuedDespiteTodayStub = queuedLegacy === 1 && !!(outboxOf("legacy-1400") && outboxOf("legacy-1400").explicit === false);
  cases.legacySkipsTomb = !outboxOf("legacy-tomb");
  cases.legacySkipsNewer = !outboxOf("legacy-newer");
  cases.legacySkipsOtherDates = !outboxOf("legacy-future") && !outboxOf("legacy-prior") && !outboxOf("probe-ancient");
  cases.legacyDatePinned = FORGE_OUTBOX_LEGACY_DATE === "2026-12-12";
  await flushAliyunForgeRealQueue();
  stopTimer();
  const legEnv = forgeEnv();
  cases.legacyRestored =
    !!(legEnv && legEnv.items && legEnv.items["legacy-1400"] && legEnv.items["legacy-1400"].text === "【Forge·Body】慢速凯格尔 · 10") &&
    legEnv.items["legacy-1400"].forgeBodyMeta.amount === "10";
  cases.legacyNoResurrect = !(legEnv && legEnv.items && legEnv.items["legacy-tomb"]);
  cases.legacyNoOverwrite =
    !!(legEnv && legEnv.items && legEnv.items["legacy-newer"] && legEnv.items["legacy-newer"].forgeBodyMeta.amount === "99");
  cases.legacyNoHistory =
    !(legEnv && legEnv.items && (legEnv.items["legacy-future"] || legEnv.items["legacy-prior"] || legEnv.items["probe-ancient"]));
  const second = forgeOutboxMigrateLegacy20261212(legEnv || { items: {}, tombstones: {} });
  cases.legacyRunsOnce = second === 0 && localStorage.getItem("todo-app-forge-outbox-legacy-20261212-v1") === "1";

  const dup = item("probe-dup", "2026-12-08", now - 4 * 86400000, "10");
  state.done = [dup];
  resetCloud();
  forgeOutboxWrite([]);
  forgeOutboxRemember({
    id: dup.id,
    op: "upsert",
    versionTs: dup.updatedAt,
    reason: "checkin-body",
    explicit: true
  });
  aliyunForgeRealQueue = [];
  await flushAliyunForgeRealQueue();
  stopTimer();
  await flushAliyunForgeRealQueue();
  stopTimer();
  const dupEnv = forgeEnv();
  cases.duplicatePostSingleCount =
    !!(dupEnv && dupEnv.items && dupEnv.items[dup.id] && dupEnv.items[dup.id].forgeBodyMeta.amount === "10") &&
    Object.keys(dupEnv.items).filter(function (k) {
      return k === dup.id;
    }).length === 1 &&
    !outboxOf(dup.id);

  const realFetch = aliyunExpFetchJson;
  try {
    const todayKey = formatDateInputValue(new Date());
    const yestKey = formatDateInputValue(new Date(Date.now() - 86400000));
    const oldKey = formatDateInputValue(new Date(Date.now() - 10 * 86400000));
    cases.quickCanon = forgeWpCanonicalPrimaryTaskKey("快速凯格尔") === "凯格尔";
    cases.kegelCanon = forgeWpCanonicalPrimaryTaskKey("kegel") === "凯格尔";
    cases.quickEnCanon = forgeWpCanonicalPrimaryTaskKey("Quick Kegel") === "凯格尔";
    cases.slowCanon = forgeWpCanonicalPrimaryTaskKey("慢速凯格尔") === "慢速凯格尔";
    cases.reverseCanon = forgeWpCanonicalPrimaryTaskKey("反向凯格尔") === "反向凯格尔";
    cases.sptQuick =
      forgeWpIsSptExclusiveWeeklyMinName("凯格尔") === true &&
      forgeWpIsSptExclusiveWeeklyMinName("快速凯格尔") === true;
    cases.sptSlow = forgeWpIsSptExclusiveWeeklyMinName("慢速凯格尔") === true;
    cases.sptReverse = forgeWpIsSptExclusiveWeeklyMinName("反向凯格尔") === true;
    cases.sptNotBody = forgeWpIsSptExclusiveWeeklyMinName("俯卧撑") === false;

    const phonePlank = {
      id: "phone-plank",
      text: "【Forge·Body】俯卧撑 · 20",
      createdAt: 1000,
      completedAt: 1000,
      updatedAt: 1000,
      forgeBodyMeta: { dateKey: todayKey, amount: "20", rowKey: "俯卧撑" }
    };
    const tabletQuick = {
      id: "tablet-quick",
      text: "【Forge·Body】凯格尔 · 10",
      createdAt: 2000,
      completedAt: 2000,
      updatedAt: 2000,
      forgeBodyMeta: { dateKey: todayKey, amount: "10", rowKey: "凯格尔" }
    };
    const slowNow = {
      id: "slow-now",
      text: "【Forge·Body】慢速凯格尔 · 8",
      createdAt: 3000,
      completedAt: 3000,
      updatedAt: 3000,
      forgeBodyMeta: { dateKey: todayKey, amount: "8", rowKey: "慢速凯格尔" }
    };
    const staleShell = {
      kind: "forge-real-v1",
      roomId: "",
      envelopeUpdatedAt: 1000,
      items: { "phone-plank": phonePlank },
      tombstones: {},
      settings: null
    };
    const freshShell = {
      kind: "forge-real-v1",
      roomId: "",
      envelopeUpdatedAt: 2000,
      items: { "phone-plank": phonePlank, "tablet-quick": tabletQuick },
      tombstones: {},
      settings: null
    };
    let raceGets = 0;
    let racePosts = 0;
    let raceBody = null;
    aliyunExpFetchJson = async function (method, url, body) {
      const m = String(method || "GET").toUpperCase();
      const pack = function (status, data) {
        return { ok: status >= 200 && status < 300, status: status, data: data, bytes: 0, elapsedMs: 0 };
      };
      if (m === "GET") {
        const u = String(url || "");
        if (u.indexOf("aliyun-meta-") >= 0) return pack(404, { error: "not_found" });
        raceGets += 1;
        const payload = raceGets === 1 ? staleShell : freshShell;
        return pack(200, { data: { attrs: { payload: JSON.parse(JSON.stringify(payload)) } } });
      }
      if (body && body.payload && body.payload.kind === "forge-real-v1") {
        racePosts += 1;
        raceBody = body;
      }
      return pack(200, { ok: true });
    };
    state.done = [slowNow];
    forgeOutboxWrite([]);
    aliyunForgeRealQueue = [
      {
        reason: "checkin-body",
        mutation: { op: "upsert", id: slowNow.id, item: aliyunForgeRealCloneItemForCloud(slowNow) },
        queuedAt: Date.now()
      }
    ];
    aliyunForgeRealFlushing = false;
    await flushAliyunForgeRealQueue();
    stopTimer();
    const raced = raceBody && raceBody.payload && raceBody.payload.items;
    cases.regetRan = raceGets >= 2 && racePosts === 1;
    cases.regetKeepsQuick =
      !!(raced && raced["tablet-quick"] && raced["tablet-quick"].forgeBodyMeta.amount === "10");
    cases.regetKeepsSlow =
      !!(raced && raced["slow-now"] && raced["slow-now"].forgeBodyMeta.rowKey === "慢速凯格尔");
    cases.regetKeepsOther =
      !!(raced && raced["phone-plank"] && raced["phone-plank"].forgeBodyMeta.amount === "20");

    let failGets = 0;
    let failPosts = 0;
    aliyunExpFetchJson = async function (method) {
      const m = String(method || "GET").toUpperCase();
      const pack = function (status, data) {
        return { ok: status >= 200 && status < 300, status: status, data: data, bytes: 0, elapsedMs: 0 };
      };
      if (m === "GET") {
        failGets += 1;
        if (failGets === 1) return pack(200, { data: { attrs: { payload: staleShell } } });
        return pack(503, { error: "unavailable" });
      }
      failPosts += 1;
      return pack(200, { ok: true });
    };
    forgeOutboxWrite([
      {
        id: slowNow.id,
        op: "upsert",
        versionTs: slowNow.updatedAt,
        enqueuedAt: Date.now(),
        reason: "checkin-body",
        explicit: true
      }
    ]);
    aliyunForgeRealQueue = [
      {
        reason: "checkin-body",
        mutation: { op: "upsert", id: slowNow.id, item: aliyunForgeRealCloneItemForCloud(slowNow) },
        queuedAt: Date.now()
      }
    ];
    aliyunForgeRealFlushing = false;
    await flushAliyunForgeRealQueue();
    stopTimer();
    cases.regetFailAbortsPost = failGets >= 2 && failPosts === 0;
    cases.regetFailKeepsOutbox = !!(outboxOf(slowNow.id) && outboxOf(slowNow.id).explicit === true);

    const quickRow = {
      id: "recon-quick",
      text: "【Forge·Body】凯格尔 · 10",
      createdAt: 4000,
      completedAt: 4000,
      updatedAt: 4000,
      forgeBodyMeta: { dateKey: todayKey, amount: "10", rowKey: "凯格尔" }
    };
    const slowRow = {
      id: "recon-slow",
      text: "【Forge·Body】慢速凯格尔 · 8",
      createdAt: 4001,
      completedAt: 4001,
      updatedAt: 4001,
      forgeBodyMeta: { dateKey: todayKey, amount: "8", rowKey: "慢速凯格尔" }
    };
    const reverseRow = {
      id: "recon-reverse",
      text: "【Forge·Body】反向凯格尔 · 2",
      createdAt: 4002,
      completedAt: 4002,
      updatedAt: 4002,
      forgeBodyMeta: { dateKey: todayKey, amount: "2", rowKey: "反向凯格尔" }
    };
    const mindRow = {
      id: "recon-mind",
      text: "【Forge·Mind】生理叹息 · 3",
      createdAt: 4003,
      completedAt: 4003,
      updatedAt: 4003,
      forgeMindMeta: { dateKey: todayKey, minutes: "3", rowKey: "生理叹息" }
    };
    const yestBody = {
      id: "recon-yest",
      text: "【Forge·Body】俯卧撑 · 15",
      createdAt: 4004,
      completedAt: 4004,
      updatedAt: 4004,
      forgeBodyMeta: { dateKey: yestKey, amount: "15", rowKey: "俯卧撑" }
    };
    const ancientRow = {
      id: "recon-ancient",
      text: "【Forge·Body】俯卧撑 · 5",
      createdAt: 4005,
      completedAt: 4005,
      updatedAt: 4005,
      forgeBodyMeta: { dateKey: oldKey, amount: "5", rowKey: "俯卧撑" }
    };
    const deletedRow = {
      id: "recon-deleted",
      text: "【Forge·Body】凯格尔 · 1",
      createdAt: 4006,
      completedAt: 4006,
      updatedAt: 4006,
      forgeBodyMeta: { dateKey: todayKey, amount: "1", rowKey: "凯格尔" }
    };
    const keptRow = {
      id: "recon-kept",
      text: "【Forge·Body】腹肌轮 · 6",
      createdAt: 4007,
      completedAt: 4007,
      updatedAt: 4007,
      forgeBodyMeta: { dateKey: todayKey, amount: "6", rowKey: "腹肌轮" }
    };
    state.done = [quickRow, slowRow, reverseRow, mindRow, yestBody, ancientRow, deletedRow, keptRow];
    if (!state.syncTombstones || typeof state.syncTombstones !== "object") state.syncTombstones = {};
    state.syncTombstones["recon-deleted"] = 9000;
    forgeOutboxWrite([]);
    const reconEnv = {
      kind: "forge-real-v1",
      envelopeUpdatedAt: 5000,
      items: { "recon-kept": aliyunForgeRealCloneItemForCloud(keptRow) },
      tombstones: {},
      settings: null
    };
    const queuedRecon = forgeOutboxReconcileRecentMissing(reconEnv);
    stopTimer();
    cases.reconcileQueued =
      queuedRecon === 5 &&
      !!(outboxOf("recon-quick") && outboxOf("recon-quick").explicit === false) &&
      !!(outboxOf("recon-slow") && outboxOf("recon-slow").explicit === false) &&
      !!(outboxOf("recon-reverse") && outboxOf("recon-reverse").explicit === false) &&
      !!(outboxOf("recon-mind") && outboxOf("recon-mind").explicit === false) &&
      !!(outboxOf("recon-yest") && outboxOf("recon-yest").explicit === false);
    cases.reconcileSkipsOld = !outboxOf("recon-ancient");
    cases.reconcileSkipsTomb = !outboxOf("recon-deleted");
    cases.reconcileSkipsPresent = !outboxOf("recon-kept");
    delete state.syncTombstones["recon-deleted"];

    aliyunExpFetchJson = realFetch;
    resetCloud();
    window.__isoForge.docs[docId] = JSON.parse(JSON.stringify(reconEnv));
    aliyunForgeRealQueue = [];
    aliyunForgeRealFlushing = false;
    await flushAliyunForgeRealQueue();
    stopTimer();
    const healed = forgeEnv();
    const healedItems = (healed && healed.items) || {};
    cases.reconcileUploadsQuick = !!(healedItems["recon-quick"] && healedItems["recon-quick"].forgeBodyMeta.amount === "10");
    cases.reconcileUploadsSlow = !!(healedItems["recon-slow"] && healedItems["recon-slow"].forgeBodyMeta.amount === "8");
    cases.reconcileUploadsReverse =
      !!(healedItems["recon-reverse"] && healedItems["recon-reverse"].forgeBodyMeta.amount === "2");
    cases.reconcileUploadsMind =
      !!(healedItems["recon-mind"] && healedItems["recon-mind"].forgeMindMeta.minutes === "3");
    cases.reconcileUploadsYesterday =
      !!(healedItems["recon-yest"] && healedItems["recon-yest"].forgeBodyMeta.amount === "15");
    cases.reconcileKeepsPresent =
      !!(healedItems["recon-kept"] && healedItems["recon-kept"].forgeBodyMeta.amount === "6");
    cases.reconcileNoAncient = !healedItems["recon-ancient"];
    cases.reconcileNoDeleted = !healedItems["recon-deleted"];
    cases.reconcileAcked = !outboxOf("recon-quick") && !outboxOf("recon-mind");
  } finally {
    aliyunExpFetchJson = realFetch;
    stopTimer();
    resetCloud();
    forgeOutboxWrite([]);
    aliyunForgeRealQueue = [];
    aliyunForgeRealFlushing = false;
  }

  cases.metaDidNotRunAway = window.__isoForge.metaRunaway !== true;
  cases.primaryOff = isAliyunSyncPrimaryEnabled() === false;
  cases.forgeOn = isAliyunForgeRealSyncEnabled() === true;
  stopTimer();
  const debug = {
    forgePosts: window.__isoForge.forgePosts,
    metaWrites: window.__isoForge.metaWrites,
    docKeys: Object.keys(window.__isoForge.docs),
    outbox: forgeOutboxRead().map(function (e) {
      return e.id + ":" + e.op;
    }),
    report: aliyunForgeRealLastReport,
    queue: aliyunForgeRealQueue.length,
    flushing: aliyunForgeRealFlushing
  };
  forgeOutboxWrite([]);
  return { cases: cases, debug: debug };
});
const debug = result.debug;
const casesOnly = result.cases;

const failed = Object.keys(casesOnly).filter((k) => casesOnly[k] !== true);
if (failed.length) {
  console.log("forge debug", JSON.stringify(debug).slice(0, 2000));
  console.log("forge heal cases", JSON.stringify(casesOnly, null, 2));
  assert.fail("failed cases: " + failed.join(", "));
}

const reloadItem = {
  id: "reload-1",
  text: "【Forge·Body】慢速凯格尔 · 10",
  createdAt: Date.parse("2026-12-10T02:00:00.000Z"),
  completedAt: Date.parse("2026-12-10T02:00:00.000Z"),
  updatedAt: Date.parse("2026-12-10T02:00:00.000Z"),
  forgeBodyMeta: { dateKey: "2026-12-10", amount: "10", rowKey: "慢速凯格尔" }
};
const persistedReload = await page.evaluate(async (row) => {
  state.done = [row];
  _stateMutEpoch += 1;
  forgeOutboxWrite([
    {
      id: row.id,
      op: "upsert",
      versionTs: row.updatedAt,
      enqueuedAt: Date.now(),
      reason: "checkin-body",
      explicit: true
    }
  ]);
  const persisted = persistStateToLocalStorage();
  if (persisted && persisted.persistPromise) await persisted.persistPromise;
  if (statePersistQueue && typeof statePersistQueue.then === "function") await statePersistQueue;
  const raw = String(_stateJsonCache || "");
  return { hasRow: raw.indexOf("reload-1") >= 0, chars: raw.length };
}, reloadItem);
assert.strictEqual(persistedReload.hasRow, true);
await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
try {
await page.waitForFunction(
  () => {
    const raw = localStorage.getItem("todo-app-forge-upload-outbox-v1") || "";
    if (raw.indexOf("reload-1") >= 0) return false;
    const store = window.__isoForge;
    if (!store || !store.docs) return false;
    const keys = Object.keys(store.docs);
    for (let i = 0; i < keys.length; i++) {
      const doc = store.docs[keys[i]];
      if (doc && doc.items && doc.items["reload-1"]) return true;
    }
    return false;
  },
  null,
  { timeout: 20000 }
);
} catch (waitErr) {
  const diag = await page.evaluate(() => {
    const store = window.__isoForge || {};
    const keys = store.docs ? Object.keys(store.docs) : [];
    return {
      outbox: localStorage.getItem("todo-app-forge-upload-outbox-v1"),
      doneIds: Array.isArray(state.done) ? state.done.slice(0, 8).map((x) => x && x.id) : null,
      doneLen: Array.isArray(state.done) ? state.done.length : -1,
      ready: typeof forgeOutboxLocalReady !== "undefined" ? forgeOutboxLocalReady : null,
      queue: typeof aliyunForgeRealQueue !== "undefined" ? aliyunForgeRealQueue.length : null,
      docKeys: keys,
      forgePosts: store.forgePosts || 0,
      metaWrites: store.metaWrites || 0,
      primary: typeof isAliyunSyncPrimaryEnabled === "function" ? isAliyunSyncPrimaryEnabled() : null,
      forgeOn: typeof isAliyunForgeRealSyncEnabled === "function" ? isAliyunForgeRealSyncEnabled() : null
    };
  });
  console.log("reload diag", JSON.stringify(diag));
  console.log("reload page errors", errors);
  throw waitErr;
}
const reloadResult = await page.evaluate(() => {
  let env = null;
  const keys = Object.keys(window.__isoForge.docs);
  for (let i = 0; i < keys.length; i++) {
    const doc = window.__isoForge.docs[keys[i]];
    if (doc && doc.items && doc.items["reload-1"]) env = doc;
  }
  const raw = localStorage.getItem("todo-app-forge-upload-outbox-v1") || "";
  const inDone = Array.isArray(state.done) && state.done.some((x) => x && x.id === "reload-1");
  return {
    reloaded: true,
    inDone: inDone,
    posted: !!(env && env.items["reload-1"] && env.items["reload-1"].forgeBodyMeta.amount === "10"),
    outboxCleared: raw.indexOf("reload-1") < 0,
    single: env && Object.keys(env.items).filter((k) => k === "reload-1").length === 1
  };
});
assert.strictEqual(reloadResult.inDone, true);
assert.strictEqual(reloadResult.posted, true);
assert.strictEqual(reloadResult.outboxCleared, true);
assert.strictEqual(reloadResult.single, true);

function sharedStore() {
  const store = {
    docs: {},
    failPosts: 0,
    loseResponses: 0,
    metaWrites: 0,
    forgePosts: 0,
    metaRunaway: false,
    log: []
  };
  return async function (method, url, bodyText) {
    const u = String(url || "");
    const m = String(method || "GET").toUpperCase();
    let body = null;
    try {
      body = bodyText ? JSON.parse(bodyText) : null;
    } catch (_e) {
      body = null;
    }
    let id = "";
    if (body && body.id) id = String(body.id);
    else {
      const idx = u.indexOf("/smoke/");
      if (idx >= 0) id = decodeURIComponent(u.slice(idx + 7).split("?")[0]);
    }
    const isMeta = id.indexOf("aliyun-meta-v1-domains-") === 0;
    store.log.push(m + " " + id.slice(0, 60));
    if (store.log.length > 40) store.log.shift();
    if (m === "GET") {
      if (!store.docs[id]) return { status: 404, body: JSON.stringify({ error: "not_found" }) };
      return { status: 200, body: JSON.stringify({ data: { attrs: { payload: store.docs[id] } } }) };
    }
    if (m === "POST") {
      if (isMeta) {
        store.docs[id] = body && body.payload ? body.payload : body;
        store.metaWrites += 1;
        if (store.metaWrites > 40) store.metaRunaway = true;
        return { status: 200, body: JSON.stringify({ ok: true }) };
      }
      store.forgePosts += 1;
      if (body && body.payload) store.docs[id] = body.payload;
      return { status: 200, body: JSON.stringify({ ok: true, metaRunaway: store.metaRunaway }) };
    }
    return { status: 400, body: JSON.stringify({ error: "bad" }) };
  };
}

const contextA = await browser.newContext();
const contextB = await browser.newContext();
walls.push(await installDefaultDenyWall(contextA));
walls.push(await installDefaultDenyWall(contextB));
const openA = await openIsolatedPage(contextA);
const openB = await openIsolatedPage(contextB);
errors.push.apply(errors, openA.errors);
errors.push.apply(errors, openB.errors);
const handler = sharedStore();
async function bindShared(pageObj) {
  await pageObj.exposeFunction("__forgeSharedFetch", handler);
  await pageObj.evaluate(() => {
    window.fetch = async function (input, opts) {
      const u = typeof input === "string" ? input : (input && input.url) || "";
      const method = String((opts && opts.method) || "GET");
      const bodyText = opts && opts.body ? String(opts.body) : "";
      const res = await window.__forgeSharedFetch(method, u, bodyText);
      return new Response(res.body, {
        status: res.status,
        headers: { "Content-Type": "application/json" }
      });
    };
  });
}
await bindShared(openA.page);
await bindShared(openB.page);
function installSharedAliyunClient() {
  aliyunExpFetchJson = async function (method, url, body) {
    const res = await window.__forgeSharedFetch(
      String(method || "GET"),
      String(url || ""),
      body == null ? "" : JSON.stringify(body)
    );
    let data = null;
    try {
      data = res && res.body ? JSON.parse(res.body) : null;
    } catch (_e) {
      data = null;
    }
    const status = res && res.status ? res.status : 0;
    return { ok: status >= 200 && status < 300, status: status, data: data, bytes: 0, elapsedMs: 0 };
  };
  if (aliyunForgeRealFlushTimer) {
    clearTimeout(aliyunForgeRealFlushTimer);
    aliyunForgeRealFlushTimer = null;
  }
}
await openA.page.evaluate(installSharedAliyunClient);
await openB.page.evaluate(installSharedAliyunClient);
const client = await openA.page.evaluate(async () => {
  const ts = Date.parse("2026-12-12T06:00:00.000Z");
  const row = {
    id: "client-a-1400",
    text: "【Forge·Body】慢速凯格尔 · 10",
    createdAt: ts,
    completedAt: ts,
    updatedAt: ts,
    forgeBodyMeta: { dateKey: "2026-12-12", amount: "10", rowKey: "慢速凯格尔" }
  };
  state.done = [row];
  forgeOutboxLocalReady = true;
  forgeOutboxWrite([]);
  forgeOutboxRemember({
    id: row.id,
    op: "upsert",
    versionTs: ts,
    reason: "checkin-body",
    explicit: true
  });
  aliyunForgeRealQueue = [];
  aliyunForgeRealFlushing = false;
  await flushAliyunForgeRealQueue();
  if (aliyunForgeRealFlushTimer) {
    clearTimeout(aliyunForgeRealFlushTimer);
    aliyunForgeRealFlushTimer = null;
  }
  return { outbox: forgeOutboxRead().length, flushing: aliyunForgeRealFlushing };
});
assert.strictEqual(client.outbox, 0);
const clientB = await openB.page.evaluate(async () => {
  const ts = Date.parse("2026-12-12T06:05:00.000Z");
  const row = {
    id: "client-b-1405",
    text: "【Forge·Body】慢速凯格尔 · 8",
    createdAt: ts,
    completedAt: ts,
    updatedAt: ts,
    forgeBodyMeta: { dateKey: "2026-12-12", amount: "8", rowKey: "慢速凯格尔" }
  };
  state.done = [row];
  forgeOutboxLocalReady = true;
  forgeOutboxWrite([]);
  forgeOutboxRemember({
    id: row.id,
    op: "upsert",
    versionTs: ts,
    reason: "checkin-body",
    explicit: true
  });
  aliyunForgeRealQueue = [];
  aliyunForgeRealFlushing = false;
  await flushAliyunForgeRealQueue();
  if (aliyunForgeRealFlushTimer) {
    clearTimeout(aliyunForgeRealFlushTimer);
    aliyunForgeRealFlushTimer = null;
  }
  const docId = aliyunForgeRealDocId();
  const res = await window.__forgeSharedFetch("GET", "https://isolated.test/smoke/" + encodeURIComponent(docId), "");
  const data = JSON.parse(res.body);
  const items = (((data || {}).data || {}).attrs || {}).payload;
  const envItems = (items && items.items) || {};
  return {
    hasA: !!(envItems["client-a-1400"] && envItems["client-a-1400"].forgeBodyMeta.amount === "10"),
    hasB: !!(envItems["client-b-1405"] && envItems["client-b-1405"].forgeBodyMeta.amount === "8"),
    keys: Object.keys(envItems).sort()
  };
});
assert.strictEqual(clientB.hasA, true);
assert.strictEqual(clientB.hasB, true);
const both = clientB;

await browser.close();
server.close();
let nonLoopback = 0;
for (let i = 0; i < walls.length; i++) nonLoopback += summarizeWall(walls[i]).completedNonLoopback;
assert.strictEqual(nonLoopback, 0);
if (errors.length) {
  console.log("page errors", errors.slice(0, 8));
  assert.fail("page errors: " + errors.slice(0, 3).join(" | "));
}
console.log(
  "forge heal ok",
  JSON.stringify({
    cases: Object.keys(casesOnly).length,
    reload: reloadResult,
    twoClient: both,
    nonLoopback: nonLoopback
  })
);
