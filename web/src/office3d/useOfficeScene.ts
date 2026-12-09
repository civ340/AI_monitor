import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { buildOffice, CAST_LAYER, type BoardData, type Occupant, type Office } from "../scene3d/office";
import { daylightAt, lerpColor, WARM_TINT, type Daylight } from "../logic/daylight";
import { PALETTES, type ScenePalette } from "../scene3d/palette";
import { buildEnvironment, type Environment } from "../scene3d/environments";
import type { SceneId } from "../sceneList";
import { makeAnimeCharacter } from "./animeCast";
import { setOutlineColor } from "../charstyle/toon";

/** 沒在操作鏡頭時的幀率上限 */
const IDLE_FPS = 30;
/** 放開滑鼠後維持全速多久（OrbitControls 的阻尼還在滑） */
const FULL_FPS_AFTER_INPUT_MS = 1500;

/** 兩個包圍盒是否差不多（各邊差不到 0.1）：小於這個的變動不值得動鏡頭 */
function boxNear(a: THREE.Box3, b: THREE.Box3): boolean {
  const e = 0.1;
  return (
    Math.abs(a.min.x - b.min.x) < e && Math.abs(a.min.y - b.min.y) < e && Math.abs(a.min.z - b.min.z) < e &&
    Math.abs(a.max.x - b.max.x) < e && Math.abs(a.max.y - b.max.y) < e && Math.abs(a.max.z - b.max.z) < e
  );
}

/**
 * three.js 的生命週期完全放在 React 之外：場景建一次就好，
 * 之後靠 setOccupants 增刪人。把場景做成 React state 會在每次 SSE 推播時
 * 重建整個房間 —— 相機視角、動畫相位、GPU 資源全部跟著重來。
 */

/** 白板在螢幕上的外框（CSS px），在鏡頭後面時為 null */
export type BoardRect = { left: number; top: number; right: number; bottom: number };

export type TagAnchor = {
  id: string;
  /** 螢幕座標（CSS px），相對於 canvas 左上角 */
  x: number;
  y: number;
  /** 在鏡頭後面或被裁掉時為 false */
  visible: boolean;
};

type Options = {
  onPick: (id: string | null) => void;
  /** 每幀回報名牌該貼在哪；直接改 DOM，不走 React state */
  onAnchors: (anchors: TagAnchor[], canvasW: number, canvasH: number, board: BoardRect | null) => void;
  /** 滑鼠移到哪個角色上（null＝沒有）；只在變動時呼叫 */
  onHover: (id: string | null) => void;
};

export type OfficeHandle = {
  setOccupants: (list: Occupant[]) => void;
  setTheme: (themeId: string) => void;
  /** 換場景（地板外面的環境）；辦公室本體與角色不重建 */
  setScene: (id: SceneId) => void;
  /** 日夜循環：天空色與燈光倍率，由外面依真實時間算好傳進來 */
  setDaylight: (d: Daylight) => void;
  setBoard: (data: BoardData) => void;
};

