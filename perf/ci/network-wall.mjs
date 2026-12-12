/**
 * 体检的网络墙。不读业务数据。
 * 默认拒绝一切非回环请求，包括未知云主机、WebSocket。
 * 这层不看页面里的 __PERF_CI_ISOLATED。标志失效时，正式云仍然写不出去。
 */

export function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function assertLoopbackTarget(rawUrl, allowRemote) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new Error("体检目标不是合法 URL");
  }
  if (!isLoopbackHost(parsed.hostname) && !allowRemote) {
    throw new Error(
      "拒绝非回环目标 " +
        parsed.hostname +
        "。默认只打开 http://127.0.0.1:8765/ 。不要把体检指到正式站。"
    );
  }
  return parsed;
}

const API_METHODS = ["fetch", "get", "post", "put", "patch", "delete", "head"];
const lockedApiContexts = new WeakSet();

export function noteFinishedRequest(safety, rawUrl) {
  let host = "";
  try {
    host = new URL(String(rawUrl || "")).hostname;
  } catch (_e) {
    return false;
  }
  if (isLoopbackHost(host)) return false;
  safety.completedNonLoopback += 1;
  return true;
}

function apiUrlOf(urlOrOptions) {
  if (typeof urlOrOptions === "string") return urlOrOptions;
  if (urlOrOptions && typeof urlOrOptions.url === "string") return urlOrOptions.url;
  return "";
}

/** page.request 不走 context.route。非回环直接拒绝，回环也不跟随重定向。 */
export function lockApiRequestContext(requestContext, safety) {
  if (!requestContext || lockedApiContexts.has(requestContext)) return;
  for (let i = 0; i < API_METHODS.length; i++) {
    const name = API_METHODS[i];
    const original = requestContext[name];
    if (typeof original !== "function") continue;
    requestContext[name] = function (urlOrOptions, options) {
      const raw = apiUrlOf(urlOrOptions);
      let host = "";
      try {
        host = new URL(raw, "http://127.0.0.1").hostname;
      } catch (_e) {}
      if (!isLoopbackHost(host)) {
        safety.apiRequestRefused = (safety.apiRequestRefused || 0) + 1;
        safety.blocked.push({ method: "API:" + name, host, path: "" });
        return Promise.reject(new Error("拒绝非回环 APIRequestContext " + raw));
      }
      if (typeof urlOrOptions === "string" || urlOrOptions == null) {
        const opts = Object.assign({}, options || {}, { maxRedirects: 0 });
        return original.call(requestContext, urlOrOptions, opts);
      }
      const body = Object.assign({}, urlOrOptions, { maxRedirects: 0 });
      return original.call(requestContext, body);
    };
  }
  lockedApiContexts.add(requestContext);
}

export async function installDefaultDenyWall(context) {
  const safety = {
    blocked: [],
    completedNonLoopback: 0,
    apiRequestRefused: 0,
    websocketBlocked: 0,
    policy: "default-deny-non-loopback"
  };
  context.on("requestfinished", (request) => {
    noteFinishedRequest(safety, request.url());
  });
  lockApiRequestContext(context.request, safety);
  context.on("page", (page) => {
    try {
      lockApiRequestContext(page.request, safety);
    } catch (_e) {}
  });
  await context.route("**/*", (route) => {
    let host = "";
    try {
      host = new URL(route.request().url()).hostname;
    } catch (_e) {}
    if (!isLoopbackHost(host)) {
      safety.blocked.push({
        method: route.request().method(),
        host,
        path: (() => {
          try {
            return new URL(route.request().url()).pathname.slice(0, 80);
          } catch (_e) {
            return "";
          }
        })()
      });
      return route.abort();
    }
    return route.continue();
  });
  if (typeof context.routeWebSocket === "function") {
    await context.routeWebSocket(/.*/, (ws) => {
      safety.websocketBlocked += 1;
      try {
        ws.close();
      } catch (_e) {}
    });
  }
  return safety;
}

export function summarizeWall(safety) {
  const hosts = Array.from(new Set((safety.blocked || []).map((x) => x.host).filter(Boolean)));
  return {
    policy: safety.policy,
    blockedCount: safety.blocked.length,
    blockedHosts: hosts.slice(0, 12),
    completedNonLoopback: safety.completedNonLoopback,
    apiRequestRefused: safety.apiRequestRefused || 0,
    websocketBlocked: safety.websocketBlocked
  };
}
