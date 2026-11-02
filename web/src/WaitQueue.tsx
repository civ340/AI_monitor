import { useEffect, useState } from "react";
import type { AgentState } from "@shared/types";
import { cssVars, displayName } from "./agentStyle";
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
  if (queue.length === 0) return null;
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
            </li>
          );
        })}
      </ul>
    </section>
  );
}
