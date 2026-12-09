/** 休閒電腦區：桌子擺哪、玩家站哪，以及電競桌本身 */
import * as THREE from "three";
import { makeCanvas, toTexture } from "./canvas";
import { drawStandby, GAME_COUNT, GAME_H, GAME_W, GAMES } from "./miniGames";

/**
 * 休閒電腦區：工位那排的左邊（地板加寬出來的那塊），[x, z] 是桌子中心。
 * 擺在工位那排的 x 範圍外，才不會站到任何專案牌前面；斜排讓三台在畫面上互不遮擋。
 * 沒人玩時自動取景只框工位，這區在畫面外；有人來玩，crewBounds 會把桌子算進去、鏡頭平滑拉遠
 */
export const GAME_SPOTS: readonly (readonly [number, number])[] = [
  [-7.6, -0.6],
  [-8.2, 0.9],
  [-8.8, 2.4],
];
/** 預設相機的水平位置（useOfficeScene 的 camera.position 的 x、z）：螢幕轉向這裡，打開頁面就看得到畫面 */
export const CAMERA_XZ: readonly [number, number] = [0, 10.6];
/** 玩家站在桌子局部座標的哪裡：桌子右邊、稍微往前，側身面向螢幕 */
export const GAME_STAND_LOCAL: readonly [number, number] = [0.78, 0.28];
/** 玩家面向（局部）：朝左、稍微朝螢幕那側 */
export const GAME_FACE_LOCAL = Math.atan2(-1, -0.35);

/** 每台電腦的桌子位置、朝向，與玩家的站位、面向（世界座標） */
export const GAME_SEATS = GAME_SPOTS.map(([x, z]) => {
  const rot = Math.atan2(CAMERA_XZ[0] - x, CAMERA_XZ[1] - z);
  const [lx, lz] = GAME_STAND_LOCAL;
  // three 的 rotation.y：x' = x cos + z sin、z' = −x sin + z cos
  const sx = x + lx * Math.cos(rot) + lz * Math.sin(rot);
  const sz = z - lx * Math.sin(rot) + lz * Math.cos(rot);
  return { x, z, rot, standX: sx, standZ: sz, face: rot + GAME_FACE_LOCAL };
});

/**
 * 休閒電腦桌：小桌、一台螢幕（CanvasTexture 跑小遊戲）、鍵盤滑鼠、桌緣燈條。
 * 局部座標 +z 是使用者那一側，螢幕朝 +z。draw(t, playing) 每幀呼叫，有人玩才以約 12fps 重畫。
 */
export function buildGameDesk(
  mats: Record<string, THREE.MeshStandardMaterial>,
  kind: number,
): { group: THREE.Group; draw: (t: number, playing: boolean, game: number) => void; dispose: () => void } {
  const g = new THREE.Group();
  // 燈條顏色跟著桌子（固定）；螢幕上跑哪個遊戲由 draw 的 game 決定（會輪換）
  const accent = [0x7fd3ff, 0xffd166, 0xb388ff][kind % 3]!;
  const stripMat = new THREE.MeshStandardMaterial({ color: accent, emissive: accent, emissiveIntensity: 0.9 });
  // 比工位矮：電腦區在畫面前景，螢幕太高會擋住後面工位的專案牌
  const top = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.1, 0.85), mats.desk);
  top.position.y = 0.62;
  top.castShadow = true;
  top.receiveShadow = true;
  g.add(top);
  for (const [dx, dz] of [[-0.56, -0.34], [0.56, -0.34], [-0.56, 0.34], [0.56, 0.34]] as const) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.62, 10), mats.metal);
    leg.position.set(dx, 0.31, dz);
    g.add(leg);
  }
  const stand = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.12, 0.22, 12), mats.metal);
  stand.position.set(0, 0.78, -0.2);
  g.add(stand);
  const bezel = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.62, 0.06), mats.metal);
  bezel.position.set(0, 1.08, -0.2);
  bezel.castShadow = true;
  g.add(bezel);

  const [canvas, ctx] = makeCanvas(GAME_W, GAME_H);
  const tex = toTexture(canvas);
  // 螢幕只靠自發光：顏色給黑色，日夜都一樣亮（螢幕本來就是自己發光）
  const screenMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: tex, roughness: 0.4 });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.92, 0.54), screenMat);
  screen.position.set(0, 1.08, -0.165);
  g.add(screen);

  const keyboard = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.04, 0.2), mats.metal);
  keyboard.position.set(-0.08, 0.69, 0.14);
  g.add(keyboard);
  const pad = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.03, 0.2), mats.ink);
  pad.position.set(0.38, 0.685, 0.14);
  g.add(pad);

  // 桌緣一條 RGB 燈條：電競桌的樣子，也讓三台在畫面上分得出來
  const strip = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.03, 0.03), stripMat);
  strip.position.set(0, 0.58, 0.43);
  g.add(strip);

  /** 目前畫面上的待機畫面是哪個遊戲的；-1＝正在玩（不是待機畫面） */
  let standbyOf = kind;
  let lastDraw = -1;
  drawStandby(ctx, kind);
  tex.needsUpdate = true;

  return {
    group: g,
    draw(t, playing, game) {
      if (!playing) {
        if (standbyOf === game) return;
        drawStandby(ctx, game);
        tex.needsUpdate = true;
        standbyOf = game;
        return;
      }
      if (standbyOf < 0 && t - lastDraw < 1 / 12 && t >= lastDraw) return;
      lastDraw = t;
      standbyOf = -1;
      GAMES[game % GAME_COUNT]!(ctx, t);
      tex.needsUpdate = true;
    },
    dispose() {
      screenMat.dispose();
      stripMat.dispose();
      tex.dispose();
    },
  };
}
