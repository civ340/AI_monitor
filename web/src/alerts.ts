import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentState } from "@shared/types";
import { STALL_MS } from "@shared/stall";
import { useAgentStore } from "./useAgentStream";
import { displayName } from "./agentStyle";
import { alertsForChange, titleWithCount, waitingCount, type AlertKind } from "./logic/notify";
import { fmtUsd, projectName } from "./logic/format";
import { contextPercent } from "./logic/context";
import { localDateKey, parseBudgetAlert, shouldAlertBudget, type BudgetAlertRecord } from "./logic/budget";
import { DAILY_BUDGET } from "./budget";
import { WAIT_REMIND_MS, remindersDue } from "./logic/waitQueue";
import {
  CLAIM_CONFIRM_MS,
  CLAIM_MAX_RECHECKS,
  CLAIM_PREFIX,
  CLAIM_RECHECK_MS,
  CLAIM_TTL_MS,
  WIN_HEARTBEAT_MS,
  WIN_PREFIX,
  alertKey,
  budgetKey,
  channelsFor,
  claimConfirmed,
  claimDecision,
  claimDelayMs,
  claimStorageKey,
  expiredClaimKeys,
  expiredWinKeys,
  flagFromStorage,
  othersVisible,
  parseClaim,
  shouldDropOwnClaim,
  winStorageKey,
  type Channel,
  type ClaimRecord,
} from "./logic/alertClaim";

/**
 * 「等你回覆」的提醒：桌面通知、提示音、分頁標題計數。
 * 觸發判斷在 logic/notify.ts（純函式），這裡只負責接瀏覽器 API。
 */

/** 檢查「等太久」的頻率 */
const REMIND_TICK_MS = 20_000;
const KEY_NOTIFY = "aim.notify";
const KEY_SOUND = "aim.sound";
/** 上次預算通知的 { date: 本地日期 YYYY-MM-DD, cost }（JSON）；key 名沿用舊版，舊值是純日期 */
const KEY_BUDGET_DATE = "aim.budgetAlertDate";
/** localStorage 存不了時的後備，避免每次輪詢都重響 */
let memBudgetAlert: BudgetAlertRecord | null = null;

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    // 隱私模式等情況存不了，當作這次工作階段有效即可
  }
}

const hasNotification = typeof Notification !== "undefined";

// ---------- 提示音（Web Audio 合成，不用外部音檔）----------
let audio: AudioContext | null = null;

function ctx(): AudioContext | null {
  try {
    if (!audio) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      audio = new Ctor();
    }
    if (audio.state === "suspended") void audio.resume();
    return audio;
  } catch {
    return null;
  }
}

function beep(c: AudioContext, freq: number, at: number, dur: number, type: OscillatorType, peak: number): void {
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  // 短促的包絡：避免爆音
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(gain).connect(c.destination);
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

/** permission／reminder＝兩聲上揚的急促提示；input＝一聲柔和的叮 */
export function playChime(kind: AlertKind, delaySec = 0): void {
  const c = ctx();
  if (!c) return;
  const t = c.currentTime + 0.01 + delaySec;
  if (kind === "permission" || kind === "reminder") {
    beep(c, 880, t, 0.14, "triangle", 0.22);
    beep(c, 1175, t + 0.16, 0.22, "triangle", 0.22);
  } else if (kind === "context" || kind === "budget" || kind === "stalled") {
    // 比 input 更低、兩聲下行的短音：提醒但不急迫
    beep(c, 523, t, 0.16, "sine", 0.16);
    beep(c, 392, t + 0.18, 0.3, "sine", 0.16);
  } else {
    beep(c, 660, t, 0.35, "sine", 0.16);
  }
}

function notifyDesktop(agent: AgentState, kind: AlertKind): void {
  const who = displayName(agent);
  const project = projectName(agent.cwd);
  let title: string;
  let body: string;
  if (kind === "context") {
    title = `${who} 的 context 快滿了`;
    body = [project, `已用 ${contextPercent(agent)}%`].filter(Boolean).join(" · ");
  } else if (kind === "stalled") {
    title = `${who} 好像卡住了`;
    body = [project, `超過 ${Math.round(STALL_MS / 60_000)} 分鐘沒有動靜，回去看看吧`].filter(Boolean).join(" · ");
  } else if (kind === "reminder") {
    const mins = Math.round(WAIT_REMIND_MS / 60_000);
    title = `${who} 已經等你 ${mins} 分鐘了`;
    body = [project, agent.waitingReason === "permission" ? "等你核准" : "等你回覆"].filter(Boolean).join(" · ");
  } else {
    title = kind === "permission" ? `${who} 需要你核准權限` : `${who} 在等你下一步`;
    body = [project, agent.detail].filter(Boolean).join(" · ") || "回去看看吧";
  }
  const suffix = kind === "context" ? "-ctx" : kind === "reminder" ? "-remind" : kind === "stalled" ? "-stall" : "";
  showNotification(title, body, `aim-${agent.id}${suffix}`);
}

function showNotification(title: string, body: string, tag: string): void {
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    // 某些環境（例如部分行動瀏覽器）不允許 new Notification
  }
}

