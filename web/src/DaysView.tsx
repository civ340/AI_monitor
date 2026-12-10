import { useEffect, useMemo } from "react";
import type { DaySummary, ProjectUsageSummary } from "@shared/types";
import { usePolled } from "./usePolled";
import { barGeom, daysTotals, fmtHours, niceMaxHours, shortDate, showAxisLabel, weekdayLabel } from "./logic/days";
import { fmtTokens, fmtUsd } from "./logic/format";
import { projectRows, projectTotals } from "./logic/projects";
import { fmtChange, inProgressDay, levelLabel, weekLabel, weeklyCost } from "./logic/weekly";
import { DAILY_BUDGET } from "./budget";
import { localDateKey } from "./logic/budget";

type Props = {
  days: 7 | 30;
  /** 讓上層（匯出報告）拿到最新的逐日資料 */
  onData?: (days: DaySummary[] | null) => void;
};

const POLL_MS = 60_000;

/** 近 7／30 天：堆疊柱（工作＋等待小時）＋逐日表格。只在這個分頁開著時才掛載、才輪詢。 */
export default function DaysView({ days, onData }: Props) {
  const res = usePolled<DaySummary[]>(() => `/api/summary/days?days=${days}`, POLL_MS);
  const data = res.data;
  useEffect(() => {
    onData?.(data);
  }, [data, onData]);

  const maxH = useMemo(() => (data ? niceMaxHours(data) : 1), [data]);
  const totals = useMemo(() => (data ? daysTotals(data) : null), [data]);

  if (!data) {
    return <p className="drawer-msg">{res.failed ? "讀不到逐日統計（後端沒有回應 /api/summary/days）" : "讀取中…"}</p>;
  }

  return (
    <div className="dv">
      {res.failed && <p className="drawer-msg warn">更新失敗，顯示的是上一次的資料</p>}
      <div className="dv-legend">
        <span>
          <i className="dv-work" />
          工作
        </span>
        <span>
          <i className="dv-wait" />
          等回覆
        </span>
        <small>單位：小時（多個 agent 同時工作會相加）</small>
      </div>
      <div className="dv-chart" role="img" aria-label={`近 ${days} 天每日工作與等待小時`}>
        <div className="dv-y">
          <span>{maxH}h</span>
          <span>{maxH / 2}h</span>
          <span>0</span>
        </div>
        <div className="dv-plot">
          <i className="dv-grid" style={{ bottom: "50%" }} />
          <i className="dv-grid" style={{ bottom: "100%" }} />
          <div className="dv-cols">
            {data.map((d, i) => {
              const g = barGeom(d, maxH);
              return (
                <div
                  className="dv-col"
                  key={d.date}
                  title={`${d.date}（週${weekdayLabel(d.since)}）\n工作 ${fmtHours(d.workingMs)}　等待 ${fmtHours(d.waitingMs)}\nsubagent ${d.subagents.count} 位　${fmtUsd(d.usage.costUsd)}`}
                >
                  <div className="dv-stack">
                    {g.waitPct > 0 && <span className="dv-wait" style={{ height: `${g.waitPct}%` }} />}
                    {g.workPct > 0 && <span className="dv-work" style={{ height: `${g.workPct}%` }} />}
                  </div>
                  <small className={showAxisLabel(i, data.length) ? "" : "dv-hide"}>{shortDate(d.date)}</small>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="dv-tablewrap">
        <table className="dv-table">
          <thead>
            <tr>
              <th>日期</th>
              <th>工作</th>
              <th>等待</th>
              <th>Subagent</th>
              <th>成本</th>
            </tr>
          </thead>
          <tbody>
            {[...data].reverse().map((d) => (
              <tr key={d.date}>
                <td>
                  {shortDate(d.date)}
                  <small>（{weekdayLabel(d.since)}）</small>
                </td>
                <td>{fmtHours(d.workingMs)}</td>
                <td>{fmtHours(d.waitingMs)}</td>
                <td>{d.subagents.count}</td>
                <td>{fmtUsd(d.usage.costUsd)}</td>
              </tr>
            ))}
          </tbody>
          {totals && (
            <tfoot>
              <tr>
                <th>合計（{totals.activeDays} 天有紀錄）</th>
                <th>{fmtHours(totals.workingMs)}</th>
                <th>{fmtHours(totals.waitingMs)}</th>
                <th>{totals.subCount}</th>
                <th>{fmtUsd(totals.costUsd)}</th>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {days === 30 && <WeeklyTable data={data} />}
      <ProjectTable days={days} />

      <p className="drawer-msg">
        每天結束後，工作與等待時間會封存起來，history.jsonl 輪替也不會遺失；這個功能加上之前就已經被輪替掉的日子會是空的。成本有 Claude Code 原生值（狀態列旁路）就用原生值，否則用 token 估算，只計入 monitor 觀察到的增量。
      </p>
    </div>
  );
}

/** 每週（週一～週日）成本：只在 30 天分頁顯示，新的週在上 */
function WeeklyTable({ data }: { data: DaySummary[] }) {
  // 傳進行中的那天進去：比上週時排除還沒過完的一天。過了午夜但 data 還是舊的，進行中的是 data 最後一天。
  // today 放進依賴，跨過午夜（即使輪詢失敗、data 沒變）也會重算
  const today = inProgressDay(data, localDateKey(new Date()));
  const weeks = useMemo(() => [...weeklyCost(data, DAILY_BUDGET, today)].reverse(), [data, today]);
  if (weeks.length === 0) return null;
  return (
    <div className="dv-tablewrap dv-weekly">
      <table className="dv-table">
        <thead>
          <tr>
            <th>週</th>
            <th>成本</th>
            <th title="只算有花費的日子">每日平均</th>
            <th title="以每天平均比較（不算還沒過完的今天），進行中的本週也公平">比上週</th>
            {DAILY_BUDGET !== null && <th>預算</th>}
          </tr>
        </thead>
        <tbody>
          {weeks.map((w) => (
            <tr key={w.weekStart}>
              <td>{weekLabel(w)}</td>
              <td>{fmtUsd(w.costUsd)}</td>
              <td>{fmtUsd(w.avgPerActiveDay ?? undefined)}</td>
              <td className={w.change && w.change.perDayUsd > 0 ? "dv-up" : undefined}>{fmtChange(w.change)}</td>
              {DAILY_BUDGET !== null && (
                <td className={w.level ? `dv-budget-${w.level}` : undefined}>
                  {fmtUsd(w.budgetUsd ?? undefined)}（{levelLabel(w.level)}）
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 依專案加總的成本表：哪個專案花最多 */
function ProjectTable({ days }: { days: 7 | 30 }) {
  const res = usePolled<ProjectUsageSummary>(() => `/api/summary/projects?days=${days}`, POLL_MS);
  const rows = useMemo(() => (res.data ? projectRows(res.data.projects) : null), [res.data]);
  const totals = useMemo(() => (rows && res.data ? projectTotals(rows, res.data.sessions) : null), [rows, res.data]);

  if (!rows) {
    return <p className="drawer-msg">{res.failed ? "讀不到專案統計（後端沒有回應 /api/summary/projects）" : "讀取專案統計中…"}</p>;
  }
  return (
    <div className="dv-tablewrap dv-projects">
      <table className="dv-table">
        <thead>
          <tr>
            <th>專案</th>
            <th>Session</th>
            <th>Token</th>
            <th>成本</th>
            <th>占比</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={5}>這 {days} 天還沒有觀察到用量</td>
            </tr>
          )}
          {rows.map((r) => (
            <tr key={r.key}>
              <td title={r.title}>{r.label}</td>
              <td>{r.sessions}</td>
              <td>{fmtTokens(r.tokens)}</td>
              <td>{fmtUsd(r.costUsd)}</td>
              <td>
                <span className="dv-share" style={{ width: `${Math.max(2, r.sharePct * 0.5)}px` }} aria-hidden="true" />
                {r.sharePct}%
              </td>
            </tr>
          ))}
        </tbody>
        {totals && rows.length > 1 && (
          <tfoot>
            <tr>
              <th>合計（{totals.projects} 個專案）</th>
              <th>{totals.sessions}</th>
              <th>{fmtTokens(totals.tokens)}</th>
              <th>{fmtUsd(totals.costUsd)}</th>
              <th />
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}
