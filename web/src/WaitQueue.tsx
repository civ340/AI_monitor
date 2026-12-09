import { useEffect, useRef, useState } from "react";
import type { AgentState } from "@shared/types";
import { cssVars, displayName } from "./agentStyle";
import { openTarget, type OpenTarget } from "./api";
import { projectName } from "./logic/format";
import { fmtWaited, isLongWait, waitReasonLabel, waitingQueue } from "./logic/waitQueue";

/** 每 intervalMs 回傳目前時間，讓「已等 N 分」自己前進 */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** 「等你處理」：所有 waiting 的 agent，等最久的在最前面。沒人在等就不渲染 */
export default function WaitQueue({
  agents,
  onSelect,
  compact = false,
}: {
  agents: AgentState[];
  onSelect: (id: string) => void;
  compact?: boolean;
}) {
  const now = useNow(15_000);
  const queue = waitingQueue(agents);
  // 開資料夾／VS Code 的結果提示，幾秒後自己消失
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const msgTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(msgTimer.current), []);
  const flash = (text: string, error: boolean): void => {
    window.clearTimeout(msgTimer.current);
    setMsg({ text, error });
    msgTimer.current = window.setTimeout(() => setMsg(null), error ? 6000 : 2500);
  };
  const open = (a: AgentState, target: OpenTarget): void => {
    const what = target === "editor" ? "VS Code" : "資料夾";
    openTarget(a.id, target).then(
      () => flash(`已開啟 ${displayName(a)} 的${what}`, false),
      (err: unknown) => flash(err instanceof Error ? err.message : "開啟失敗", true),
    );
  };
  const msgEl = msg && (
    <p className={`waitq-msg${msg.error ? " waitq-msg--err" : ""}`} role="status">
      {msg.text}
    </p>
  );
  if (queue.length === 0) {
    // 回覆完最後一個人佇列就空了，開啟的結果（尤其是錯誤）還是要看得到
    return msgEl ? <section className={`waitq waitq--msgonly${compact ? " waitq--compact" : ""}`}>{msgEl}</section> : null;
  }
  return (
    <section className={`waitq${compact ? " waitq--compact" : ""}`} aria-label="等你處理">
      <h2 className="waitq-title">等你處理 · {queue.length}</h2>
      <ul>
        {queue.map((a) => {
          const long = isLongWait(a, now);
          const project = projectName(a.cwd);
          return (
            <li key={a.id}>
              <button
                type="button"
                className="waitq-item"
                style={cssVars(a)}
                data-long={long ? "1" : "0"}
                data-reason={a.waitingReason === "permission" ? "permission" : "input"}
                onClick={() => onSelect(a.id)}
                title={a.detail || undefined}
              >
                <i className="waitq-dot" aria-hidden="true" />
                <b>{displayName(a)}</b>
                {project && <span className="waitq-proj">{project}</span>}
                <span className="waitq-reason">{waitReasonLabel(a)}</span>
                <time className="waitq-time">{fmtWaited(a, now)}</time>
              </button>
              {a.cwd && (
                <span className="waitq-open">
                  <button type="button" className="waitq-act" onClick={() => open(a, "folder")} title={`開啟資料夾：${a.cwd}`} aria-label={`開啟 ${displayName(a)} 的資料夾`}>
                    📂
                  </button>
                  <button type="button" className="waitq-act" onClick={() => open(a, "editor")} title={`用 VS Code 開啟：${a.cwd}`} aria-label={`用 VS Code 開啟 ${displayName(a)} 的專案`}>
                    {"</>"}
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {msgEl}
    </section>
  );
}
