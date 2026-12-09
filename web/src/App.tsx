import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AnimatePresence } from "motion/react";
import type { AgentState, LineStatus, TodaySummary } from "@shared/types";
import { connectAgentStream, useAgentList, useAgentStore } from "./useAgentStream";
import MiniView from "./MiniView";
import AppearanceMenu from "./AppearanceMenu";
import SceneBoundary from "./SceneBoundary";
import { KEY_SCENE, readScene, SCENES, validScene, type SceneId } from "./sceneList";
import WaitQueue from "./WaitQueue";
import TaskPanel from "./TaskPanel";
import Timeline from "./Timeline";
import { todayUsage } from "./logic/budget";
import { lineBadge } from "./logic/lineQuota";
import { nextId, SHORTCUT_HINT, shortcutFor } from "./logic/shortcuts";
import { useAlerts } from "./alerts";
import { usePolled } from "./usePolled";

// three.js 很大，只有完整視圖才載入；迷你模式（?mini）不會抓這個 chunk
const Office3D = lazy(() => import("./Office3D"));

/** ?mini 進入迷你模式。網址在頁面生命週期內不會變，所以當常數 */
const MINI = new URLSearchParams(window.location.search).has("mini");

const THEMES = [
  { id: "day", label: "☀️ 白天" },
  { id: "night", label: "🌙 夜班" },
  { id: "mint", label: "🌿 薄荷" },
] as const;

const KEY_THEME = "aim.theme";

function validTheme(v: string | null): string | null {
  return THEMES.some((t) => t.id === v) ? v : null;
}

function readTheme(): string {
  try {
    return validTheme(localStorage.getItem(KEY_THEME)) ?? "day";
  } catch {
    return "day";
  }
}

