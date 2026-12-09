/** 角色頭上的特效（狀態圖示、context 能量條、冒煙）、subagent 連線、地上的專案牌 */
import * as THREE from "three";
import { makeCanvas, roundRect, toTexture, UI_FONT } from "./canvas";

/** 能量條滿格寬度 */
export const BAR_W = 0.8;
export const LINK_SEGS = 20;

/** 頭上圖示的貼圖快取：每種只畫一次，整個房間共用 */
export class IconCache {
  private map = new Map<string, THREE.CanvasTexture>();

  get(kind: string): THREE.CanvasTexture {
    let t = this.map.get(kind);
    if (!t) {
      t = toTexture(drawIcon(kind));
      this.map.set(kind, t);
    }
    return t;
  }

  dispose(): void {
    for (const t of this.map.values()) t.dispose();
    this.map.clear();
  }
}

export function drawIcon(kind: string): HTMLCanvasElement {
  const S = 128;
  const [c, ctx] = makeCanvas(S, S);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if (kind === "permission") {
    // 醒目的紅橘圓章＋白色驚嘆號
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(64, 64, 58, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ff5a3c";
    ctx.beginPath();
    ctx.arc(64, 64, 50, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = `700 88px ${UI_FONT}`;
    ctx.fillText("!", 64, 70);
  } else if (kind === "input") {
    // 溫和的藍色對話泡泡＋三個點
    ctx.fillStyle = "#fff";
    roundRect(ctx, 8, 14, 112, 76, 30);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(34, 84);
    ctx.lineTo(28, 118);
    ctx.lineTo(62, 88);
    ctx.fill();
    ctx.strokeStyle = "#5aa9ff";
    ctx.lineWidth = 6;
    roundRect(ctx, 10, 16, 108, 72, 28);
    ctx.stroke();
    ctx.fillStyle = "#5aa9ff";
    for (const x of [38, 64, 90]) {
      ctx.beginPath();
      ctx.arc(x, 52, 8, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (kind === "error") {
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(64, 64, 58, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#c63d3d";
    ctx.beginPath();
    ctx.arc(64, 64, 50, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 12;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(44, 44);
    ctx.lineTo(84, 84);
    ctx.moveTo(84, 44);
    ctx.lineTo(44, 84);
    ctx.stroke();
  } else if (kind === "stalled") {
    // 黃色標牌＋zzz
    ctx.fillStyle = "#fff";
    roundRect(ctx, 4, 24, 120, 80, 28);
    ctx.fill();
    ctx.fillStyle = "#ffc83d";
    roundRect(ctx, 10, 30, 108, 68, 24);
    ctx.fill();
    ctx.fillStyle = "#6b4a12";
    ctx.font = `700 52px ${UI_FONT}`;
    ctx.fillText("zzz…", 64, 66);
  } else {
    // puff：柔邊灰煙團
    const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 60);
    g.addColorStop(0, "rgba(90,84,96,0.95)");
    g.addColorStop(1, "rgba(90,84,96,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  }
  return c;
}

/** 頭上特效：狀態圖示、context 能量條、冒煙。全是 sprite，永遠面向鏡頭 */
export function buildFx(icons: IconCache): {
  group: THREE.Group;
  icon: THREE.Sprite;
  iconMat: THREE.SpriteMaterial;
  iconKind: string;
  barBg: THREE.Sprite;
  barFill: THREE.Sprite;
  puffs: THREE.Sprite[];
  mats: THREE.SpriteMaterial[];
} {
  const group = new THREE.Group();
  const mats: THREE.SpriteMaterial[] = [];
  const mk = (opts: THREE.SpriteMaterialParameters): THREE.SpriteMaterial => {
    const m = new THREE.SpriteMaterial({ transparent: true, depthWrite: false, fog: false, ...opts });
    mats.push(m);
    return m;
  };

  const iconMat = mk({ depthTest: false });
  const icon = new THREE.Sprite(iconMat);
  icon.renderOrder = 20;
  icon.visible = false;
  group.add(icon);

  const barBg = new THREE.Sprite(mk({ color: 0x3a2f2a, opacity: 0.6, depthTest: false }));
  barBg.center.set(0, 0.5);
  barBg.position.set(-BAR_W / 2 - 0.03, 2.3, 0);
  barBg.scale.set(BAR_W + 0.06, 0.13, 1);
  barBg.renderOrder = 18;
  barBg.visible = false;
  group.add(barBg);

  const barFill = new THREE.Sprite(mk({ color: 0x5ccf8a, depthTest: false }));
  barFill.center.set(0, 0.5);
  barFill.position.set(-BAR_W / 2, 2.3, 0.01);
  barFill.scale.set(BAR_W, 0.08, 1);
  barFill.renderOrder = 19;
  barFill.visible = false;
  group.add(barFill);

  const puffs: THREE.Sprite[] = [];
  for (let i = 0; i < 3; i++) {
    const p = new THREE.Sprite(mk({ map: icons.get("puff"), depthTest: false }));
    p.renderOrder = 17;
    p.visible = false;
    group.add(p);
    puffs.push(p);
  }
  return { group, icon, iconMat, iconKind: "", barBg, barFill, puffs, mats };
}

export type Link = { line: THREE.Line; positions: Float32Array; distances: Float32Array };

export function buildLink(accent: number): Link {
  const positions = new Float32Array((LINK_SEGS + 1) * 3);
  // 虛線要的累積長度也預先配好、每幀原地改值。
  // 不能用 line.computeLineDistances()：它每次都 new 一個 attribute 換上去，
  // 舊的 GPU buffer 不會被刪，每幀漏一個（60fps 開一小時就是二十幾萬個）
  const distances = new Float32Array(LINK_SEGS + 1);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("lineDistance", new THREE.BufferAttribute(distances, 1));
  const mat = new THREE.LineDashedMaterial({
    color: accent,
    dashSize: 0.16,
    gapSize: 0.12,
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
  });
  const line = new THREE.Line(geo, mat);
  // 頂點每幀都在動，內建的包圍球會過期，直接關掉裁切
  line.frustumCulled = false;
  return { line, positions, distances };
}

/** 地上的專案牌 */
export function buildGroupLabel(name: string, width: number): { mesh: THREE.Mesh; tex: THREE.CanvasTexture } {
  const H = 0.55;
  const [c, ctx] = makeCanvas(Math.round(width * 200), Math.round(H * 200));
  ctx.fillStyle = "rgba(255,250,245,0.9)";
  roundRect(ctx, 4, 4, c.width - 8, c.height - 8, 30);
  ctx.fill();
  ctx.strokeStyle = "#e8a98a";
  ctx.lineWidth = 6;
  ctx.stroke();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#4a3b34";
  let size = 56;
  ctx.font = `700 ${size}px ${UI_FONT}`;
  while (ctx.measureText(name).width > c.width - 70 && size > 20) {
    size -= 4;
    ctx.font = `700 ${size}px ${UI_FONT}`;
  }
  ctx.fillText(name, c.width / 2, c.height / 2 + 3);
  const tex = toTexture(c);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, H),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }),
  );
  return { mesh, tex };
}
