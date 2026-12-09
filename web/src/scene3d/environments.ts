import * as THREE from "three";
import type { SceneId } from "../sceneList";
import { lerpColor } from "../logic/daylight";

/**
 * 地板外面的環境：地面、遠景、天空配色。辦公室本體（地板、桌椅、白板、角色）不在這裡，
 * 換場景只換這一組，不重建辦公室 —— 相機視角與角色動畫相位都不受影響。
 *
 * 擺放規則：辦公室地板佔 x∈[-7,7]、z∈[-5,5]，相機在 z≈+10 往後看。
 * 東西只放在地板後方與左右兩側，絕不放在「相機與地板之間」，不然會擋住人。
 * 位置用固定種子的亂數，每次載入長得一樣。
 */
export type Environment = {
  group: THREE.Group;
  /** 天空漸層的上緣與地平線色。daySky＝日夜循環的天空色，fog＝主題的霧色 */
  sky: (daySky: number, fog: number) => { top: number; horizon: number };
  /** 每幀動畫（飄雪、雲、星星）；t＝秒 */
  update?: (t: number) => void;
  /**
   * 夜晚：地面、樹、雲等全部往夜色染。這些物件的顏色是寫死的（草是綠、沙是黃），
   * 不像辦公室家具跟著主題配色走，光靠燈光變暗會比深色地板亮一大截、看起來像兩個世界
   */
  setNight: (night: boolean) => void;
  dispose: () => void;
};

/** 夜晚染色的目標色與比例：跟夜班主題的地板（0x2a2840）同一個色系 */
const NIGHT_TINT = 0x262a4e;
const NIGHT_MIX = 0.55;

/** 預設天空：上緣是日夜色，往下融進主題色（原本沒有牆之後的樣子） */
const defaultSky = (daySky: number, fog: number): { top: number; horizon: number } => ({
  top: daySky,
  horizon: lerpColor(fog, daySky, 0.25),
});

/** 固定種子的亂數（mulberry32） */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 地板後方或左右兩側的隨機點，不會落在相機前方。
 * - "tall"（樹這類高的東西）：離地板後緣留一段距離、兩側也只放在後半段，才不會擋住桌子或在鏡頭邊變得巨大
 * - "low"（花叢這類貼地的小東西）：只要不在地板上就好，可以靠近一點當點綴
 */
function scatter(r: () => number, n: number, reach = 30, kind: "tall" | "low" = "tall"): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  while (out.length < n) {
    const x = (r() * 2 - 1) * reach;
    const z = -reach + r() * (reach + 4);
    const blocked =
      kind === "tall"
        ? (Math.abs(x) < 13 && z > -13) || (Math.abs(x) < 24 && z > -6)
        : (x > -10.5 && x < 8 && z > -6) || z > 3;
    if (!blocked) out.push([x, z]);
  }
  return out;
}

const std = (color: number, extra: THREE.MeshStandardMaterialParameters = {}): THREE.MeshStandardMaterial =>
  new THREE.MeshStandardMaterial({ color, roughness: 0.9, flatShading: true, ...extra });

/** 圓形地面，略低於辦公室地板頂面，地板看起來像一塊微微墊高的木台 */
function ground(color: number, radius = 70): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CircleGeometry(radius, 48), std(color, { flatShading: false }));
  m.rotation.x = -Math.PI / 2;
  m.position.y = -0.04;
  m.receiveShadow = true;
  return m;
}

/** 低多邊形雲：幾顆白球擠在一起。不吃霧，遠遠的也保持白色 */
function cloud(r: () => number, mat: THREE.Material): THREE.Group {
  const g = new THREE.Group();
  const n = 3 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    const s = 1.2 + r() * 1.4;
    const puff = new THREE.Mesh(new THREE.IcosahedronGeometry(s, 0), mat);
    puff.position.set(i * 1.6 - n * 0.8, r() * 0.8, r() * 1.2);
    puff.scale.y = 0.7;
    g.add(puff);
  }
  return g;
}

function drifting(clouds: THREE.Group[]): (t: number) => void {
  const base = clouds.map((c) => c.position.x);
  return (t) => {
    clouds.forEach((c, i) => {
      // 慢慢往右飄，超出範圍從左邊再出現
      c.position.x = ((base[i]! + t * 0.6 + 60) % 120) - 60;
    });
  };
}

function disposeGroup(group: THREE.Group): void {
  const mats = new Set<THREE.Material>();
  group.traverse((o) => {
    const mesh = o as THREE.Mesh | THREE.Points;
    if (!("geometry" in mesh) || !mesh.geometry) return;
    mesh.geometry.dispose();
    const m = mesh.material;
    for (const x of Array.isArray(m) ? m : [m]) if (x) mats.add(x);
  });
  for (const m of mats) m.dispose();
}