export default function App() {
  const agents = useAgentList();
  const connection = useAgentStore((s) => s.connection);
  const overflow = useAgentStore((s) => s.overflow);
  const [theme, setThemeState] = useState<string>(readTheme);
  const setTheme = (id: string): void => {
    setThemeState(id);
    try {
      localStorage.setItem(KEY_THEME, id);
    } catch {
      // 存不了就只在這個視窗有效
    }
  };
  const [sceneId, setSceneState] = useState<SceneId>(readScene);
  const setScene = (id: string): void => {
    const s = validScene(id);
    if (!s) return;
    setSceneState(s);
    try {
      localStorage.setItem(KEY_SCENE, s);
    } catch {
      // 存不了就只在這個視窗有效
    }
  };
  const [openId, setOpenId] = useState<string | null>(null);
  const [showTimeline, setShowTimeline] = useState(false);
  // 全螢幕對象是整個 shell（不只 3D 區）：等待佇列、細節面板、時間軸抽屜在全螢幕下才看得到
  const shellRef = useRef<HTMLElement>(null);
  const [isFull, setIsFull] = useState(false);
  const canFull = typeof document !== "undefined" && document.fullscreenEnabled;
  useEffect(() => {
    const on = (): void => setIsFull(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);
  const toggleFull = (): void => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void shellRef.current?.requestFullscreen().catch(() => undefined);
  };
  // 今日摘要常駐輪詢：白板每天都要看，時間軸抽屜也吃同一份
  const summary = usePolled<TodaySummary>(() => "/api/summary/today", 30_000);
  // 後端 15 分鐘才查一次額度，這裡 5 分鐘拿一次就夠
  const line = lineBadge(usePolled<LineStatus>(() => "/api/line/status", 5 * 60_000).data);
  const alerts = useAlerts(agents, todayUsage(summary.data)?.costUsd);

  useEffect(() => connectAgentStream(), []);
  // 另一個視窗改了主題就跟著換
  useEffect(() => {
    const on = (e: StorageEvent): void => {
      if (e.key === KEY_SCENE) {
        const s = validScene(e.newValue);
        if (s) setSceneState(s);
        return;
      }
      if (e.key !== KEY_THEME) return;
      const t = validTheme(e.newValue);
      if (t) setThemeState(t);
    };
    window.addEventListener("storage", on);
    return () => window.removeEventListener("storage", on);
  }, []);
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const openMini = (): void => {
    window.open("/?mini", "aim-mini", "width=360,height=520");
  };

  // 鍵盤快捷鍵（只在完整視圖）。動作走 ref，listener 只掛一次
  const keyActions = useRef({ theme, sceneId, openId, showTimeline, setTheme, setScene, toggleFull, openMini });
  keyActions.current = { theme, sceneId, openId, showTimeline, setTheme, setScene, toggleFull, openMini };
  useEffect(() => {
    if (MINI) return;
    const onKey = (e: KeyboardEvent): void => {
      const action = shortcutFor({
        key: e.key,
        defaultPrevented: e.defaultPrevented,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        repeat: e.repeat,
        isComposing: e.isComposing,
        target: e.target as HTMLElement | null,
      });
      if (!action) return;
      const k = keyActions.current;
      switch (action) {
        case "theme":
          k.setTheme(nextId(THEMES, k.theme));
          break;
        case "scene":
          k.setScene(nextId(SCENES, k.sceneId));
          break;
        case "today":
          setShowTimeline((v) => !v);
          break;
        case "mini":
          k.openMini();
          break;
        case "fullscreen":
          if (!document.fullscreenEnabled) return;
          k.toggleFull();
          break;
        case "close":
          // 細節面板自己處理 Esc；沒開面板時才關時間軸
          if (k.openId === null && k.showTimeline) setShowTimeline(false);
          return;
      }
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const open = agents.find((a) => a.id === openId) ?? null;
  const childrenOf = (id: string): AgentState[] => agents.filter((a) => a.parent === id);

  const panel = (
    <AnimatePresence>
      {open && (
        <TaskPanel
          agent={open}
          subAgents={childrenOf(open.id)}
          onClose={() => setOpenId(null)}
        />
      )}
    </AnimatePresence>
  );

  if (MINI) {
    const cycleTheme = (): void => {
      const i = THEMES.findIndex((t) => t.id === theme);
      setTheme(THEMES[(i + 1) % THEMES.length]!.id);
    };
    return (
      <>
        <MiniView
          agents={agents}
          connection={connection}
          summary={summary.data}
          onSelect={setOpenId}
          theme={theme}
          onTheme={cycleTheme}
          soundOn={alerts.soundOn}
          onToggleSound={alerts.toggleSound}
          audioReady={alerts.audioReady}
          onUnlockAudio={alerts.unlockAudio}
        />
        {panel}
      </>
    );
  }

  return (
    <main className="shell" ref={shellRef}>
      <header>
        <div>
          <h1>AI Agent 辦公室</h1>
          <p className="sub">
            {agents.length > 0
              ? `${agents.length} 位同事在線上 · 點角色看細節 · 拖曳可以轉視角`
              : "目前沒有偵測到 agent"}
          </p>
        </div>
        <div className="head-right">
          <span className={`conn conn--${connection}`}>
            {connection === "live" ? "已連線" : connection === "connecting" ? "連線中…" : "連線中斷"}
          </span>
          <div className="toolgroup" role="group" aria-label="提醒">
            {alerts.supported && (
              <button
                className="tool"
                onClick={alerts.toggleNotify}
                disabled={alerts.permission === "denied"}
                aria-pressed={alerts.permission === "granted" && alerts.notifyOn}
                title={
                  alerts.permission === "denied"
                    ? "瀏覽器已封鎖通知，請到網站設定開啟"
                    : "agent 等你回覆時跳出桌面通知"
                }
              >
                {alerts.permission === "denied"
                  ? "🔕 通知已封鎖"
                  : alerts.permission === "default"
                    ? "🔔 開啟通知"
                    : alerts.notifyOn
                      ? "🔔 通知"
                      : "🔕 通知"}
              </button>
            )}
            <button className="tool" onClick={alerts.toggleSound} aria-pressed={alerts.soundOn} title="等你回覆時的提示音">
              {alerts.soundOn ? "🔊 聲音" : "🔇 靜音"}
            </button>
            {line && (
              <span className={`tool line-badge line-badge--${line.level}`} title={line.title}>
                {line.text}
              </span>
            )}
          </div>
          <div className="toolgroup" role="group" aria-label="檢視">
            <button className="tool" onClick={() => setShowTimeline((v) => !v)} aria-pressed={showTimeline} title={`今日時間軸與 7 日統計（${SHORTCUT_HINT.today}）`}>
              🕒 今日
            </button>
            <button
              className="tool"
              onClick={openMini}
              title={`開一個沒有 3D 場景的小視窗，放在螢幕角落（${SHORTCUT_HINT.mini}）`}
            >
              🗗 迷你
            </button>
            {canFull && (
              <button className="tool" onClick={toggleFull} aria-pressed={isFull} title={isFull ? "離開全螢幕（Esc）" : `全螢幕：連瀏覽器分頁列也藏起來（${SHORTCUT_HINT.fullscreen}）`}>
                {isFull ? "✕ 離開全螢幕" : "⛶ 全螢幕"}
              </button>
            )}
          </div>
          <AppearanceMenu themes={THEMES} theme={theme} onTheme={setTheme} scenes={SCENES} scene={sceneId} onScene={setScene} />
        </div>
      </header>

      <WaitQueue agents={agents} onSelect={setOpenId} />

      <div className="stage">
        <SceneBoundary>
          <Suspense fallback={<p className="empty">載入 3D 場景…</p>}>
            <Office3D
              agents={agents}
              theme={theme}
              sceneId={sceneId}
              onSelect={setOpenId}
              selectedId={openId}
              summary={summary.data}
              summaryFailed={summary.failed}
            />
          </Suspense>
        </SceneBoundary>

        {agents.length === 0 && (
          <p className="empty">
            {connection === "live"
              ? "辦公室空無一人 —— 開一個 Claude Code 或跑個 Codex 任務就會有人進來"
              : "等待連線…"}
          </p>
        )}

        {overflow > 0 && <p className="overflow">還有 {overflow} 位在加班</p>}
      </div>

      {showTimeline && <Timeline summary={summary} onClose={() => setShowTimeline(false)} />}

      {panel}
    </main>
  );
}
