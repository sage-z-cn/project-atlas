import { useEffect } from "react";

/** 打开项目后自动清空搜索框的空闲时长（毫秒）。 */
export const SEARCH_AUTO_CLEAR_DELAY = 15_000;

/**
 * 打开项目（openTick 递增）后启动 15s 计时：
 * 期间无任何用户操作则调用 onClear 清空搜索框；
 * 任意按键 / 指针按下 / 滚轮操作都会取消本次自动清空。
 */
export function useSearchAutoClear(
  openTick: number,
  onClear: () => void,
): void {
  useEffect(() => {
    if (openTick <= 0) return;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      onClear();
    }, SEARCH_AUTO_CLEAR_DELAY);
    const cancel = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("keydown", cancel, true);
    document.addEventListener("wheel", cancel, { capture: true, passive: true });
    return () => {
      cancel();
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("keydown", cancel, true);
      document.removeEventListener("wheel", cancel, true);
    };
  }, [openTick, onClear]);
}