export function useOfficeScene(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  opts: Options,
): React.RefObject<OfficeHandle | null> {
  const handle = useRef<OfficeHandle | null>(null);
  // 回呼每次 render 都是新的，但場景只建一次；用 ref 轉一手避免重建場景
  const cb = useRef(opts);
  cb.current = opts;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 200);
    // 鏡頭放中軸上：偏一邊的話視錐左右不對稱，人一多就會有人被切在畫面外
    camera.position.set(0, 4.1, 10.6);

    const controls = new OrbitControls(camera, canvas);
    controls.target.set(0, 1.55, -2.2);
    controls.enableDamping = true;
    controls.enablePan = false;
    // 儀表板是一直開著的看板，鏡頭不能被轉到迷路 —— 只留小幅度的環顧
    controls.minPolarAngle = Math.PI * 0.22;
    controls.maxPolarAngle = Math.PI * 0.47;
    controls.minAzimuthAngle = -Math.PI * 0.26;
    controls.maxAzimuthAngle = Math.PI * 0.26;
    controls.minDistance = 7;
    controls.maxDistance = 18;

    const ambient = new THREE.HemisphereLight(0xffffff, 0x8a7060, 1);
    scene.add(ambient);
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(-6, 11, 6);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 40;
    sun.shadow.camera.left = -12;
    sun.shadow.camera.right = 12;
    sun.shadow.camera.top = 12;
    sun.shadow.camera.bottom = -12;
    sun.shadow.bias = -0.0006;
    scene.add(sun);

    // 角色專用補光：只設在 CAST_LAYER，所以照得到人、照不到牆壁與桌子。
    // 用 hemisphere 而不是 directional —— toon 的色塊分界由主光決定，
    // 這盞只要整體抬高亮度，不該再切出第二道明暗交界
    const castFill = new THREE.HemisphereLight(0xffffff, 0xa9adc4, 0);
    castFill.layers.set(CAST_LAYER);
    scene.add(castFill);

    let palette: ScenePalette = PALETTES[0]!;
    const office: Office = buildOffice(palette);
    office.setFactory(({ id, accent }) => makeAnimeCharacter(id, accent));
    scene.add(office.root);

    // 背景：沒有牆，整片是天空漸層 —— 上緣是日夜循環的天空色，往下融進主題色。
    // 地平線那一段跟霧同色，地板邊緣才會自然淡進背景，不會看到一條硬邊
    const skyCanvas = document.createElement("canvas");
    skyCanvas.width = 2;
    skyCanvas.height = 256;
    const skyTex = new THREE.CanvasTexture(skyCanvas);
    skyTex.colorSpace = THREE.SRGBColorSpace;
    const hex = (c: number): string => `#${c.toString(16).padStart(6, "0")}`;
    function paintSky(top: number, horizon: number): void {
      const ctx = skyCanvas.getContext("2d");
      if (!ctx) return;
      const g = ctx.createLinearGradient(0, 0, 0, skyCanvas.height);
      g.addColorStop(0, hex(top));
      g.addColorStop(0.55, hex(lerpColor(top, horizon, 0.6)));
      g.addColorStop(1, hex(horizon));
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, skyCanvas.width, skyCanvas.height);
      skyTex.needsUpdate = true;
    }
    scene.background = skyTex;

    // 場景環境：地面、遠景、天空配色；換場景只換這一組
    let env: Environment = buildEnvironment("sky");
    let envId: SceneId = "sky";
    scene.add(env.group);

    // 夜空的星星：所有場景共用一組，天色暗時才出現（星空場景自己有更密的星星，這組就收起來）
    const starGeo = new THREE.BufferGeometry();
    {
      const N = 500;
      const pos = new Float32Array(N * 3);
      for (let i = 0; i < N; i++) {
        // 固定的黃金角分布：每次載入位置一樣，也不會擠成一團
        const u = i * 2.399963;
        const v = Math.acos(1 - ((i + 0.5) / N) * 0.95);
        pos[i * 3] = Math.sin(v) * Math.cos(u) * 95;
        pos[i * 3 + 1] = Math.cos(v) * 95 - 6;
        pos[i * 3 + 2] = Math.sin(v) * Math.sin(u) * 95;
      }
      starGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    }
    const starMat = new THREE.PointsMaterial({ color: 0xffffff, size: 1.6, sizeAttenuation: false, fog: false, transparent: true, opacity: 0.85 });
    const nightStars = new THREE.Points(starGeo, starMat);
    nightStars.visible = false;
    scene.add(nightStars);
    /** 夜班主題時固定用深夜的光線與天空，不跟真實時間走 —— 不然傍晚選夜班會看到橘色天空配深色地板 */
    const MIDNIGHT = daylightAt(0);

    // 日夜循環疊在主題之上：主題決定基色，這裡只乘倍率、染一點暖色、換天空色
    let daylight: Daylight = daylightAt(12);
    function applyPalette(p: ScenePalette): void {
      palette = p;
      office.applyPalette(p);
      // 夜班＝整個場景都是晚上：天空、光線、遠景物件一起變，人物與家具才不會跟背景像兩個時段
      const nightTheme = p.id === "night";
      const dl = nightTheme ? MIDNIGHT : daylight;
      env.setNight(nightTheme);
      nightStars.visible = dl.phase === "night" && envId !== "space";
      const { top, horizon } = env.sky(dl.sky, p.fog);
      paintSky(top, horizon);
      scene.fog = new THREE.Fog(horizon, 26, 55);
      ambient.color.setHex(p.ambient);
      sun.color.setHex(lerpColor(p.sun, WARM_TINT, dl.warm * 0.6));
      ambient.intensity = p.ambientIntensity * dl.ambient;
      sun.intensity = p.sunIntensity * dl.sun;
      castFill.color.setHex(p.castFill);
      castFill.intensity = p.castFillIntensity;
      setOutlineColor(p.castOutline);
    }
    applyPalette(palette);

    // ---------- 點角色 ----------
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let downAt = { x: 0, y: 0 };
    const onDown = (e: PointerEvent): void => {
      downAt = { x: e.clientX, y: e.clientY };
    };
    const onUp = (e: PointerEvent): void => {
      // 拖曳轉視角不該算成點選
      if (Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return;
      const r = canvas.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      cb.current.onPick(office.pick(ray));
    };
    let hoverId: string | null = null;
    let lastMove = 0;
    const onMove = (e: PointerEvent): void => {
      // 射線檢測不便宜，拖曳或快速移動時限 30Hz 就夠
      const now = performance.now();
      if (now - lastMove < 33) return;
      lastMove = now;
      const r = canvas.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const id = office.pick(ray);
      if (id !== hoverId) {
        hoverId = id;
        cb.current.onHover(id);
      }
    };
    const onLeave = (): void => {
      if (hoverId !== null) {
        hoverId = null;
        cb.current.onHover(null);
      }
    };
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointerup", onUp);

    const box = new THREE.Box3();
    const corner = new THREE.Vector3();
    const dir = new THREE.Vector3();
    // 上一次自動取景算出來的視距。使用者自己拉近拉遠之後就會跟這個對不上，
    // 用來認出「鏡頭距離是使用者設的」，避免視窗一動就把他的縮放重設掉。
    // 只看距離不看角度：frame() 本來就會保留使用者轉過的方位。
    let framedDist = -1;
    /** 平滑取景的目標視距；-1＝沒有在移動 */
    let goalDist = -1;
    /** 上一次取景時「場上的人」的範圍；範圍變了（有人去玩電腦、輪替換人）才重新取景 */
    const framedBox = new THREE.Box3();
    const nowBox = new THREE.Box3();
    /** nowBox 是哪一版排位算的；-1＝還沒算。排位沒變就沿用，不必每幀重算 */
    let nowBoxRev = -1;
    let nowBoxOk = false;
    const startPos = new THREE.Vector3();

    /** 使用者自己拉過遠近：目前視距跟自動取景算出來的對不上（平滑移動途中不算） */
    function userZoomed(): boolean {
      return goalDist < 0 && framedDist >= 0 && Math.abs(camera.position.distanceTo(controls.target) - framedDist) > 0.05;
    }

    /**
     * 依現場人數決定鏡頭退多遠。人數會變（背景 job 來來去去），
     * 固定視距的話人一多就有人被切在畫面外。
     *
     * 用「投影包圍盒的八個角、不夠就往後退」而不是用三角函數一次算完：
     * 角色站的深度跟相機對焦的深度不一樣（人在桌子前面、焦點在桌子上），
     * 拿焦點平面去算貼合，站得比較前面的人一定會被切掉。
     * 在人數變動、畫布尺寸變動、場上的人的範圍改變時重算；使用者自己拉過遠近就不動（見 userZoomed）。
     * smooth＝true 時不直接跳過去，而是在迴圈裡用約半秒滑到新的視距。
     */
    function frame(smooth = false): void {
      if (!office.crewBounds(box)) return;
      framedBox.copy(box);
      startPos.copy(camera.position);
      dir.copy(camera.position).sub(controls.target).normalize();
      let dist = 7.5;
      for (let step = 0; step < 16; step++) {
        camera.position.copy(controls.target).addScaledVector(dir, dist);
        camera.updateMatrixWorld(true);
        camera.updateProjectionMatrix();
        let fits = true;
        for (let i = 0; i < 8 && fits; i++) {
          corner.set(
            i & 1 ? box.max.x : box.min.x,
            i & 2 ? box.max.y : box.min.y,
            i & 4 ? box.max.z : box.min.z,
          );
          corner.project(camera);
          if (Math.abs(corner.x) > 0.94 || Math.abs(corner.y) > 0.94) fits = false;
        }
        if (fits || dist >= 18) break;
        dist = Math.min(18, dist * 1.07);
      }
      framedDist = dist;
      if (smooth) {
        // 試算時動過相機，放回原位，交給迴圈慢慢滑過去
        camera.position.copy(startPos);
        camera.updateMatrixWorld(true);
        goalDist = dist;
      } else {
        goalDist = -1;
        controls.update();
      }
    }

    /** 每幀：往平滑取景的目標視距靠近一點，到了就停 */
    function stepFraming(dt: number): void {
      if (goalDist < 0) return;
      const cur = camera.position.distanceTo(controls.target);
      if (Math.abs(cur - goalDist) < 0.01) {
        goalDist = -1;
        return;
      }
      const next = cur + (goalDist - cur) * Math.min(1, dt * 5);
      dir.copy(camera.position).sub(controls.target).normalize();
      camera.position.copy(controls.target).addScaledVector(dir, next);
    }

    // ---------- 迴圈 ----------
    let ids: string[] = [];
    let framedFor = -1;
    const anchor = new THREE.Vector3();
    const clock = new THREE.Clock();

    // 拿 canvas.width 比對會永遠不相等：three 內部是 Math.floor(w * pixelRatio)，
    // 分數 DPR（Windows 150% 縮放）配上奇數寬度就對不起來，變成每幀都重設 size，
    // 而每次寫 canvas.width 都會重新配置並清空 WebGL drawing buffer
    let lastW = 0;
    let lastH = 0;

    function resize(): void {
      const w = canvas!.clientWidth;
      const h = canvas!.clientHeight;
      if (w === 0 || h === 0) return;
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      // 視窗變窄會把人裁出畫面，所以尺寸一變就重新取景。
      // 第一次 resize 也順便補救初始取景：setOccupants 由 React effect 驅動，
      // 跑在第一次 animation frame 之前，那時 camera.aspect 還是 constructor 的 1。
      // 但使用者自己拉過遠近的話就不要動——這頁整天開著，拖個視窗、開個
      // devtools 就把他的視角重設回去很惱人
      if (!userZoomed()) frame();
    }

    function boardRect(w: number, h: number): BoardRect | null {
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (const c of office.boardCorners()) {
        c.project(camera);
        if (c.z >= 1) return null;
        const x = ((c.x + 1) / 2) * w;
        const y = ((1 - c.y) / 2) * h;
        l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y);
      }
      return { left: l, top: t, right: r, bottom: b };
    }

    // 幀率：這頁整天開著，角色的動作很慢，平常 30fps 就夠（高更新率螢幕上原本會跑到 144fps，
    // GPU 與電量白白多花好幾倍）。使用者拖曳轉視角、滾輪縮放時，以及放開後的阻尼期，恢復全速才跟手。
    // 動畫都用經過時間算，降幀不會讓動作變慢
    let interacting = false;
    let fullUntil = 0;
    let lastFrameAt = -Infinity;
    const onControlStart = (): void => {
      interacting = true;
      // 使用者一動手就停下自動取景，不跟他搶鏡頭；停在哪就當成取景結果（之後他再拉遠近才算自己縮放過）
      if (goalDist >= 0) {
        goalDist = -1;
        framedDist = camera.position.distanceTo(controls.target);
      }
    };
    const onControlEnd = (): void => {
      interacting = false;
      fullUntil = performance.now() + FULL_FPS_AFTER_INPUT_MS;
    };
    controls.addEventListener("start", onControlStart);
    controls.addEventListener("end", onControlEnd);

    renderer.setAnimationLoop((now: number) => {
      // 留 2ms 餘裕：rAF 的時間戳會抖，剛好差一點點就跳過會變成 20fps
      if (!interacting && now >= fullUntil && now - lastFrameAt < 1000 / IDLE_FPS - 2) return;
      const dt = lastFrameAt === -Infinity ? 0 : Math.min(0.1, (now - lastFrameAt) / 1000);
      lastFrameAt = now;
      resize();
      const t = clock.getElapsedTime();
      office.update(t);
      env.update?.(t);
      // 場上的人的範圍變了（有人去玩電腦、輪替換人、去茶水間）：平滑重新取景。
      // crewBounds 用的是每個人的目的地，走路途中不會一直變
      // 只有重新排位後才重算（每幀算會一直配置、走訪所有人）
      if (office.layoutVersion() !== nowBoxRev) {
        nowBoxRev = office.layoutVersion();
        nowBoxOk = office.crewBounds(nowBox);
      }
      if (!interacting && nowBoxOk && !boxNear(nowBox, framedBox) && !userZoomed()) frame(true);
      stepFraming(dt);
      controls.update();
      renderer.render(scene, camera);

      // 名牌位置每幀重算，但不經過 React state —— 那會每秒觸發 60 次 re-render
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      cb.current.onAnchors(
        ids.map((id) => {
          if (!office.anchorOf(id, anchor)) return { id, x: 0, y: 0, visible: false };
          anchor.project(camera);
          return {
            id,
            x: ((anchor.x + 1) / 2) * w,
            y: ((1 - anchor.y) / 2) * h,
            visible: anchor.z < 1,
          };
        }),
        w,
        h,
        boardRect(w, h),
      );
    });

    handle.current = {
      setOccupants(list) {
        ids = list.map((o) => o.id);
        office.setOccupants(list);
        if (list.length !== framedFor) {
          framedFor = list.length;
          frame();
        }
      },
      setTheme(themeId) {
        const p = PALETTES.find((x) => x.id === themeId);
        if (p && p.id !== palette.id) applyPalette(p);
      },
      setScene(id) {
        if (id === envId) return;
        scene.remove(env.group);
        env.dispose();
        env = buildEnvironment(id);
        envId = id;
        scene.add(env.group);
        applyPalette(palette);
      },
      setDaylight(d) {
        daylight = d;
        applyPalette(palette);
      },
      setBoard(data) {
        office.setBoard(data);
      },
    };

    return () => {
      renderer.setAnimationLoop(null);
      controls.removeEventListener("start", onControlStart);
      controls.removeEventListener("end", onControlEnd);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointerup", onUp);
      controls.dispose();
      office.dispose();
      skyTex.dispose();
      env.dispose();
      starGeo.dispose();
      starMat.dispose();
      renderer.dispose();
      handle.current = null;
    };
  }, [canvasRef]);

  return handle;
}
