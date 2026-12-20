/**
 * Entrepreneur「Rule of 100 Review」：排序、胶囊端别、每日打卡/撤销、历史与本机落盘。
 * 不连正式云，只确认打卡写入 habitCheckins / done，走现有习惯槽。
 */
import { spawn } from "child_process";
import { createServer } from "http";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { join, extname } from "path";
import { fileURLToPath } from "url";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PORT = 8773;
const DEBUG_PORT = 9237;
const ARTIFACTS = "/opt/cursor/artifacts";
const KEY = "entrepreneurRuleOf100Review";
const ORDER = [
  "entrepreneurDailyThreeQuestions",
  KEY,
  "entrepreneurGrandSlamOffer",
  "entrepreneurLeadGeneration",
  "entrepreneurWeeklyWeakTie",
  "entrepreneurContentPublish",
  "entrepreneurFastlaneCommandments",
  "entrepreneurLeanCanvas"
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assertStatic() {
  const html = readFileSync(join(ROOT, "index.html"), "utf8");
  const sw = readFileSync(join(ROOT, "sw.js"), "utf8");
  assert(!html.includes("同步更新100法则"), "大满贯报价仍含「同步更新100法则」");
  assert(html.includes("Pick One Idea and Go Deep"), "大满贯报价的其余备注被删");
  assert(html.includes("AI痛点日记：每天直接向AI倾诉"), "AI痛点日记标题缺失");
  assert(html.includes('data-habit-key="entrepreneurDailyThreeQuestions"'), "痛点日记习惯键被换掉");
  assert(!html.includes("habitEntrepreneurQuestionsInput"), "痛点日记仍要求填写问题个数");
  const panelStart = html.indexOf('id="habitCategoryPanelEntrepreneur"');
  const panelEnd = html.indexOf('id="habitCategoryPanelTenXEverything"');
  const panel = html.slice(panelStart, panelEnd);
  const keys = [...panel.matchAll(/data-habit-key="([^"]+)"/g)].map((m) => m[1]);
  assert(JSON.stringify(keys) === JSON.stringify(ORDER), "Entrepreneur 排序不对: " + keys.join(","));
  assert(panel.includes("Volume Negates Luck") && panel.includes("Fail Fast, Iterate Faster"), "备注胶囊缺失");
  assert(panel.includes("habit-en-title-capsule--desktop-only habit-en-title-capsule--rule100-volume"), "Volume 未标手机隐藏");
  assert(panel.includes("habit-en-title-capsule--desktop-only habit-en-title-capsule--rule100-fail-fast"), "Fail Fast 未标手机隐藏");
  assert(html.includes('entrepreneurRuleOf100Review: "Rule of 100 Review"'), "打卡文案未登记");
  assert(
    html.includes('habitKey === "entrepreneurRuleOf100Review"'),
    "未挂上与痛点日记相同的玫红标题"
  );
  const cacheHtml = html.match(/APP_CACHE_NAME_FOR_BADGE = "([^"]+)"/);
  const cacheSw = sw.match(/CACHE_NAME = "([^"]+)"/);
  assert(cacheHtml && cacheSw && cacheHtml[1] === cacheSw[1], "缓存版本未同步");
  console.log("static ok", cacheHtml[1]);
}

function startStatic() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
      const rel = urlPath === "/" ? "/index.html" : urlPath;
      const file = join(ROOT, rel.replace(/^\//, ""));
      if (!file.startsWith(ROOT) || !existsSync(file)) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(200, { "Content-Type": MIME[extname(file)] || "application/octet-stream" });
      res.end(readFileSync(file));
    });
    server.listen(PORT, "127.0.0.1", () => resolve(server));
  });
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id != null && pending.has(msg.id)) {
      const item = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) item.reject(new Error(JSON.stringify(msg.error)));
      else item.resolve(msg.result);
    }
  });
  return {
    ready: opened,
    send(method, params) {
      const msgId = ++id;
      return new Promise((resolve, reject) => {
        pending.set(msgId, { resolve, reject });
        ws.send(JSON.stringify({ id: msgId, method, params: params || {} }));
      });
    },
    close() {
      ws.close();
    }
  };
}

