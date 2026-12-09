/**
 * 完整視圖的鍵盤快捷鍵。純函式：只判斷「這個按鍵要做什麼」，App 負責執行。
 * 有修飾鍵（Ctrl／Cmd／Alt）、長按重複、或焦點在輸入框時一律不攔，避免吃掉瀏覽器與輸入法的按鍵。
 */
export type ShortcutAction = "theme" | "scene" | "today" | "mini" | "fullscreen" | "close";

const KEYS: Record<string, ShortcutAction> = {
  t: "theme",
  s: "scene",
  d: "today",
  m: "mini",
  f: "fullscreen",
  escape: "close",
};

/** 按鈕 title 用的提示文字 */
export const SHORTCUT_HINT: Record<Exclude<ShortcutAction, "close">, string> = {
  theme: "T",
  scene: "S",
  today: "D",
  mini: "M",
  fullscreen: "F",
};

export type KeyLike = {
  /** 自動填入、部分輸入法／擴充套件送出的 keydown 可能沒有 key */
  key?: string;
  /** 別的元件已經處理過這個按鍵（例如外觀選單用 Esc 關掉自己） */
  defaultPrevented?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  target?: { tagName?: string; isContentEditable?: boolean } | null;
};

function typing(t: KeyLike["target"]): boolean {
  if (!t) return false;
  if (t.isContentEditable) return true;
  const tag = (t.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function shortcutFor(e: KeyLike): ShortcutAction | null {
  if (typeof e.key !== "string" || e.defaultPrevented) return null;
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.isComposing) return null;
  if (typing(e.target)) return null;
  return KEYS[e.key.toLowerCase()] ?? null;
}

/** 在清單中往下一個（循環）；目前值不在清單內就回第一個 */
export function nextId<T extends { id: string }>(list: readonly T[], current: string): string {
  if (list.length === 0) return current;
  const i = list.findIndex((x) => x.id === current);
  return list[(i + 1) % list.length]!.id;
}
