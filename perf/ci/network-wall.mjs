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

export async function installDefaultDenyWall(context) {
  const safety = {
    blocked: [],
    completedNonLoopback: 0,
    websocketBlocked: 0,
    policy: "default-deny-non-loopback"
  };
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
    websocketBlocked: safety.websocketBlocked
  };
}
