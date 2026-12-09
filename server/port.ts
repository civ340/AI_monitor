/**
 * collector 服務的 port。預設 4321；別的程式占用時可用環境變數 AIM_PORT 換（例：AIM_PORT=4322 npm start）。
 * openCwd 的 Host／Origin 白名單、vite dev proxy 都跟著這個值走，不用另外改。
 *
 * 設了但不合法（非整數、< 1024、> 65535）直接丟錯：默默退回 4321 會讓人以為換成功了。
 */
export const DEFAULT_PORT = 4321;
export const PORT_ENV = "AIM_PORT";

export function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;
  const s = raw.trim();
  const n = /^\d{1,5}$/.test(s) ? Number(s) : NaN;
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new Error(`${PORT_ENV} 必須是 1024–65535 的整數（目前是 "${s.slice(0, 20)}"）`);
  }
  return n;
}
