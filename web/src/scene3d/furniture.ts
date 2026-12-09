/** 家具：工位桌、椅子、盆栽、茶水間，以及地板光暈貼圖 */
import * as THREE from "three";
import { makeCanvas, roundRect, toTexture, UI_FONT } from "./canvas";

export function buildDesk(mats: Record<string, THREE.MeshStandardMaterial>, poolMat: THREE.Material): THREE.Group {
  const g = new THREE.Group();

  // 地板光暈：在座位那一側（桌子前方），人坐的地方最亮
  const pool = new THREE.Mesh(new THREE.PlaneGeometry(3.4, 2.8), poolMat);
  pool.rotation.x = -Math.PI / 2;
  pool.position.set(0.2, 0.012, 1.1);
  pool.renderOrder = 1;
  g.add(pool);

  const top = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.12, 1.3), mats.desk);
  top.position.y = 0.78;
  top.castShadow = true;
  top.receiveShadow = true;
  g.add(top);

  for (const [dx, dz] of [
    [-1.15, -0.5],
    [1.15, -0.5],
    [-1.15, 0.5],
    [1.15, 0.5],
  ] as const) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.78, 12), mats.metal);
    leg.position.set(dx, 0.39, dz);
    leg.castShadow = true;
    g.add(leg);
  }

  const stand = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.16, 0.28, 16), mats.metal);
  stand.position.set(0, 0.98, -0.3);
  g.add(stand);

  const bezel = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.92, 0.08), mats.metal);
  bezel.position.set(0, 1.58, -0.3);
  bezel.castShadow = true;
  g.add(bezel);

  const screen = new THREE.Mesh(new THREE.PlaneGeometry(1.36, 0.78), mats.screen);
  screen.position.set(0, 1.58, -0.25);
  g.add(screen);

  const keyboard = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.05, 0.32), mats.metal);
  keyboard.position.set(0, 0.87, 0.25);
  g.add(keyboard);

  const mug = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.09, 0.22, 16), mats.face);
  mug.position.set(0.95, 0.95, 0.2);
  mug.castShadow = true;
  g.add(mug);

  // 桌燈：左後角，燈臂往前彎、燈罩朝下照著鍵盤
  const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.15, 0.05, 16), mats.metal);
  lampBase.position.set(-1.0, 0.865, -0.35);
  g.add(lampBase);
  const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.7, 8), mats.metal);
  arm.position.set(-1.0, 1.2, -0.25);
  arm.rotation.x = 0.3;
  g.add(arm);
  const shade = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.22, 16, 1, true), mats.metal);
  shade.position.set(-1.0, 1.52, -0.08);
  shade.rotation.x = 0.5;
  g.add(shade);
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.09, 12, 8), mats.lampBulb);
  bulb.position.set(-1.0, 1.47, -0.05);
  g.add(bulb);

  return g;
}

/** 放射漸層：中心白、往外透明。給地板光暈與吊燈光暈共用 */
export function makePoolTexture(): THREE.Texture {
  const [canvas, ctx] = makeCanvas(128, 128);
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.45, "rgba(255,255,255,0.45)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  return toTexture(canvas);
}

export function buildChair(
  mats: Record<string, THREE.MeshStandardMaterial>,
  accent: THREE.MeshStandardMaterial,
): THREE.Group {
  const g = new THREE.Group();

  const seat = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.12, 0.68), accent);
  seat.position.y = 0.52;
  seat.castShadow = true;
  g.add(seat);

  const back = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.7, 0.12), accent);
  back.position.set(0, 0.9, -0.3);
  back.castShadow = true;
  g.add(back);

  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.46, 12), mats.metal);
  post.position.y = 0.25;
  g.add(post);

  const base = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.46, 0.07, 5), mats.metal);
  base.position.y = 0.05;
  base.castShadow = true;
  g.add(base);

  return g;
}

