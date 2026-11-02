import { useEffect, useMemo } from "react";
import type { DaySummary } from "@shared/types";
import { usePolled } from "./usePolled";
import { barGeom, daysTotals, fmtHours, niceMaxHours, shortDate, showAxisLabel, weekdayLabel } from "./logic/days";
import { fmtUsd } from "./logic/format";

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
      <p className="drawer-msg">
        歷史只保留到 history.jsonl 與其 .1 備份（5 MB 輪替），太久以前的日子可能是空的。成本有 Claude Code 原生值（狀態列旁路）就用原生值，否則用 token 估算，只計入 monitor 觀察到的增量。
      </p>
    </div>
  );
}