// ───────────────────────── 各場景 ─────────────────────────

function sky(): Built {
  const group = new THREE.Group();
  return { group, sky: defaultSky, dispose: () => disposeGroup(group) };
}

function park(): Built {
  const group = new THREE.Group();
  const r = rng(7);
  group.add(ground(0x9fd28a));
  const trunk = std(0x9a6b4f);
  const leafs = [std(0x6bbf7a), std(0x58ad6c), std(0x82c98a)];
  for (const [x, z] of scatter(r, 34)) {
    const s = 0.8 + r() * 0.9;
    const tree = new THREE.Group();
    const t = new THREE.Mesh(new THREE.CylinderGeometry(0.18 * s, 0.25 * s, 1.6 * s, 6), trunk);
    t.position.y = 0.8 * s;
    tree.add(t);
    const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(1.15 * s, 0), leafs[Math.floor(r() * leafs.length)]!);
    crown.position.y = 2.2 * s;
    tree.add(crown);
    tree.position.set(x, 0, z);
    tree.rotation.y = r() * Math.PI;
    group.add(tree);
  }
  // 小花叢：近處點綴，比樹密
  const flowers = [std(0xff9bb3), std(0xffd36b), std(0xffffff)];
  for (const [x, z] of scatter(r, 40, 16, "low")) {
    const f = new THREE.Mesh(new THREE.IcosahedronGeometry(0.18, 0), flowers[Math.floor(r() * flowers.length)]!);
    f.position.set(x, 0.12, z);
    group.add(f);
  }
  const cloudMat = std(0xffffff, { fog: false, emissive: new THREE.Color(0xffffff), emissiveIntensity: 0.25 });
  const clouds: THREE.Group[] = [];
  for (let i = 0; i < 6; i++) {
    const c = cloud(r, cloudMat);
    c.position.set(-50 + i * 20 + r() * 8, 13 + r() * 6, -45 - r() * 15);
    clouds.push(c);
    group.add(c);
  }
  return { group, sky: defaultSky, update: drifting(clouds), dispose: () => disposeGroup(group) };
}

function beach(): Built {
  const group = new THREE.Group();
  const r = rng(11);
  // 沙灘是一個圓，外面是海：海面比沙低一點，從沙灘邊緣往遠方鋪開
  group.add(ground(0xf3dcaa, 20));
  const sea = new THREE.Mesh(
    new THREE.PlaneGeometry(400, 400),
    std(0x4fb6d8, { flatShading: false, roughness: 0.25, metalness: 0.1, emissive: new THREE.Color(0x1d6e8c), emissiveIntensity: 0.25 }),
  );
  sea.rotation.x = -Math.PI / 2;
  sea.position.y = -0.14;
  group.add(sea);
  // 浪花：沙灘外圍一圈白邊
  const foam = new THREE.Mesh(new THREE.RingGeometry(20, 21.2, 64), std(0xffffff, { flatShading: false, transparent: true, opacity: 0.8 }));
  foam.rotation.x = -Math.PI / 2;
  foam.position.y = -0.1;
  group.add(foam);

  const trunkMat = std(0xb88a5a);
  const leafMat = std(0x4fae6a, { side: THREE.DoubleSide });
  for (const [x, z] of scatter(r, 12, 19)) {
    const palm = new THREE.Group();
    const lean = (r() - 0.5) * 0.5;
    let y = 0;
    let px = 0;
    for (let i = 0; i < 6; i++) {
      // 椰子樹幹一節一節往一邊彎
      const seg = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.75, 6), trunkMat);
      px += lean * i * 0.12;
      seg.position.set(px, y + 0.37, 0);
      seg.rotation.z = -lean * i * 0.15;
      palm.add(seg);
      y += 0.72;
    }
    for (let k = 0; k < 6; k++) {
      const leaf = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.04, 0.42), leafMat);
      leaf.geometry.translate(0.95, 0, 0);
      leaf.position.set(px, y, 0);
      leaf.rotation.set(0, (k / 6) * Math.PI * 2, -0.45);
      palm.add(leaf);
    }
    palm.position.set(x, 0, z);
    palm.rotation.y = r() * Math.PI * 2;
    group.add(palm);
  }
  // 遠方小島
  const isle = new THREE.Mesh(new THREE.ConeGeometry(9, 4, 7), std(0x6fa86a));
  isle.position.set(-28, 0.6, -48);
  isle.scale.y = 0.6;
  group.add(isle);

  const cloudMat = std(0xffffff, { fog: false, emissive: new THREE.Color(0xffffff), emissiveIntensity: 0.25 });
  const clouds: THREE.Group[] = [];
  for (let i = 0; i < 5; i++) {
    const c = cloud(r, cloudMat);
    c.position.set(-45 + i * 22 + r() * 8, 14 + r() * 5, -50 - r() * 10);
    clouds.push(c);
    group.add(c);
  }
  const cloudsUpdate = drifting(clouds);
  const seaMat = sea.material as THREE.MeshStandardMaterial;
  return {
    group,
    sky: (daySky, fog) => ({ top: daySky, horizon: lerpColor(lerpColor(fog, daySky, 0.25), 0xbfeaff, 0.35) }),
    update: (t) => {
      cloudsUpdate(t);
      // 海面微微閃光；浪花一呼一吸
      // 夜晚的壓低倍率由 withNight 寫在 userData（這裡每幀重設自發光，會蓋掉它設的值）
      seaMat.emissiveIntensity = (0.22 + Math.sin(t * 0.8) * 0.05) * ((seaMat.userData.nightScale as number | undefined) ?? 1);
      foam.scale.setScalar(1 + Math.sin(t * 0.9) * 0.012);
    },
    dispose: () => disposeGroup(group),
  };
}