export function buildPlant(mats: Record<string, THREE.MeshStandardMaterial>): THREE.Group {
  const g = new THREE.Group();

  const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.26, 0.5, 18), mats.pot);
  pot.position.y = 0.25;
  pot.castShadow = true;
  g.add(pot);

  const leaves: [number, number, number, number][] = [
    [0, 0.95, 0, 0.46],
    [-0.3, 0.78, 0.12, 0.34],
    [0.28, 0.82, -0.1, 0.3],
    [0.05, 1.28, 0.05, 0.28],
  ];
  for (const [x, y, z, r] of leaves) {
    const leaf = new THREE.Mesh(new THREE.SphereGeometry(r, 18, 14), mats.leaf);
    leaf.position.set(x, y, z);
    leaf.scale.set(1, 1.25, 1);
    leaf.castShadow = true;
    g.add(leaf);
  }

  return g;
}

/** 茶水間：吧台＋咖啡機＋腳墊＋招牌 */
export function buildLounge(): { group: THREE.Group; setDim: (level: number) => void; dispose: () => void } {
  const group = new THREE.Group();
  const own: THREE.Material[] = [];
  const mat = (color: number, extra: THREE.MeshStandardMaterialParameters = {}): THREE.MeshStandardMaterial => {
    const m = new THREE.MeshStandardMaterial({ color, roughness: 0.7, ...extra });
    own.push(m);
    return m;
  };
  const wood = mat(0xc9a07c);
  const top = mat(0xf2ebe4);
  const red = mat(0xd96a5b, { roughness: 0.4 });
  const dark = mat(0x3d3540, { roughness: 0.5 });
  const cup = mat(0xfffaf5);
  const mat2 = mat(0xffd9c0, { roughness: 1 });

  const add = (geo: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number): THREE.Mesh => {
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  };
  add(new THREE.BoxGeometry(2.0, 0.95, 0.8), wood, 0, 0.475, 0);
  add(new THREE.BoxGeometry(2.1, 0.07, 0.9), top, 0, 0.985, 0);
  // 咖啡機
  add(new THREE.BoxGeometry(0.56, 0.7, 0.46), red, -0.45, 1.37, -0.05);
  add(new THREE.BoxGeometry(0.62, 0.1, 0.5), dark, -0.45, 1.77, -0.05);
  add(new THREE.BoxGeometry(0.34, 0.07, 0.1), dark, -0.45, 1.33, 0.2);
  add(new THREE.CylinderGeometry(0.1, 0.08, 0.17, 14), cup, -0.45, 1.1, 0.22);
  // 桌上的杯子
  add(new THREE.CylinderGeometry(0.09, 0.07, 0.15, 14), cup, 0.25, 1.1, 0.1);
  add(new THREE.CylinderGeometry(0.09, 0.07, 0.15, 14), cup, 0.55, 1.1, -0.1);
  // 腳墊：人站的地方
  const pad = add(new THREE.CylinderGeometry(1.35, 1.35, 0.03, 32), mat2, -0.1, 0.015, 1.25);
  pad.castShadow = false;

  const [c, ctx] = makeCanvas(320, 96);
  ctx.fillStyle = "#fffaf5";
  roundRect(ctx, 4, 4, 312, 88, 24);
  ctx.fill();
  ctx.strokeStyle = "#d9a07c";
  ctx.lineWidth = 6;
  ctx.stroke();
  ctx.fillStyle = "#4a3b34";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 50px ${UI_FONT}`;
  ctx.fillText("茶水間", 160, 52);
  const tex = toTexture(c);
  const signMat = new THREE.MeshBasicMaterial({ map: tex, transparent: true });
  own.push(signMat);
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.36), signMat);
  sign.position.set(0.1, 0.55, 0.405);
  group.add(sign);

  return {
    group,
    // 招牌是 MeshBasic（不吃光），夜裡要自己調暗，不然整個場景就它最亮
    setDim: (level) => signMat.color.setScalar(1 - 0.5 * level),
    dispose() {
      group.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) mesh.geometry.dispose();
      });
      for (const m of own) m.dispose();
      tex.dispose();
    },
  };
}
