import { bounded, confirmGate, currentGate, ensureGate, gateGeneration } from "./gate-client";

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

// 取消单个请求不应中断其他组件共享的握手。
function waitForGate(task: Promise<boolean>, signal?: AbortSignal | null) {
  if (!signal) return task;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<boolean>((resolve, reject) => {
    const abort = () => reject(abortError(signal));
    signal.addEventListener("abort", abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function rawFetch(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  const userSignal = init.signal;
  if (userSignal) {
    if (userSignal.aborted) {
      ctrl.abort();
    } else {
      userSignal.addEventListener("abort", () => ctrl.abort(), { once: true });
    }
  }

  try {
    return await fetch(input, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isProtectedApi(input: RequestInfo | URL): boolean {
  if (typeof window === "undefined") return false;
  const url = new URL(input instanceof Request ? input.url : input, window.location.href);
  return url.origin === window.location.origin && /^\/api\/(diaries|moments|profile|chat|reference|persona|analytics\/visitor-map)(\/|$)/.test(url.pathname);
}

// 只识别 proxy 在业务处理前拒绝的响应，不能把封禁、来源校验或权限错误当作缺 Cookie。
async function missingGate(response: Response): Promise<boolean> {
  if (response.status !== 403 || response.headers.has("Retry-After")) return false;
  try {
    const body = await bounded(1500, () => response.clone().json());
    return body.error?.startsWith("请先打开网站页面，等待安全校验完成") === true;
  } catch { return false; }
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 30_000
): Promise<Response> {
  const request = input instanceof Request ? input : undefined;
  const signal = init.signal ?? request?.signal;
  const options = { credentials: request?.credentials ?? "same-origin", ...init, signal };
  const protectedApi = options.credentials !== "omit" && isProtectedApi(input);
  const method = (init.method ?? request?.method ?? "GET").toUpperCase();
  const active = currentGate();
  if (protectedApi && active && method !== "GET") await waitForGate(active, signal);
  const before = gateGeneration();
  const res = await rawFetch(input, options, timeoutMs);
  if (!protectedApi) return res;
  if (res.ok) confirmGate(before, true);
  if (!(await missingGate(res))) return res;
  if (signal?.aborted) throw abortError(signal);
  const recovery = ensureGate("denied", before);
  // 写请求只为下次操作恢复握手，本次原样返回。GET 补拉一次，保留冷缓存预算。
  if (method !== "GET" || !(await waitForGate(recovery, signal))) return res;
  const issued = gateGeneration();
  const retry = await rawFetch(input, options, timeoutMs);
  if (retry.ok || await missingGate(retry)) confirmGate(issued, retry.ok);
  return retry;
}