/** 休閒電腦螢幕上的小遊戲：純 canvas 繪圖，畫面完全由時間 t 決定（沒有狀態） */

/** 0..1 的三角波：來回彈的球、來回走的東西用 */
export function tri(x: number): number {
  const m = ((x % 2) + 2) % 2;
  return m < 1 ? m : 2 - m;
}

/** 確定性的偽亂數（同一個 n 永遠同一個值） */
export function rnd(n: number): number {
  const v = Math.sin(n * 12.9898) * 43758.5453;
  return v - Math.floor(v);
}

export const GAME_W = 192;
export const GAME_H = 112;

/** 乒乓：球在場內彈，兩邊的板子追著球 */
export function drawPong(ctx: CanvasRenderingContext2D, t: number): void {
  ctx.fillStyle = "#0f1a2e";
  ctx.fillRect(0, 0, GAME_W, GAME_H);
  ctx.fillStyle = "#2c3e62";
  for (let y = 4; y < GAME_H; y += 12) ctx.fillRect(GAME_W / 2 - 1, y, 2, 6);
  const bx = 14 + tri(t * 0.9) * (GAME_W - 34);
  const by = 8 + tri(t * 0.63 + 0.3) * (GAME_H - 22);
  const clamp = (v: number): number => Math.max(14, Math.min(GAME_H - 14, v));
  ctx.fillStyle = "#7fd3ff";
  ctx.fillRect(6, clamp(by + Math.sin(t * 3.1) * 9) - 13, 6, 26);
  ctx.fillStyle = "#ff8fa3";
  ctx.fillRect(GAME_W - 12, clamp(by + Math.cos(t * 2.7) * 11) - 13, 6, 26);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(bx, by, 7, 7);
  ctx.font = "700 16px monospace";
  ctx.textAlign = "center";
  ctx.fillStyle = "#c9d6f0";
  ctx.fillText(String(Math.floor(t / 7) % 10), GAME_W / 2 - 22, 18);
  ctx.fillText(String(Math.floor(t / 9) % 10), GAME_W / 2 + 22, 18);
}

/** 跑酷：地面上的障礙往左捲，小人定時跳過 */
export function drawRunner(ctx: CanvasRenderingContext2D, t: number): void {
  const ground = GAME_H - 22;
  ctx.fillStyle = "#1d2b53";
  ctx.fillRect(0, 0, GAME_W, GAME_H);
  ctx.fillStyle = "#3b4f86";
  for (let i = 0; i < 3; i++) {
    const cx = GAME_W - ((t * 12 + i * 70) % (GAME_W + 40)) + 10;
    ctx.fillRect(cx, 14 + i * 9, 26, 6);
  }
  ctx.fillStyle = "#3a9d5d";
  ctx.fillRect(0, ground, GAME_W, GAME_H - ground);
  ctx.fillStyle = "#ff6b6b";
  for (let i = 0; i < 3; i++) {
    const ox = GAME_W - ((t * 72 + i * 80) % (GAME_W + 40)) + 20;
    ctx.fillRect(ox, ground - 14, 10, 14);
  }
  const ph = (t * 1.5) % 1;
  const jump = ph < 0.45 ? Math.sin((ph / 0.45) * Math.PI) * 32 : 0;
  ctx.fillStyle = "#ffd166";
  ctx.fillRect(34, ground - 18 - jump, 13, 18);
  ctx.fillStyle = "#1d2b53";
  ctx.fillRect(42, ground - 14 - jump, 3, 3);
  ctx.font = "700 13px monospace";
  ctx.textAlign = "right";
  ctx.fillStyle = "#ffffff";
  ctx.fillText(String(Math.floor(t * 10) % 100000).padStart(5, "0"), GAME_W - 8, 16);
}

/** 方塊：一格格往下掉、底下慢慢堆高，堆滿就清掉重來 */
export function drawBlocks(ctx: CanvasRenderingContext2D, t: number): void {
  const cell = 11;
  const cols = 9;
  const rows = 9;
  const ox = (GAME_W - cols * cell) / 2;
  const oy = (GAME_H - rows * cell) / 2;
  const colors = ["#ff6b6b", "#ffd166", "#06d6a0", "#4cc9f0", "#b388ff"];
  ctx.fillStyle = "#24123a";
  ctx.fillRect(0, 0, GAME_W, GAME_H);
  ctx.fillStyle = "#3a2357";
  ctx.fillRect(ox - 3, oy - 3, cols * cell + 6, rows * cell + 6);
  ctx.fillStyle = "#140a22";
  ctx.fillRect(ox, oy, cols * cell, rows * cell);
  const CYCLE = 14;
  const round = Math.floor(t / CYCLE);
  const prog = (t % CYCLE) / CYCLE;
  for (let c = 0; c < cols; c++) {
    const h = Math.floor(rnd(c * 7.1 + round * 3.3) * 5 * prog + prog * 1.5);
    for (let r = 0; r < h; r++) {
      ctx.fillStyle = colors[Math.floor(rnd(c * 13 + r * 5 + round) * colors.length)]!;
      ctx.fillRect(ox + c * cell + 1, oy + (rows - 1 - r) * cell + 1, cell - 2, cell - 2);
    }
  }
  const drop = Math.floor(t / 1.3);
  const fc = Math.floor(rnd(drop * 1.7) * (cols - 1));
  const fy = ((t % 1.3) / 1.3) * (rows - 3);
  ctx.fillStyle = colors[drop % colors.length]!;
  for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
    ctx.fillRect(ox + (fc + dx) * cell + 1, oy + Math.floor(fy + dy) * cell + 1, cell - 2, cell - 2);
  }
}

export const GAMES = [drawPong, drawRunner, drawBlocks];
export const GAME_COUNT = GAMES.length;

/** 沒人玩：待機畫面（只畫一次） */
export function drawStandby(ctx: CanvasRenderingContext2D, kind: number): void {
  ctx.fillStyle = "#11131c";
  ctx.fillRect(0, 0, GAME_W, GAME_H);
  ctx.fillStyle = ["#7fd3ff", "#ffd166", "#b388ff"][kind % 3]!;
  ctx.font = "800 22px monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("PRESS START", GAME_W / 2, GAME_H / 2 - 6);
  ctx.font = "600 12px monospace";
  ctx.fillStyle = "#5b6178";
  ctx.fillText(["PONG", "RUNNER", "BLOCKS"][kind % 3]!, GAME_W / 2, GAME_H / 2 + 18);
  ctx.textBaseline = "alphabetic";
}