function snow(): Built {
  const group = new THREE.Group();
  const r = rng(23);
  group.add(ground(0xf4f7fb));
  const trunk = std(0x7a5a46);
  const pine = std(0x3f7d63);
  const cap = std(0xffffff);
  for (const [x, z] of scatter(r, 30)) {
    const s = 0.8 + r() * 0.8;
    const tree = new THREE.Group();
    const t = new THREE.Mesh(new THREE.CylinderGeometry(0.15 * s, 0.2 * s, 0.8 * s, 6), trunk);
    t.position.y = 0.4 * s;
    tree.add(t);
    for (let k = 0; k < 3; k++) {
      const rad = (1.3 - k * 0.32) * s;
      const cone = new THREE.Mesh(new THREE.ConeGeometry(rad, 1.3 * s, 7), pine);
      cone.position.y = (1.2 + k * 0.75) * s;
      tree.add(cone);
      // 每層頂端一小撮雪
      const top = new THREE.Mesh(new THREE.ConeGeometry(rad * 0.45, 0.45 * s, 7), cap);
      top.position.y = (1.2 + k * 0.75 + 0.45) * s;
      tree.add(top);
    }
    tree.position.set(x, 0, z);
    group.add(tree);
  }
  // 雪人站在左後方
  const snowman = new THREE.Group();
  for (const [rad, y] of [[0.75, 0.6], [0.52, 1.6], [0.36, 2.35]] as const) {
    const b = new THREE.Mesh(new THREE.IcosahedronGeometry(rad, 1), cap);
    b.position.y = y;
    snowman.add(b);
  }
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.07, 0.35, 6), std(0xff8a3d));
  nose.position.set(0, 2.35, 0.4);
  nose.rotation.x = Math.PI / 2;
  snowman.add(nose);
  snowman.position.set(-13, 0, -15);
  snowman.rotation.y = 0.5;
  group.add(snowman);

  // 飄雪：一團點，每幀往下掉，掉到地面再從上面出現
  const N = 600;
  const pos = new Float32Array(N * 3);
  const speed = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    pos[i * 3] = (r() * 2 - 1) * 22;
    pos[i * 3 + 1] = r() * 14;
    pos[i * 3 + 2] = -24 + r() * 32;
    speed[i] = 0.6 + r() * 0.8;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  const flakes = new THREE.Points(geo, new THREE.PointsMaterial({ color: 0xffffff, size: 0.09, transparent: true, opacity: 0.9, depthWrite: false }));
  group.add(flakes);
  let last = 0;
  return {
    group,
    sky: (daySky, fog) => ({ top: lerpColor(daySky, 0xffffff, 0.3), horizon: lerpColor(lerpColor(fog, daySky, 0.25), 0xf2f6fb, 0.6) }),
    update: (t) => {
      const dt = Math.min(0.1, Math.max(0, t - last));
      last = t;
      for (let i = 0; i < N; i++) {
        let y = pos[i * 3 + 1]! - speed[i]! * dt;
        if (y < 0) y += 14;
        pos[i * 3 + 1] = y;
        pos[i * 3] = pos[i * 3]! + Math.sin(t * 0.7 + i) * 0.004;
      }
      geo.attributes.position!.needsUpdate = true;
    },
    dispose: () => disposeGroup(group),
  };
}