export type AlertControls = {
  /** 這個瀏覽器有沒有 Notification API */
  supported: boolean;
  permission: NotificationPermission | "unsupported";
  notifyOn: boolean;
  soundOn: boolean;
  /** 第一次點會跳出權限詢問；之後是開關 */
  toggleNotify: () => void;
  toggleSound: () => void;
  /** 這個視窗的 AudioContext 能不能出聲（聲音開著但這裡是 false ＝ 需要點一下解鎖） */
  audioReady: boolean;
  /** 只解鎖這個視窗的聲音並響一聲確認，不動全域開關 */
  unlockAudio: () => void;
};

// ---------- 多視窗：逐則認領（規則見 logic/alertClaim.ts）----------
const WINDOW_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

function readPermission(): NotificationPermission | "unsupported" {
  return hasNotification ? Notification.permission : "unsupported";
}

/** AudioContext 能不能出聲：suspended 時試著 resume（沒有使用者手勢的視窗會一直 suspended） */
async function audioRunning(): Promise<boolean> {
  const c = ctx();
  if (!c) return false;
  if (c.state === "running") return true;
  await Promise.race([c.resume().catch(() => undefined), sleep(150)]);
  return (c.state as AudioContextState) === "running";
}

/** 這個視窗寫了、還沒 done 的認領（pagehide 時清掉，免得別的視窗白等） */
const pendingClaims = new Set<string>();

/**
 * 認領 key:channel。成功才該輸出（輸出後呼叫 markClaimDone）。沒有 localStorage 無法協調，每個視窗各自輸出。
 * 別人剛認領還沒 done → 隔一會兒重讀；done 就放棄；太久沒 done 就接手（一樣寫入→讀回確認）。
 */
async function claim(key: string, channel: Channel): Promise<boolean> {
  const sk = claimStorageKey(key, channel);
  try {
    for (let i = 0; i <= CLAIM_MAX_RECHECKS; i++) {
      const now = Date.now();
      const d = claimDecision(parseClaim(localStorage.getItem(sk)), now, WINDOW_ID);
      if (d === "skip") return false;
      if (d === "wait") {
        // 加一點亂數，兩個視窗同時重試時才不會又撞在一起
        await sleep(CLAIM_RECHECK_MS + Math.random() * 400);
        continue;
      }
      localStorage.setItem(sk, JSON.stringify({ by: WINDOW_ID, ts: now } satisfies ClaimRecord));
      pendingClaims.add(sk);
      await sleep(CLAIM_CONFIRM_MS);
      const ok = claimConfirmed(parseClaim(localStorage.getItem(sk)), WINDOW_ID);
      if (!ok) pendingClaims.delete(sk);
      // 讀回不是自己就放棄：對方是後寫的贏家。不回迴圈重搶 —— 模擬顯示那樣會在同行程（正常情況）多出重複提醒
      return ok;
    }
    return false;
  } catch {
    return true;
  }
}

/** 輸出完成：標 done，讓其他視窗不會當成認領者死了而接手 */
function markClaimDone(key: string, channel: Channel): void {
  const sk = claimStorageKey(key, channel);
  pendingClaims.delete(sk);
  try {
    if (parseClaim(localStorage.getItem(sk))?.by !== WINDOW_ID) return;
    localStorage.setItem(sk, JSON.stringify({ by: WINDOW_ID, ts: Date.now(), done: true } satisfies ClaimRecord));
  } catch {
    // 沒有 localStorage 就沒有協調
  }
}

function readEntries(prefix: string): { key: string; raw: string | null }[] {
  const entries: { key: string; raw: string | null }[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix)) entries.push({ key: k, raw: localStorage.getItem(k) });
    }
  } catch {
    // 沒有 localStorage 就沒東西
  }
  return entries;
}

/** 登記這個視窗現在看不看得到（可見性變化 + 心跳） */
function publishVisibility(): void {
  try {
    localStorage.setItem(winStorageKey(WINDOW_ID), JSON.stringify({ visible: !document.hidden, ts: Date.now() }));
  } catch {
    // 存不了就當沒有別的視窗
  }
}