async function evaluate(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  if (res.exceptionDetails) {
    const desc = res.exceptionDetails.exception && res.exceptionDetails.exception.description;
    throw new Error(desc || JSON.stringify(res.exceptionDetails));
  }
  return res.result && res.result.value;
}

const MEASURE = `
(() => {
  const key = ${JSON.stringify(KEY)};
  const card = document.querySelector('#habitHabitsBundle .habit-en-row[data-habit-key="' + key + '"]');
  if (!card) return { error: "missing card" };
  card.scrollIntoView({ block: "center", inline: "nearest" });
  const cs = getComputedStyle;
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const s = cs(el);
    return {
      display: s.display,
      color: s.color,
      backgroundColor: s.backgroundColor,
      fontSize: s.fontSize,
      fontWeight: s.fontWeight,
      padding: s.padding,
      borderRadius: s.borderRadius,
      rects: el.getClientRects().length,
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
      l: r.left, t: r.top, r: r.right, b: r.bottom
    };
  };
  const overlaps = (a, b) => {
    if (!a || !b || a.w < 1 || b.w < 1 || a.display === "none" || b.display === "none") return false;
    return a.l < b.r - 1 && a.r > b.l + 1 && a.t < b.b - 1 && a.b > b.t + 1;
  };
  const row = box(card);
  const volume = box(card.querySelector(".habit-en-title-capsule--rule100-volume"));
  const failFast = box(card.querySelector(".habit-en-title-capsule--rule100-fail-fast"));
  const title = box(card.querySelector(".habit-title-text-wrap") || card.querySelector(".submodule-title"));
  const btn = box(card.querySelector(".habit-en-check-btn"));
  const icon = (card.querySelector(".habit-en-icon") || {}).textContent || "";
  const life = (card.querySelector(".habit-title-lifetime-num") || {}).textContent || "";
  const grand = document.querySelector('[data-habit-key="entrepreneurGrandSlamOffer"] .habit-en-title-capsule--grand-slam-go-deep');
  const grandBox = box(grand);
  const pain = document.querySelector('[data-habit-key="entrepreneurDailyThreeQuestions"]');
  const prog = (document.getElementById("habitEntrepreneurProgress") || {}).textContent || "";
  const inside = (el) => {
    if (!el || el.display === "none" || el.w < 1) return true;
    return el.l >= row.l - 1 && el.r <= row.r + 1 && el.t >= row.t - 1 && el.b <= row.b + 1;
  };
  return {
    icon: String(icon).trim(),
    life,
    prog,
    rose: !!(card.querySelector(".submodule-title") || {}).classList && card.querySelector(".submodule-title").classList.contains("habit-title--rose-pending"),
    titleColor: title && title.color,
    volume, failFast, title, btn, row, grand: grandBox,
    painPresent: !!pain,
    grandText: (document.querySelector('[data-habit-key="entrepreneurGrandSlamOffer"]') || {}).textContent || "",
    overlapVolumeBtn: overlaps(volume, btn),
    overlapFailBtn: overlaps(failFast, btn),
    overlapTitleBtn: overlaps(title, btn),
    failInside: inside(failFast),
    volumeInside: inside(volume),
    btnInside: inside(btn),
    sameCapsuleMetrics: !!(failFast && grandBox && failFast.fontSize === grandBox.fontSize && failFast.padding === grandBox.padding && failFast.borderRadius === grandBox.borderRadius),
    failTextFits: (() => {
      const el = card.querySelector(".habit-en-title-capsule--rule100-fail-fast");
      return !el || el.scrollWidth <= el.clientWidth + 1;
    })(),
    volumeTextFits: (() => {
      const el = card.querySelector(".habit-en-title-capsule--rule100-volume");
      if (!el || getComputedStyle(el).display === "none") return true;
      return el.scrollWidth <= el.clientWidth + 1;
    })()
  };
})()
`;

