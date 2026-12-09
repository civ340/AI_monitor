import { useEffect, useRef, useState } from "react";

type Choice = { id: string; label: string };

/**
 * 「外觀」下拉面板：主題（配色）與場景（地板外的環境）收在同一顆按鈕裡，
 * header 才不會被一排主題鈕塞滿。點外面或按 Esc 關閉。
 */
export default function AppearanceMenu({
  themes,
  theme,
  onTheme,
  scenes,
  scene,
  onScene,
}: {
  themes: readonly Choice[];
  theme: string;
  onTheme: (id: string) => void;
  scenes: readonly Choice[];
  scene: string;
  onScene: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent): void => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      // 標記已處理：同一次 Esc 不要再被 App 的快捷鍵拿去關時間軸
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const current = `${themes.find((t) => t.id === theme)?.label ?? ""} · ${scenes.find((s) => s.id === scene)?.label ?? ""}`;

  return (
    <div className="appearance" ref={root}>
      <button
        type="button"
        className="tool"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={`目前：${current}`}
      >
        🎨 外觀 <span className="caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="appearance-panel" role="group" aria-label="外觀設定">
          <p className="appearance-title">主題 <kbd>T</kbd></p>
          <div className="appearance-grid">
            {themes.map((t) => (
              <button key={t.id} type="button" className="tool" aria-pressed={theme === t.id} onClick={() => onTheme(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
          <p className="appearance-title">場景 <kbd>S</kbd></p>
          <div className="appearance-grid">
            {scenes.map((s) => (
              <button key={s.id} type="button" className="tool" aria-pressed={scene === s.id} onClick={() => onScene(s.id)}>
                {s.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
