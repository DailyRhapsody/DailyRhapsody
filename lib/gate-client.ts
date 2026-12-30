// 浏览器内共享一次兑换。sessionStorage 只是提示；明确的门闸 403 优先。
const HINT = "dr_gate_done";
const ISSUE = "/api/gate/issue";
let pending: Promise<boolean> | undefined;
let generation = 0;
let failed = false;
let awaitingConfirmation = false;

export function gateGeneration() { return generation; }
export function currentGate() { return pending; }
export function gateFailed() { return failed; }

function nonce(): string | undefined {
  try {
    const value = document.cookie.match(/(?:^|;\s*)dr_seed=([^;]+)/)?.[1];
    if (!value) return;
    const parts = decodeURIComponent(value).split(".");
    // 浏览器按 Max-Age 清除；有效期由服务端验证，不能让快几分钟的设备时钟拒绝新种子。
    if (parts.length === 4 && /^\d+$/.test(parts[0]) && parts.every(Boolean)) return parts[1];
  } catch { /* Cookie 被禁用或编码损坏 */ }
}

async function sha256Hex(input: string): Promise<string> {
  const enc = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", enc);
  const arr = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < arr.length; i++) {
    const b = arr[i];
    s += (b < 16 ? "0" : "") + b.toString(16);
  }
  return s;
}

/**
 * 计算 PoW：找一个 counter（十进制字符串），使
 *   sha256(seedNonce + ":" + counter)
 * 的 hex 前 difficulty 位都是 0。
 */
async function solvePow(seedNonce: string, difficulty: number, signal: AbortSignal): Promise<string> {
  const prefix = "0".repeat(difficulty);
  let i = 0;
  // 设上限避免极端情况死循环（4 位 0 平均 65 536 次，给 50 万足够安全）
  while (!signal.aborted && i < 500000) {
    const counter = String(i);
    const h = await sha256Hex(seedNonce + ":" + counter);
    if (h.startsWith(prefix)) return counter;
    i++;
  }
  throw new Error("PoW timeout");
}

// 同时限制请求、响应体和 WebCrypto 等待；超时后的 digest 即使完成也不会继续提交。
export async function bounded<T>(ms: number, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new DOMException("Gate timeout", "TimeoutError"));
    }, ms);
  });
  try { return await Promise.race([task(ctrl.signal), timeout]); }
  finally { clearTimeout(timer); }
}

function exchange(url: string, body?: string) {
  return bounded(5000, async signal => {
    const response = await fetch(url, {
      method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body,
    });
    if (response.status === 429 || response.headers.has("Retry-After")) return null;
    const data = await response.json().catch(() => null);
    return { response, data };
  });
}

async function handshake(refresh: boolean): Promise<boolean> {
  if (!globalThis.crypto?.subtle) return false;
  let previous = refresh ? nonce() : undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (attempt || refresh || !nonce()) {
        const seed = await exchange("/api/gate/seed");
        if (!seed?.response.ok) return false;
      }
      const current = nonce();
      if (!current || current === previous) return false;
      previous = current;
      const info = await exchange(ISSUE);
      if (!info?.response.ok || info.data?.difficulty !== 4) return false;
      const start = performance.now();
      const counter = await bounded(15000, signal => solvePow(current, 4, signal));
      const solveMs = Math.round(performance.now() - start);
      // 另一标签页可能在求解期间换掉 Cookie，不能把旧答案交给新种子。
      if (nonce() !== current) continue;
      const result = await exchange(ISSUE, JSON.stringify({ counter, solveMs }));
      if (!result) return false;
      const { response, data } = result;
      if (response.ok) return data?.ok === true;
      if (response.status === 400 && data?.error === "校验失败") continue;
      if (response.status === 403 && ["请先打开网站页面", "请刷新页面重试"].includes(data?.error)) continue;
      return false;
    } catch {
      // 断网、超时或求解耗尽：旧 nonce 可能已被消费，下一轮必须换种子。
    }
  }
  return false;
}

function finish(ok: boolean) {
  pending = undefined;
  generation++;
  failed = !ok;
  awaitingConfirmation = ok;
  try {
    if (ok) sessionStorage.setItem(HINT, "1");
    else sessionStorage.removeItem(HINT);
  } catch { /* 隐私模式仍需通知等待者 */ }
  window.dispatchEvent(new Event(ok ? "dr-gate-ready" : "dr-gate-failed"));
  return ok;
}

// 只接受该轮签发之后发出的请求作确认，避免旧响应覆盖更新的状态。
export function confirmGate(before: number, accepted: boolean) {
  if (!awaitingConfirmation || before !== generation || pending) return;
  if (accepted) awaitingConfirmation = false;
  else finish(false);
}

export function ensureGate(reason: "mount" | "denied" | "retry", before = generation): Promise<boolean> {
  if (pending) return pending;
  if (reason === "mount") {
    try { if (sessionStorage.getItem(HINT) === "1") return Promise.resolve(true); } catch {}
    if (!nonce()) return Promise.resolve(false);
  }
  if (reason !== "retry") {
    if (failed) return Promise.resolve(false);
    if (before !== generation) return Promise.resolve(true);
    // ready 会触发列表重新加载；浏览器拒收 Cookie 时切断 ready → 403 → ready 循环。
    if (awaitingConfirmation) return Promise.resolve(reason === "mount" || finish(false));
  }
  pending = handshake(reason === "retry").catch(() => false).then(finish);
  return pending;
}