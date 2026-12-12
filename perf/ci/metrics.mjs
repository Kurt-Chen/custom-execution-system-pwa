/**
 * 性能体检的纯函数。不读业务数据、不访问网络。
 * 黄金基准 golden-v1 不在这里被改写。
 */

/** 当前仍在使用的习惯键。探针只调用查询，不打卡。 */
export const CURRENT_HABIT_PROBE_KEYS = [
  "earlyWake",
  "mauiHabit",
  "tabata",
  "coldShower",
  "weightAndBodyFat",
  "drinkWater",
  "dailyAtLeastOnePhoto",
  "fiveSecondRule"
];

/**
 * 视口模拟，不是真机。报告里必须带 kind，避免把模拟结果写成设备实测。
 */
export const SIMULATED_VIEWPORTS = [
  { id: "desktop-wide", width: 1440, height: 900, kind: "viewport-simulation" },
  { id: "desktop-narrow", width: 1100, height: 800, kind: "viewport-simulation" },
  { id: "tablet", width: 768, height: 1024, kind: "viewport-simulation" },
  { id: "phone", width: 390, height: 844, kind: "viewport-simulation" }
];

/**
 * 只统计真正过网络的字节。
 * transferSize 为 0 表示缓存命中；不能再用 encodedBodySize 顶上，
 * 否则烟花重放会把已缓存的约 2.3MB 算成新下载（Issue #539 的计数错误）。
 */
export function resourceNetworkBytes(entry) {
  const n = Number(entry && entry.transferSize);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

export function median(values) {
  const nums = (values || []).filter((n) => typeof n === "number" && !Number.isNaN(n)).slice().sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  if (nums.length % 2) return nums[mid];
  return Math.round(((nums[mid - 1] + nums[mid]) / 2) * 10) / 10;
}

export function spread(values) {
  const nums = (values || []).filter((n) => typeof n === "number" && !Number.isNaN(n));
  if (!nums.length) return null;
  return {
    min: Math.min(...nums),
    max: Math.max(...nums),
    median: median(nums),
    n: nums.length
  };
}

export function sumNetworkBytes(entries) {
  let sum = 0;
  const list = Array.isArray(entries) ? entries : [];
  for (let i = 0; i < list.length; i++) sum += resourceNetworkBytes(list[i]);
  return sum;
}

export function hostnameOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch (_e) {
    return "";
  }
}

export function isAliyunHost(url) {
  const host = hostnameOf(url);
  return (
    host === "aliyuncs.com" ||
    host.endsWith(".aliyuncs.com") ||
    host === "aliyun.com" ||
    host.endsWith(".aliyun.com") ||
    host === "alicdn.com" ||
    host.endsWith(".alicdn.com") ||
    host === "fcapp.run" ||
    host.endsWith(".fcapp.run")
  );
}

/** 正式业务云：阿里云与 Firebase。GitHub Pages 静态资源不算。 */
export function isProductionCloudHost(url) {
  if (isAliyunHost(url)) return true;
  const host = hostnameOf(url);
  return (
    host.endsWith(".firebaseio.com") ||
    host.endsWith(".firebasedatabase.app") ||
    host === "firestore.googleapis.com" ||
    host === "identitytoolkit.googleapis.com" ||
    host === "securetoken.googleapis.com"
  );
}

/**
 * 宽松关键字计数（旧体检用过）。只作诊断，不再单独当作「阿里云请求数」。
 * 「sync」「rooms」会命中无关 URL。
 */
export function isLooseSyncUrl(url) {
  return /aliyun|oss|fc\.|execute-api|sync|rooms/i.test(String(url || ""));
}

/**
 * 正式站缓存名随版本前进是预期行为。
 * 黄金基准仍锁定 v20261104m，不把「版本不同」当成性能警告。
 */
export function classifyCacheAdvance(current, expectedGolden) {
  if (!current || !expectedGolden || current === expectedGolden) return null;
  return {
    kind: "cache_advance",
    severity: "info",
    metric: "cacheName",
    current,
    expected: expectedGolden,
    message: `线上缓存 ${current} 已新于黄金基准 ${expectedGolden}。黄金基准保持只读，此差异不计入退化。`
  };
}

const SENSITIVE_KEY = /password|token|secret|room|email|doneLen|notes|authorization|cookie/i;

export function stripSensitive(value, depth) {
  const d = depth || 0;
  if (d > 6 || value == null) return value;
  if (Array.isArray(value)) return value.map((x) => stripSensitive(x, d + 1));
  if (typeof value !== "object") return value;
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (SENSITIVE_KEY.test(k)) continue;
    out[k] = stripSensitive(value[k], d + 1);
  }
  return out;
}

/** 写入仓库的历史只留指标，不留业务正文。 */
export function publicMeasured(measured) {
  if (!measured || typeof measured !== "object") return {};
  const allow = [
    "boot",
    "scenarioA",
    "scenarioB",
    "scenarioC",
    "scenarioD",
    "habit",
    "forge",
    "memory",
    "cacheName",
    "viewports",
    "safety",
    "pageWeight",
    "serviceWorker",
    "interaction",
    "synthetic",
    "scale",
    "fireworksNetwork",
    "fireworksCold",
    "fireworksAssetBytes"
  ];
  const out = {};
  for (let i = 0; i < allow.length; i++) {
    const k = allow[i];
    if (measured[k] != null) out[k] = stripSensitive(measured[k]);
  }
  return out;
}