async function shot(cdp, name) {
  const card = await evaluate(
    cdp,
    `(() => {
      const el = document.querySelector('[data-habit-key="${KEY}"]');
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: Math.max(0, r.left - 8), y: Math.max(0, r.top - 8), width: Math.min(r.width + 16, window.innerWidth), height: Math.min(r.height + 16, window.innerHeight) };
    })()`
  );
  const params = { format: "png" };
  if (card && card.width > 20 && card.height > 20) {
    params.clip = { x: card.x, y: card.y, width: card.width, height: card.height, scale: 1 };
  }
  const img = await cdp.send("Page.captureScreenshot", params);
  mkdirSync(ARTIFACTS, { recursive: true });
  const file = join(ARTIFACTS, name + ".png");
  writeFileSync(file, Buffer.from(img.data, "base64"));
  return file;
}

async function main() {
  assertStatic();
  const server = await startStatic();
  const chrome = spawn(
    "google-chrome",
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--user-data-dir=/tmp/rule100-review-${Date.now()}`,
      `--remote-debugging-port=${DEBUG_PORT}`,
      "about:blank"
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let endpoint = null;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (r.ok) {
        endpoint = await r.json();
        break;
      }
    } catch (_e) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!endpoint) throw new Error("devtools missing");
  const browser = connect(endpoint.webSocketDebuggerUrl);
  await browser.ready;
  const created = await browser.send("Target.createTarget", { url: "about:blank" });
  const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  const page = list.find((t) => t.id === created.targetId);
  if (!page) throw new Error("page target missing");
  const cdp = connect(page.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  await cdp.send("Network.setBlockedURLs", {
    urls: ["*fcapp.run*", "*aliyuncs.com*", "*firebaseio.com*", "*firebasedatabase.app*"]
  });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source:
      "window.__ALIYUN_SYNC_PRIMARY_ENABLED=false;window.__ALIYUN_HABIT_REAL_SYNC_ENABLED=false;window.__ALIYUN_DONE_REAL_SYNC_ENABLED=false;try{localStorage.setItem('todo-app-aliyun-sync-primary-v1','0');}catch(e){}"
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/index.html` });
  let booted = false;
  let bootErr = "";
  for (let i = 0; i < 80; i++) {
    const status = await evaluate(
      cdp,
      `(() => ({
        ready: document.readyState,
        fn: typeof jumpToHabitRoutineCategory,
        cards: document.querySelectorAll('#habitHabitsBundle .habit-en-row').length
      }))()`
    );
    if (status && status.fn === "function" && status.cards > 10) {
      booted = true;
      break;
    }
    bootErr = JSON.stringify(status);
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!booted) throw new Error("app did not boot: " + bootErr);
  await evaluate(cdp, `unlockApp()`);
  await evaluate(cdp, `jumpToHabitRoutineCategory("entrepreneur", ${JSON.stringify(KEY)})`);
  await new Promise((r) => setTimeout(r, 400));

  const viewports = [
    { name: "desktop", width: 1280, height: 900, mobile: false, expectCapsules: true },
    { name: "tablet", width: 834, height: 1112, mobile: true, expectCapsules: true },
    { name: "phone", width: 390, height: 844, mobile: true, expectCapsules: false },
    { name: "phone-narrow", width: 320, height: 700, mobile: true, expectCapsules: false }
  ];
  const shots = [];
  for (const vp of viewports) {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: 1,
      mobile: vp.mobile
    });
    await evaluate(cdp, `jumpToHabitRoutineCategory("entrepreneur", ${JSON.stringify(KEY)})`);
    await new Promise((r) => setTimeout(r, 350));
    const m = await evaluate(cdp, MEASURE);
    if (m.error) throw new Error(vp.name + " " + m.error);
    assert(m.icon === "💯", vp.name + " icon " + m.icon);
    assert(m.painPresent, vp.name + " 痛点日记缺失");
    assert(m.grandText.includes("Pick One Idea and Go Deep"), vp.name + " 大满贯备注丢失");
    assert(!m.grandText.includes("同步更新100法则"), vp.name + " 同步更新100法则仍在");
    assert(String(m.prog).endsWith("/8"), vp.name + " 进度不是 /8: " + m.prog);
    assert(m.rose, vp.name + " 未打卡标题不是玫红");
    assert(m.titleColor === "rgb(199, 21, 133)", vp.name + " 标题色 " + m.titleColor);
    assert(m.btnInside, vp.name + " 打卡按钮超出卡片");
    if (vp.expectCapsules) {
      assert(m.failFast && m.failFast.display !== "none" && m.failFast.w > 8, vp.name + " Fail Fast 未显示 " + JSON.stringify({ fail: m.failFast, vol: m.volume, title: m.title, btn: m.btn, row: m.row }));
      assert(m.failFast.color === "rgb(109, 40, 217)", vp.name + " Fail Fast 字色 " + m.failFast.color);
      assert(m.failFast.backgroundColor === "rgb(245, 243, 255)", vp.name + " Fail Fast 底色 " + m.failFast.backgroundColor);
      assert(!m.overlapFailBtn && !m.overlapTitleBtn && !m.overlapVolumeBtn, vp.name + " 胶囊挡住打卡钮 " + JSON.stringify({
        fail: m.overlapFailBtn, title: m.overlapTitleBtn, vol: m.overlapVolumeBtn
      }));
      assert(m.failInside, vp.name + " 胶囊超出卡片");
      assert(m.sameCapsuleMetrics, vp.name + " 胶囊尺寸与现有备注不一致 " + JSON.stringify({ fail: m.failFast, grand: m.grand }));
      assert(m.failTextFits, vp.name + " Fail Fast 文字溢出胶囊");
      assert(m.volume && m.volume.display !== "none" && m.volume.w > 8, vp.name + " Volume 未显示");
      assert(m.volume.color === "rgb(3, 105, 161)", vp.name + " Volume 字色 " + m.volume.color);
      assert(m.volume.backgroundColor === "rgb(240, 249, 255)", vp.name + " Volume 底色 " + m.volume.backgroundColor);
      assert(m.volumeInside, vp.name + " Volume 超出卡片");
      assert(m.volumeTextFits, vp.name + " Volume 文字溢出胶囊");
    } else {
      assert(m.volume && m.volume.display === "none" && m.volume.rects === 0, vp.name + " Volume 仍占位 " + JSON.stringify(m.volume));
      assert(m.failFast && m.failFast.display === "none" && m.failFast.rects === 0, vp.name + " Fail Fast 仍占位 " + JSON.stringify(m.failFast));
      assert(m.title && m.title.w > 8, vp.name + " 习惯名称消失");
      assert(m.btn && m.btn.w > 8, vp.name + " 打卡按钮消失");
    }
    shots.push(await shot(cdp, "rule100-" + vp.name));
    console.log(vp.name, "ok", "life=" + m.life, "prog=" + m.prog);
  }

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  await evaluate(cdp, `jumpToHabitRoutineCategory("entrepreneur", ${JSON.stringify(KEY)})`);
  await new Promise((r) => setTimeout(r, 200));
  const beforePain = await evaluate(
    cdp,
    `document.querySelector('[data-habit-key="entrepreneurDailyThreeQuestions"] .habit-title-lifetime-num').textContent`
  );
  await evaluate(
    cdp,
    `document.querySelector('[data-habit-key="${KEY}"] .habit-en-check-btn').click()`
  );
  let punched = null;
  for (let i = 0; i < 20; i++) {
    punched = await evaluate(
      cdp,
      `(() => {
        const card = document.querySelector('[data-habit-key="${KEY}"]');
        const title = card.querySelector(".submodule-title");
        return {
          life: (card.querySelector(".habit-title-lifetime-num") || {}).textContent || "",
          note: (card.querySelector(".habit-en-today-note") || {}).textContent || "",
          rose: title.classList.contains("habit-title--rose-pending"),
          checked: card.querySelector(".habit-en-check-btn").classList.contains("checked"),
          prog: document.getElementById("habitEntrepreneurProgress").textContent,
          clearHidden: card.querySelector(".habit-en-clear-today-btn").hidden,
          checkedKeys: Array.from(document.querySelectorAll("#habitCategoryPanelEntrepreneur .habit-en-check-btn.checked")).map((b) => (b.closest("[data-habit-key]") || {}).getAttribute && b.closest("[data-habit-key]").getAttribute("data-habit-key"))
        };
      })()`
    );
    if (punched.life === "1" && punched.checked && !punched.rose && String(punched.prog).startsWith("1/")) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert(punched.life === "1", "累计次数未 +1: " + JSON.stringify(punched));
  assert(punched.checked && !punched.rose && !punched.clearHidden, "打卡态不对: " + JSON.stringify(punched));
  assert(String(punched.prog).startsWith("1/"), "分类进度未计入: " + JSON.stringify(punched));
  assert(String(punched.note).includes("1"), "今日次数未显示: " + punched.note);

  let saved = null;
  for (let i = 0; i < 20; i++) {
    saved = await evaluate(
      cdp,
      `new Promise((resolve) => {
        const req = indexedDB.open("exec-system-app-db");
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("kv", "readonly");
          const g = tx.objectStore("kv").get("todo-app-data-v1");
          g.onsuccess = () => {
            const raw = g.result == null ? "" : String(g.result);
            db.close();
            let st = null;
            try { st = JSON.parse(raw); } catch (e) { resolve({ parse: String(e) }); return; }
            const days = st && st.habitCheckins ? st.habitCheckins : {};
            let hit = null;
            let doneHit = 0;
            Object.keys(days).forEach((d) => {
              const day = days[d];
              if (day && day["${KEY}"]) hit = { date: d, value: day["${KEY}"] };
            });
            (st.done || []).forEach((row) => {
              if (row && row.habitMeta && row.habitMeta.key === "${KEY}") doneHit += 1;
              else if (row && String(row.text || "").indexOf("Rule of 100 Review") !== -1) doneHit += 1;
            });
            resolve({ hit, doneHit, pain: (document.querySelector('[data-habit-key="entrepreneurDailyThreeQuestions"] .habit-title-lifetime-num') || {}).textContent });
          };
          g.onerror = () => resolve({ idb: "get fail" });
        };
        req.onerror = () => resolve({ idb: "open fail" });
      })`
    );
    if (saved && saved.hit && saved.doneHit > 0) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert(saved && saved.hit && Number(saved.hit.value.times) === 1, "本机未保存打卡: " + JSON.stringify(saved));
  assert(saved.doneHit === 1, "Done 历史条数不对: " + JSON.stringify(saved));
  assert(saved.pain === beforePain, "痛点日记累计被带动: " + beforePain + " -> " + saved.pain);
  const slot = await evaluate(
    cdp,
    `(() => {
      const id = aliyunHabitRealSlotId(${JSON.stringify("2099-01-01")}, ${JSON.stringify(KEY)});
      const cloned = aliyunHabitRealCloneSlotValue({ times: 1, stamps: [1], stampAt: 1 });
      return { id, times: cloned && cloned.times };
    })()`
  );
  assert(slot.id.endsWith("|" + KEY) && slot.times === 1, "习惯同步槽不接受新 key: " + JSON.stringify(slot));
  console.log("checkin ok", JSON.stringify(saved.hit));

  await new Promise((r) => setTimeout(r, 500));
  await evaluate(
    cdp,
    `document.querySelector('[data-habit-key="${KEY}"] .habit-en-clear-today-btn').click()`
  );
  let undone = null;
  for (let i = 0; i < 20; i++) {
    undone = await evaluate(
      cdp,
      `(() => {
        const card = document.querySelector('[data-habit-key="${KEY}"]');
        return {
          life: (card.querySelector(".habit-title-lifetime-num") || {}).textContent || "",
          rose: card.querySelector(".submodule-title").classList.contains("habit-title--rose-pending"),
          checked: card.querySelector(".habit-en-check-btn").classList.contains("checked"),
          prog: document.getElementById("habitEntrepreneurProgress").textContent
        };
      })()`
    );
    if (undone.life === "0" && undone.rose && !undone.checked) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert(undone.life === "0" && undone.rose && !undone.checked, "撤销后状态不对: " + JSON.stringify(undone));
  assert(String(undone.prog).startsWith("0/"), "撤销后进度未回退: " + undone.prog);
  console.log("undo ok", undone.prog);
  console.log("shots", shots.join(", "));

  chrome.kill("SIGKILL");
  browser.close();
  cdp.close();
  server.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
