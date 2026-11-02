import { useCallback, useMemo, useState } from "react";
import type { DaySummary, HistoryEvent, TodaySummary } from "@shared/types";
import DaysView from "./DaysView";
import { DAILY_BUDGET } from "./budget";
import { buildReport, reportFilename } from "./logic/report";
import { startOfToday, usePolled, type Polled } from "./usePolled";
import { axisTicks, buildTimelines, type Seg } from "./logic/timeline";
import { fmtDuration, projectName } from "./logic/format";

type Props = {
  summary: Polled<TodaySummary>;
  onClose: () => void;
};

const POLL_MS = 30_000;

type Tab = "today" | "d7" | "d30";
const TABS: { id: Tab; label: string }[] = [
  { id: "today", label: "今日" },
  { id: "d7", label: "近 7 天" },
  { id: "d30", label: "近 30 天" },
];

/** 複製文字：優先用 Clipboard API（需 secure context，localhost 可），失敗退回隱藏 textarea + execCommand */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 退回舊法
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

const STATE_COLOR: Record<Seg["state"], string> = {
  working: "#4bb8a9",
  waiting: "#ffb020",
  idle: "#d8ccc2",
  error: "#e0564b",
};
const STATE_LABEL: Record<Seg["state"], string> = {
  working: "工作",
  waiting: "等回覆",
  idle: "閒置",
  error: "錯誤",
};

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * 今日時間軸抽屜。只在開啟時掛載，所以 history 只有開著的時候才會每 30 秒輪詢；
 * summary 由 App 持續輪詢（白板也要用），這裡直接吃。
 */
