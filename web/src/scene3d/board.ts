/** 白板：今日 token 與成本（CanvasTexture），自帶支架 */
import * as THREE from "three";
import { fmtTokens, fmtUsd } from "../logic/format";
import { budgetLevel } from "../logic/budget";
import { makeCanvas, toTexture, UI_FONT } from "./canvas";

/** 白板內容。error＝讀不到今日摘要；loading＝還沒回來 */
export type BoardData =
  | { state: "loading" | "error" }
  | {
      state: "ok";
      input: number;
      output: number;
      cacheRead: number;
      cacheCreation: number;
      costUsd: number;
      /** 每日預算（美元）；undefined＝沒設，不顯示也不變色 */
      budgetUsd?: number;
    };

/** 白板：CanvasTexture 畫今日 token 與成本，draw() 可重複呼叫 */
/** standHeight：白板中心離地多高（白板自己的座標單位），支架從板子下緣一路撐到地面 */
export function buildBoard(standHeight: number): {
  group: THREE.Group;
  draw: (d: BoardData) => void;
  setDim: (level: number) => void;
  dispose: () => void;
} {
  const group = new THREE.Group();
  const W = 768;
  const H = 440;
  const [canvas, ctx] = makeCanvas(W, H);
  const tex = toTexture(canvas);

  const frameMat = new THREE.MeshStandardMaterial({ color: 0xb9a89c, roughness: 0.5, metalness: 0.3 });
  const faceMat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.85,
    // 夜裡房間暗，白板還是要看得清楚：自發光吃同一張貼圖
    emissive: new THREE.Color(0xffffff),
    emissiveMap: tex,
    emissiveIntensity: 0.28,
  });
  const frame = new THREE.Mesh(new THREE.BoxGeometry(3.6, 2.2, 0.1), frameMat);
  frame.castShadow = true;
  group.add(frame);
  const face = new THREE.Mesh(new THREE.PlaneGeometry(3.4, 2.0), faceMat);
  face.position.z = 0.06;
  group.add(face);
  const tray = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.07, 0.16), frameMat);
  tray.position.set(0, -1.14, 0.1);
  group.add(tray);
  // 支架：兩根腳從板子下緣撐到地面，底下加橫向腳座才站得穩
  const legLen = standHeight - 1.1;
  for (const x of [-1.45, 1.45]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.1, legLen, 0.1), frameMat);
    leg.position.set(x, -1.1 - legLen / 2, -0.02);
    leg.castShadow = true;
    group.add(leg);
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.06, 0.9), frameMat);
    foot.position.set(x, -standHeight + 0.03, -0.02);
    foot.castShadow = true;
    group.add(foot);
  }

  function draw(d: BoardData): void {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#fffdf8";
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.fillStyle = "#ff8a6b";
    ctx.font = `700 46px ${UI_FONT}`;
    ctx.fillText("今日用量", 40, 76);
    // 接在標題實際寬度後面：字型 fallback 不同時標題寬度會變，寫死座標會疊字
    const titleEnd = 40 + ctx.measureText("今日用量").width;
    ctx.fillStyle = "#b9a89c";
    ctx.font = `600 24px ${UI_FONT}`;
    ctx.fillText("原生值優先", titleEnd + 14, 74);
    ctx.fillStyle = "#e8d9cc";
    ctx.fillRect(40, 96, W - 80, 4);

    if (d.state !== "ok") {
      ctx.fillStyle = "#8a756a";
      ctx.font = `700 48px ${UI_FONT}`;
      ctx.textAlign = "center";
      ctx.fillText(d.state === "loading" ? "讀取中…" : "讀不到", W / 2, 260);
    } else {
      const total = d.input + d.output + d.cacheRead + d.cacheCreation;
      ctx.fillStyle = "#4a3b34";
      ctx.font = `700 120px ${UI_FONT}`;
      ctx.fillText(fmtTokens(total), 40, 220);
      const w = ctx.measureText(fmtTokens(total)).width;
      ctx.fillStyle = "#8a756a";
      ctx.font = `600 34px ${UI_FONT}`;
      ctx.fillText("tokens", 56 + w, 220);

      const lvl = budgetLevel(d.costUsd, d.budgetUsd ?? null);
      ctx.fillStyle = lvl === "over" ? "#d8453a" : lvl === "warn" ? "#f08a24" : "#2f9c8a";
      ctx.font = `700 64px ${UI_FONT}`;
      ctx.fillText(fmtUsd(d.costUsd), 40, 304);
      let costEnd = 40 + ctx.measureText(fmtUsd(d.costUsd)).width;
      if (d.budgetUsd !== undefined) {
        const suffix = ` / $${Number.isInteger(d.budgetUsd) ? d.budgetUsd : d.budgetUsd.toFixed(2)}`;
        ctx.font = `600 36px ${UI_FONT}`;
        ctx.fillText(suffix, costEnd, 304);
        costEnd += ctx.measureText(suffix).width;
      }
      ctx.fillStyle = "#8a756a";
      ctx.font = `600 28px ${UI_FONT}`;
      ctx.fillText("成本", costEnd + 16, 302);

      const rows: [string, number, string][] = [
        ["輸入", d.input, "#ff8a6b"],
        ["輸出", d.output, "#4bb8a9"],
        ["快取讀", d.cacheRead, "#7aa7ff"],
        ["快取寫", d.cacheCreation, "#c79bff"],
      ];
      rows.forEach(([label, n, color], i) => {
        const x = 40 + i * 176;
        ctx.fillStyle = color;
        ctx.fillRect(x, 340, 150, 8);
        ctx.fillStyle = "#8a756a";
        ctx.font = `600 24px ${UI_FONT}`;
        ctx.fillText(label, x, 380);
        ctx.fillStyle = "#4a3b34";
        ctx.font = `700 34px ${UI_FONT}`;
        ctx.fillText(fmtTokens(n), x, 418);
      });
    }
    tex.needsUpdate = true;
  }
  draw({ state: "loading" });

  return {
    group,
    draw,
    // 夜班有吊燈照著，自發光不用那麼強；降一半字還是看得清楚
    setDim: (level) => {
      faceMat.emissiveIntensity = 0.28 * (1 - 0.55 * level);
    },
    dispose() {
      frame.geometry.dispose();
      face.geometry.dispose();
      tray.geometry.dispose();
      frameMat.dispose();
      faceMat.dispose();
      tex.dispose();
    },
  };
}
