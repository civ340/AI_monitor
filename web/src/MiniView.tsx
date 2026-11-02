import { useRef } from "react";
import type { AgentState, TodaySummary } from "@shared/types";
import { cssVars, displayName } from "./agentStyle";
import { fmtUsd, projectName } from "./logic/format";
import { stateLabel } from "./logic/stateLabel";
import { budgetLevel, todayUsage } from "./logic/budget";
import { DAILY_BUDGET } from "./budget";
import WaitQueue from "./WaitQueue";

const CONN_LABEL = { live: "已連線", connecting: "連線中…", lost: "連線中斷" } as Record<string, string>;

/** 迷你模式：沒有 3D 場景，只有清單。給螢幕角落的小視窗常駐用 */
export default function MiniView({
  agents,
  connection,
  summary,
  onSelect,
  theme,
  onTheme,
  soundOn,
  onToggleSound,
  audioReady,
  onUnlockAudio,
}: {
  agents: AgentState[];
  connection: string;
  summary: TodaySummary | null;
  onSelect: (id: string) => void;
  theme: string;
  onTheme: () => void;
  soundOn: boolean;
  onToggleSound: () => void;
  audioReady: boolean;
  onUnlockAudio: () => void;
}) {
  // 聲音開著但這個視窗的 AudioContext 還鎖著：按鈕只解鎖這個視窗，不切換全域靜音。
  // pointerdown／keydown 本身就會解鎖 AudioContext，所以要在「按下當下」記住是不是鎖著的，click 才不會誤判成要靜音
  const lockedAtPress = useRef(false);
  const locked = soundOn && !audioReady;
  const markPress = (): void => {
    lockedAtPress.current = locked;
  };
  const onSoundClick = (): void => {
    const wasLocked = lockedAtPress.current || locked;
    lockedAtPress.current = false;
    if (wasLocked) onUnlockAudio();
    else onToggleSound();
  };
  const cost = todayUsage(summary)?.costUsd;
  const level = budgetLevel(cost, DAILY_BUDGET);
  const residents = agents.filter((a) => a.kind === "resident");
  const shown = residents.length > 0 ? residents : agents;
  return (
    <main className="mini">
      <header className="mini-head">
        <span className={`conn conn--${connection}`}>{CONN_LABEL[connection] ?? connection}</span>
        <span className="mini-cost" data-level={level} title="今日花費（有 Claude Code 原生值就用原生值，否則用 token 估算）">
          {fmtUsd(cost)}
          {DAILY_BUDGET != null && ` / ${fmtUsd(DAILY_BUDGET)}`}
        </span>
        <button
          type="button"
          className="mini-btn"
          onPointerDown={markPress}
          onKeyDown={markPress}
          onClick={onSoundClick}
          aria-pressed={soundOn && !locked}
          title={
            locked
              ? "提示音已開，但這個視窗的聲音還被瀏覽器鎖住（點一下解鎖並試聽；不會改變靜音設定）"
              : soundOn
                ? "提示音開（點一下會讓所有視窗靜音）"
                : "提示音關（點一下開啟，所有視窗都會開）"
          }
        >
          {locked ? "🔈 點我解鎖" : soundOn ? "🔊" : "🔇"}
        </button>
        <button type="button" className="mini-btn" onClick={onTheme} title={`目前主題：${theme}，點一下換`}>
          🎨
        </button>
        <a className="mini-btn" href="/" title="回到完整辦公室">
          ⤢ 完整
        </a>
      </header>

      <WaitQueue agents={agents} onSelect={onSelect} compact />

      {shown.length === 0 ? (
        <p className="mini-empty">{connection === "live" ? "目前沒有 agent" : "等待連線…"}</p>
      ) : (
        <ul className="mini-list">
          {shown.map((a) => {
            const project = projectName(a.cwd);
            return (
              <li key={a.id}>
                <button
                  type="button"
                  className="mini-row"
                  style={cssVars(a)}
                  data-state={a.state}
                  onClick={() => onSelect(a.id)}
                >
                  <i className="waitq-dot" aria-hidden="true" />
                  <b>{displayName(a)}</b>
                  {project && <span className="waitq-proj">{project}</span>}
                  <span className="mini-state">{stateLabel(a)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