export default function Timeline({ summary, onClose }: Props) {
  const [tab, setTab] = useState<Tab>("today");
  const [daysData, setDaysData] = useState<DaySummary[] | null>(null);
  const [copied, setCopied] = useState(false);
  const onDays = useCallback((d: DaySummary[] | null) => setDaysData(d), []);

  // 歷史分頁的報告要含逐日統計；資料還沒載入（或失敗）就先不給匯出，免得少了那一段
  const canExport = !!summary.data && (tab === "today" || daysData !== null);
  const exportTitle = (verb: string, fmt: string): string => {
    if (!summary.data) return "今日統計尚未載入";
    if (tab !== "today" && daysData === null) return `逐日統計載入完成後才能${verb}報告`;
    return `${verb}${tab === "today" ? "今日" : tab === "d7" ? "今日＋近 7 天" : "今日＋近 30 天"}報告${fmt}`;
  };
  const makeReport =(): string | null =>
    summary.data
      ? buildReport({ summary: summary.data, budget: DAILY_BUDGET, days: tab === "today" ? undefined : (daysData ?? undefined) })
      : null;
  const copyReport = async (): Promise<void> => {
    const md = makeReport();
    if (md === null) return;
    if (await copyText(md)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };
  const downloadReport = (): void => {
    const md = makeReport();
    if (md === null || !summary.data) return;
    const url = URL.createObjectURL(new Blob([md], { type: "text/markdown;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = reportFilename(summary.data);
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const history = usePolled<HistoryEvent[]>(
    () => `/api/history?since=${startOfToday()}`,
    POLL_MS,
    tab === "today",
  );

  const since = summary.data?.since ?? startOfToday();
  // data 每次輪詢都是新物件，now 也跟著那次更新走，不要在 render 時亂跳
  const now = useMemo(() => Date.now(), [history.data, summary.data]);
  const rows = useMemo(
    () => (history.data ? buildTimelines(history.data, since, now) : []),
    [history.data, since, now],
  );
  const ticks = useMemo(() => axisTicks(since, now), [since, now]);
  const span = Math.max(1, now - since);
  const pct = (ts: number): number => ((ts - since) / span) * 100;

  const agents = (summary.data?.agents ?? []).filter((a) => a.kind === "resident");
  const ranked = [...agents].sort((a, b) => b.workingMs - a.workingMs);
  const maxWork = Math.max(1, ...ranked.map((a) => a.workingMs));
  const sub = summary.data?.subagents;
  const types = sub ? Object.entries(sub.byType ?? {}).sort((a, b) => b[1].count - a[1].count) : [];

  return (
    <section className="drawer" aria-label="今日時間軸">
      <div className="drawer-head">
        <h2>{tab === "today" ? "今日時間軸" : "歷史統計"}</h2>
        <div className="drawer-tabs" role="tablist">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => {
                setTab(t.id);
                setDaysData(null); // 舊分頁的逐日資料不能拿來匯出
              }}>
              {t.label}
            </button>
          ))}
        </div>
        <div className="legend" style={tab === "today" ? undefined : { visibility: "hidden" }}>
          {(Object.keys(STATE_COLOR) as Seg["state"][]).map((k) => (
            <span key={k}>
              <i style={{ background: STATE_COLOR[k] }} />
              {STATE_LABEL[k]}
            </span>
          ))}
        </div>
        <button className="drawer-btn" onClick={() => void copyReport()} disabled={!canExport} title={exportTitle("複製", "（Markdown）")}>
          {copied ? "已複製" : "複製 Markdown"}
        </button>
        <button className="drawer-btn" onClick={downloadReport} disabled={!canExport} title={exportTitle("下載", "（.md）")}>
          下載 .md
        </button>
        <button className="drawer-close" onClick={onClose} aria-label="關閉時間軸">
          ✕
        </button>
      </div>

      {tab !== "today" && <DaysView key={tab} days={tab === "d7" ? 7 : 30} onData={onDays} />}
      {tab === "today" && (
        <>
      {history.failed && !history.data && <p className="drawer-msg">讀不到時間軸（後端沒有回應 /api/history）</p>}
      {history.loading && <p className="drawer-msg">讀取中…</p>}
      {history.failed && history.data && <p className="drawer-msg warn">更新失敗，顯示的是上一次的資料</p>}
      {history.data && rows.length === 0 && <p className="drawer-msg">今天還沒有常駐 agent 的紀錄</p>}

      {rows.length > 0 && (
        <div className="tl">
          <div className="tl-axis">
            {ticks.map((t) => (
              <span key={t} style={{ left: `${pct(t)}%` }}>
                {hhmm(t)}
              </span>
            ))}
          </div>
          {rows.map((r) => (
            <div className="tl-row" key={r.id}>
              <div className="tl-label" title={r.cwd ?? r.name}>
                <b>{projectName(r.cwd) || r.name}</b>
                <small>{r.name}</small>
              </div>
              <div className="tl-track">
                {ticks.map((t) => (
                  <i className="tl-grid" key={t} style={{ left: `${pct(t)}%` }} />
                ))}
                {r.segs.map((s) => (
                  <span
                    key={`${s.start}-${s.state}`}
                    className="tl-seg"
                    style={{
                      left: `${pct(s.start)}%`,
                      width: `${Math.max(0.2, pct(s.end) - pct(s.start))}%`,
                      background: STATE_COLOR[s.state],
                    }}
                    title={`${STATE_LABEL[s.state]} ${hhmm(s.start)}–${hhmm(s.end)}（${fmtDuration(s.end - s.start)}）`}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="drawer-cols">
        <div>
          <h3>今日工作時間排行</h3>
          {summary.failed && !summary.data && <p className="drawer-msg">讀不到今日統計</p>}
          {summary.data && ranked.length === 0 && <p className="drawer-msg">還沒有資料</p>}
          {ranked.map((a) => (
            <div className="rank" key={a.id}>
              <span className="rank-name" title={a.cwd ?? a.name}>
                {projectName(a.cwd) || a.name}
              </span>
              <span className="rank-bar">
                <span style={{ width: `${(a.workingMs / maxWork) * 100}%` }} />
              </span>
              <span className="rank-val">
                {fmtDuration(a.workingMs)}
                {a.waitingMs > 60_000 && <small> · 等 {fmtDuration(a.waitingMs)}</small>}
              </span>
            </div>
          ))}
        </div>
        <div>
          <h3>臨時同事（subagent）</h3>
          {summary.data && sub ? (
            <>
              <p className="sub-total">
                今天派出 <b>{sub.count}</b> 位，累計 {fmtDuration(sub.totalMs)}
              </p>
              <div className="chips">
                {types.length === 0 && <span className="drawer-msg">沒有</span>}
                {types.map(([name, v]) => (
                  <span className="chip" key={name} title={`累計 ${fmtDuration(v.totalMs)}`}>
                    {name} ×{v.count}
                  </span>
                ))}
              </div>
            </>
          ) : (
            summary.failed && <p className="drawer-msg">讀不到今日統計</p>
          )}
        </div>
      </div>
        </>
      )}
    </section>
  );
}