function space(): Built {
  const group = new THREE.Group();
  const r = rng(42);
  // 星星：分布在大球殼的上半部；不吃霧，不然全被霧蓋掉
  const N = 900;
  const pos = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    const u = r() * Math.PI * 2;
    const v = Math.acos(1 - r() * 1.15);
    const rad = 90 + r() * 20;
    pos[i * 3] = Math.sin(v) * Math.cos(u) * rad;
    pos[i * 3 + 1] = Math.cos(v) * rad - 8;
    pos[i * 3 + 2] = Math.sin(v) * Math.sin(u) * rad;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  const starMat = new THREE.PointsMaterial({ color: 0xffffff, size: 2, sizeAttenuation: false, fog: false, transparent: true });
  const stars = new THREE.Points(geo, starMat);
  group.add(stars);
  // 行星與光環
  const planet = new THREE.Group();
  const ball = new THREE.Mesh(
    new THREE.IcosahedronGeometry(4.2, 2),
    std(0xb48cff, { fog: false, emissive: new THREE.Color(0x5a3a9a), emissiveIntensity: 0.6 }),
  );
  planet.add(ball);
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(5.8, 8, 48),
    std(0xffd3a1, { fog: false, side: THREE.DoubleSide, transparent: true, opacity: 0.75, emissive: new THREE.Color(0x9a6a3a), emissiveIntensity: 0.6, flatShading: false }),
  );
  ring.rotation.x = Math.PI / 2.4;
  planet.add(ring);
  planet.position.set(-36, 5.5, -72);
  group.add(planet);
  // 月亮
  const moon = new THREE.Mesh(
    new THREE.IcosahedronGeometry(1.8, 1),
    std(0xfff3c8, { fog: false, emissive: new THREE.Color(0xfff3c8), emissiveIntensity: 0.8 }),
  );
  moon.position.set(44, 8, -66);
  group.add(moon);
  // 地板底下的浮空岩塊：辦公室像漂在太空中
  const rock = new THREE.Mesh(new THREE.ConeGeometry(8.6, 5, 7), std(0x5b4f7a));
  rock.rotation.x = Math.PI;
  rock.position.y = -2.8;
  rock.scale.z = 0.75;
  group.add(rock);
  return {
    group,
    sky: () => ({ top: 0x060818, horizon: 0x2b2457 }),
    update: (t) => {
      stars.rotation.y = t * 0.004;
      starMat.opacity = 0.85 + Math.sin(t * 1.3) * 0.15;
      planet.rotation.y = t * 0.05;
    },
    dispose: () => disposeGroup(group),
  };
}

type Built = Omit<Environment, "setNight">;

const BUILDERS: Record<SceneId, () => Built> = { sky, park, beach, snow, space };

/**
 * 夜晚染色：記下每個材質的原色與自發光強度，夜晚往 NIGHT_TINT 混、自發光（雲、海）壓低。
 * 星空場景本來就是夜，不染（行星、月亮要保持亮色）。
 */
function withNight(id: SceneId, env: Built): Environment {
  if (id === "space") return { ...env, setNight: () => {} };
  type Orig = { m: THREE.MeshStandardMaterial | THREE.PointsMaterial; color: number; emissive?: number };
  const origs: Orig[] = [];
  const seen = new Set<THREE.Material>();
  env.group.traverse((o) => {
    const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
    for (const x of Array.isArray(m) ? m : m ? [m] : []) {
      if (seen.has(x)) continue;
      seen.add(x);
      if (x instanceof THREE.MeshStandardMaterial) origs.push({ m: x, color: x.color.getHex(), emissive: x.emissiveIntensity });
      else if (x instanceof THREE.PointsMaterial) origs.push({ m: x, color: x.color.getHex() });
    }
  });
  let night = false;
  return {
    ...env,
    setNight(n) {
      if (n === night) return;
      night = n;
      for (const o of origs) {
        // 飄雪是點，只稍微壓暗，不然夜裡就看不到雪了
        const mix = o.m instanceof THREE.PointsMaterial ? 0.25 : NIGHT_MIX;
        o.m.color.setHex(n ? lerpColor(o.color, NIGHT_TINT, mix) : o.color);
        if (o.m instanceof THREE.MeshStandardMaterial && o.emissive !== undefined) {
          o.m.emissiveIntensity = n ? o.emissive * 0.3 : o.emissive;
          o.m.userData.nightScale = n ? 0.3 : 1;
        }
      }
    },
  };
}

export function buildEnvironment(id: SceneId): Environment {
  return withNight(id, (BUILDERS[id] ?? sky)());
}
