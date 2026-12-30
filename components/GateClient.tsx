"use client";

import { useEffect, useState } from "react";
import { ensureGate, gateFailed } from "../lib/gate-client";

export function GateClient() {
  const [failed, setFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    const update = () => {
      setFailed(gateFailed());
      setRetrying(false);
    };
    window.addEventListener("dr-gate-ready", update);
    window.addEventListener("dr-gate-failed", update);
    // 受保护请求可能早于根组件挂载，补读已结束的结果。
    void ensureGate("mount").then(update);
    return () => {
      window.removeEventListener("dr-gate-ready", update);
      window.removeEventListener("dr-gate-failed", update);
    };
  }, []);

  if (!failed) return null;
  return (
    <div role="status" className="fixed bottom-5 left-1/2 z-[500] flex -translate-x-1/2 items-center gap-3 whitespace-nowrap rounded-full bg-zinc-900 px-4 py-2 text-sm text-white shadow dark:bg-zinc-100 dark:text-zinc-900">
      安全校验未完成
      <button type="button" disabled={retrying} className="cursor-pointer underline disabled:opacity-50"
        onClick={() => {
          setRetrying(true);
          void ensureGate("retry");
        }}>
        {retrying ? "校验中…" : "重试"}
      </button>
    </div>
  );
}
