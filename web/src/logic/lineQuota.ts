import type { LineStatus } from "@shared/types";

/** 標題列 LINE 額度標籤要顯示什麼；null＝不顯示（沒設定 LINE、或還沒拿到狀態） */
export type LineBadge = { text: string; title: string; level: "ok" | "low" | "out" };

export function lineBadge(st: LineStatus | null): LineBadge | null {
  if (!st || !st.enabled) return null;
  const q = st.quota;
  if (!q) return { text: "💬 LINE", title: "LINE 推播已啟用；本月額度還沒查到", level: "ok" };
  if (q.limit === null || q.remaining === null) {
    return { text: "💬 LINE", title: `LINE 推播已啟用；本月已送 ${q.used} 則（方案無上限）`, level: "ok" };
  }
  const base = `LINE 本月額度 ${q.limit} 則，已用 ${q.used}、剩 ${q.remaining}`;
  if (st.gate === "none") return { text: "💬 LINE 額度用完", title: `${base}；推播暫停到下個月`, level: "out" };
  if (st.gate === "budget") {
    return { text: `💬 LINE 剩 ${q.remaining}`, title: `${base}；剩 ${st.reserve} 則以內，只送超過預算的通知`, level: "low" };
  }
  return { text: `💬 LINE 剩 ${q.remaining}`, title: base, level: "ok" };
}
