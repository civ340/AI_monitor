import { Component, type ReactNode } from "react";

/**
 * 3D 場景的錯誤邊界。WebGL 建不起來（顯卡驅動、GPU 被重置後瀏覽器封鎖 WebGL、遠端桌面…）時
 * three 會在建構 renderer 時丟錯；沒有這層的話整個 App 會被 React 卸載，連 header 與等待佇列都不見。
 * 這裡只把 3D 區換成提示，其他功能照常。
 */
export default class SceneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(err: unknown): void {
    console.error("[office3d] 3D 場景載入失敗：", err);
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <p className="empty">
          3D 場景無法顯示（瀏覽器沒辦法建立 WebGL）。等待佇列、通知、今日統計都照常運作；
          重新整理或重開瀏覽器通常就會恢復。
        </p>
      );
    }
    return this.props.children;
  }
}
