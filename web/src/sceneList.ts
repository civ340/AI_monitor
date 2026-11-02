/**
 * 3D 辦公室的場景（地板外面的環境）。這份清單不能 import three —— App 與迷你模式都會讀它，
 * 迷你模式不應該因此載入 three.js chunk。實際的幾何在 scene3d/environments.ts。
 */
export const SCENES = [
  { id: "sky", label: "☁️ 天空" },
  { id: "park", label: "🌳 公園" },
  { id: "beach", label: "🏖️ 海邊" },
  { id: "snow", label: "❄️ 雪地" },
  { id: "space", label: "🌌 星空" },
] as const;

export type SceneId = (typeof SCENES)[number]["id"];

export const KEY_SCENE = "aim.scene";

export function validScene(v: string | null): SceneId | null {
  return SCENES.some((s) => s.id === v) ? (v as SceneId) : null;
}

export function readScene(): SceneId {
  try {
    return validScene(localStorage.getItem(KEY_SCENE)) ?? "sky";
  } catch {
    return "sky";
  }
}