/** 視窗關閉：移除自己的可見性登記與未完成的認領 */
function onPageHide(): void {
  try {
    localStorage.removeItem(winStorageKey(WINDOW_ID));
    for (const sk of pendingClaims) {
      if (shouldDropOwnClaim(parseClaim(localStorage.getItem(sk)), WINDOW_ID)) localStorage.removeItem(sk);
    }
    pendingClaims.clear();
  } catch {
    // 忽略
  }
}

function pruneClaims(): void {
  try {
    const now = Date.now();
    for (const k of expiredClaimKeys(readEntries(CLAIM_PREFIX), now)) localStorage.removeItem(k);
    for (const k of expiredWinKeys(readEntries(WIN_PREFIX), now)) localStorage.removeItem(k);
  } catch {
    // 沒有 localStorage 就沒東西要清
  }
}

/**
 * 送出一則提示：聲音與桌面通知各自認領。這個視窗做不到的管道（靜音、AudioContext 被擋、
 * 通知沒授權）不認領，留給別的視窗。回傳這個視窗有沒有實際送出任何管道。
 */
async function deliver(
  key: string,
  flags: { soundOn: boolean; notifyOn: boolean },
  act: { sound: () => void; notify: () => void },
): Promise<boolean> {
  const running = flags.soundOn ? await audioRunning() : false;
  const channels = channelsFor({
    soundOn: flags.soundOn,
    audioRunning: running,
    notifyOn: flags.notifyOn,
    permission: readPermission(), // 呼叫當下才讀，不快取
  });
  if (channels.length === 0) return false;
  // 只有另一個視窗正看得到時才讓位給它；全部都在背景就不用多等
  const delay = claimDelayMs(document.hidden, othersVisible(readEntries(WIN_PREFIX), WINDOW_ID, Date.now()));
  if (delay > 0) await sleep(delay);
  const won = await Promise.all(channels.map((ch) => claim(key, ch)));
  let sent = false;
  channels.forEach((ch, i) => {
    if (!won[i]) return;
    try {
      act[ch]();
    } finally {
      markClaimDone(key, ch);
    }
    sent = true;
  });
  return sent;
}

/**
 * 掛在 App 最外層一次。直接訂閱 store 而不是看 render 後的 agents 陣列：
 * 兩次推播被 React 合併成一次 render 時，中間的轉換會被吃掉。
 * 所有視窗都照常追蹤狀態，送出前逐則認領，所以兩個視窗（主頁 + 迷你）同一件事只會出一次。
 * 分頁標題計數每個視窗都更新。
 */
