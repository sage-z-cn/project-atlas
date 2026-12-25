import { useEffect, useMemo } from "react";

/** 触发关闭的来源，宿主可据此区别对待（如「右键菜单开着时 Escape 只关菜单」）。 */
export type MenuDismissReason = "pointer" | "escape" | "blur" | "scroll";

/**
 * 浮动菜单统一的关闭逻辑：在菜单元素之外的任意位置发生 mousedown /
 * contextmenu，或按 Esc，或窗口失焦，或滚动/缩放时，触发 onClose。
 *
 * 抽取自 RepoContextMenu 的 dismiss 生命周期（捕获阶段监听 document，
 * 确保在目标元素的 React 处理之前即可判定是否点在菜单外部）。
 *
 * 用法：
 *   const { ref, pos } = useClampedPosition(x, y);
 *   useMenuDismiss(ref, onClose);
 *   <div ref={ref} ...>...</div>
 *
 * ignoreRef（可选，单个或数组）：不算「外部」的元素——通常是触发按钮，以及
 * 从菜单里再弹出的右键菜单。点击式菜单必须把触发器排除：dismiss 发生在
 * mousedown，而打开发生在 click，不排除的话点触发器会在同一次点击里先关
 * 后开，永远收不起来。右键菜单 portal 在菜单 DOM 之外，不排除的话点菜单项
 * 会先把宿主菜单关掉。
 */
export function useMenuDismiss(
  ref: React.RefObject<HTMLElement | null>,
  onClose: (reason: MenuDismissReason) => void,
  ignoreRef?:
    | React.RefObject<HTMLElement | null>
    | ReadonlyArray<React.RefObject<HTMLElement | null>>,
): void {
  const ignores = useMemo(() => {
    if (!ignoreRef) return [];
    return Array.isArray(ignoreRef) ? ignoreRef : [ignoreRef];
  }, [ignoreRef]);

  useEffect(() => {
    const isInside = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      if (ref.current?.contains(target)) return true;
      return ignores.some((ignore) => ignore.current?.contains(target));
    };
    const handleOutside = (e: MouseEvent): void => {
      if (!isInside(e.target)) {
        onClose("pointer");
      }
    };
    const handleEscape = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose("escape");
    };
    const handleBlur = (): void => onClose("blur");
    // 滚动发生在菜单自身或忽略区域（如从菜单里弹出的右键菜单）之内不算外部。
    const handleScroll = (e: Event): void => {
      if (ref.current && !isInside(e.target)) {
        onClose("scroll");
      }
    };

    document.addEventListener("mousedown", handleOutside, true);
    document.addEventListener("contextmenu", handleOutside, true);
    document.addEventListener("keydown", handleEscape);
    window.addEventListener("blur", handleBlur);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleBlur);

    return () => {
      document.removeEventListener("mousedown", handleOutside, true);
      document.removeEventListener("contextmenu", handleOutside, true);
      document.removeEventListener("keydown", handleEscape);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleBlur);
    };
  }, [ref, onClose, ignores]);
}