export function useAlerts(agents: AgentState[], costUsd?: number): AlertControls {
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(readPermission);
  const [notifyOn, setNotifyOn] = useState(() => readFlag(KEY_NOTIFY, true));
  const [soundOn, setSoundOn] = useState(() => readFlag(KEY_SOUND, true));
  const [audioReady, setAudioReady] = useState(false);

  // 訂閱只做一次，設定走 ref
  const live = useRef({ permission, notifyOn, soundOn });
  live.current = { permission, notifyOn, soundOn };

  // 另一個視窗改了聲音／通知開關就跟著變；權限在回到前景時重讀；任何使用者手勢都順便解鎖 AudioContext
  useEffect(() => {
    const c = ctx();
    const syncAudio = (): void => setAudioReady(c?.state === "running");
    syncAudio();
    c?.addEventListener("statechange", syncAudio);
    pruneClaims();
    publishVisibility();
    const prune = window.setInterval(pruneClaims, CLAIM_TTL_MS);
    const beat = window.setInterval(publishVisibility, WIN_HEARTBEAT_MS);
    const onStorage = (e: StorageEvent): void => {
      const s = flagFromStorage(e, KEY_SOUND, true);
      if (s !== undefined) setSoundOn(s);
      const n = flagFromStorage(e, KEY_NOTIFY, true);
      if (n !== undefined) setNotifyOn(n);
    };
    const refreshPermission = (): void => setPermission(readPermission());
    const unlock = (): void => {
      void audioRunning();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", refreshPermission);
    document.addEventListener("visibilitychange", refreshPermission);
    document.addEventListener("visibilitychange", publishVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", publishVisibility);
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    return () => {
      window.clearInterval(prune);
      window.clearInterval(beat);
      document.removeEventListener("visibilitychange", publishVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", publishVisibility);
      onPageHide();
      c?.removeEventListener("statechange", syncAudio);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", refreshPermission);
      document.removeEventListener("visibilitychange", refreshPermission);
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, []);

  useEffect(() => {
    return useAgentStore.subscribe((state, prev) => {
      // 第一份 snapshot（含斷線重連後的第一份）只同步狀態，不是轉換 —— 判斷在 alertsForChange
      let chimes = 0;
      for (const { agent, kind } of alertsForChange(prev, state)) {
        // 同一次變動的多個提示音錯開 0.6 秒，避免疊在一起
        const delay = 0.6 * chimes++;
        void deliver(alertKey(kind as Exclude<AlertKind, "budget">, agent), live.current, {
          sound: () => playChime(kind, delay),
          notify: () => notifyDesktop(agent, kind),
        });
      }
    });
  }, []);

  // 等太久再提醒一次：每回合（agent id + stateSince）最多一次。
  // 載入後第一份 snapshot（含斷線重連）時已超時的回合不提醒，避免每次重新整理就連環響
  useEffect(() => {
    let handled = new Set<string>();
    let syncSeen = -1;
    const tick = (): void => {
      const st = useAgentStore.getState();
      if (!st.hydrated) return;
      const baseline = st.silentSync !== syncSeen;
      syncSeen = st.silentSync;
      const r = remindersDue(Object.values(st.agents), Date.now(), handled, baseline);
      handled = r.handled;
      let chimes = 0;
      for (const agent of r.due) {
        const delay = 0.6 * chimes++;
        void deliver(alertKey("reminder", agent), live.current, {
          sound: () => playChime("reminder", delay),
          notify: () => notifyDesktop(agent, "reminder"),
        });
      }
    };
    tick();
    const timer = window.setInterval(tick, REMIND_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  // 今日成本超過預算：一天最多通知一次。載入時已超標也算（日期 key 擋重複）。
  // 去重紀錄（日期＋花費）照舊，但「誰來送」走認領，兩個視窗不會都響；實際送出後才寫紀錄
  const budgetBusy = useRef(false);
  useEffect(() => {
    if (budgetBusy.current) return;
    const today = localDateKey(new Date());
    let last: BudgetAlertRecord | null = memBudgetAlert;
    try {
      last = parseBudgetAlert(localStorage.getItem(KEY_BUDGET_DATE)) ?? memBudgetAlert;
    } catch {
      // 讀不到就用記憶體裡的紀錄
    }
    if (!shouldAlertBudget(costUsd, DAILY_BUDGET, last, today)) return;
    const record: BudgetAlertRecord = { date: today, cost: costUsd as number };
    budgetBusy.current = true;
    void deliver(
      budgetKey(today),
      { soundOn, notifyOn },
      {
        sound: () => playChime("budget"),
        notify: () =>
          showNotification(
            "今日花費超過預算了",
            `${fmtUsd(costUsd)} / ${fmtUsd(DAILY_BUDGET ?? undefined)}`,
            "aim-budget",
          ),
      },
    )
      .then((sent) => {
        // 沒有任何管道送出（靜音、沒授權、或被別的視窗認領）就不消耗額度；別的視窗送出時會寫紀錄
        if (!sent) return;
        memBudgetAlert = record;
        try {
          localStorage.setItem(KEY_BUDGET_DATE, JSON.stringify(record));
        } catch {
          // 存不了就靠 memBudgetAlert，至少這個分頁內不會重響
        }
      })
      .finally(() => {
        budgetBusy.current = false;
      });
  }, [costUsd, notifyOn, soundOn, permission]);

  const toggleNotify = useCallback(() => {
    if (!hasNotification) return;
    if (live.current.permission === "default") {
      // 一定要在使用者點擊裡才請求權限，所以只放在這個按鈕
      void Notification.requestPermission().then((p) => {
        setPermission(p);
        if (p === "granted") {
          setNotifyOn(true);
          writeFlag(KEY_NOTIFY, true);
        }
      });
      return;
    }
    if (live.current.permission !== "granted") return;
    const next = !live.current.notifyOn;
    writeFlag(KEY_NOTIFY, next);
    setNotifyOn(next);
  }, []);

  const toggleSound = useCallback(() => {
    // 副作用不能放進 setState 的 updater（StrictMode 會執行兩次），所以從 ref 讀現值
    const next = !live.current.soundOn;
    writeFlag(KEY_SOUND, next);
    setSoundOn(next);
    // 開啟時順便響一聲：既確認有聲音，也在使用者手勢內解鎖 AudioContext
    if (next) playChime("input");
  }, []);

  const unlockAudio = useCallback(() => {
    // 只解鎖這個視窗（使用者手勢內）並響一聲確認，不動 aim.sound
    playChime("input");
  }, []);

  // 分頁不在前景時，標題前面加等待數
  const baseTitle = useRef(document.title);
  const [hidden, setHidden] = useState(document.hidden);
  useEffect(() => {
    const on = (): void => setHidden(document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  const waiting = waitingCount(agents);
  useEffect(() => {
    document.title = titleWithCount(baseTitle.current, waiting, hidden);
  }, [waiting, hidden]);

  return { supported: hasNotification, permission, notifyOn, soundOn, toggleNotify, toggleSound, audioReady, unlockAudio };
}
