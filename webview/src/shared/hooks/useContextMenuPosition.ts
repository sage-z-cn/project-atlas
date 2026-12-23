import { useEffect, useState, type RefObject } from "react";

/**
 * Viewport-clamped position for a `position: fixed` context menu.
 *
 * Starts at the click point, then after mount measures the menu and shifts it
 * left / flips it above the pointer when it would overflow the webview
 * viewport (i.e. the panel bounds). Returns the resolved `{ top, left }`.
 */
export function useContextMenuPosition(
  menuRef: RefObject<HTMLElement | null>,
  x: number,
  y: number,
): { top: number; left: number } {
  const [position, setPosition] = useState({ top: y, left: x });

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;

    const raf = requestAnimationFrame(() => {
      const rect = menu.getBoundingClientRect();
      const viewportH = window.innerHeight;
      const viewportW = window.innerWidth;
      const margin = 4;
      let top = y;
      let left = x;
      if (top + rect.height > viewportH - margin) {
        const above = y - rect.height;
        top = above >= margin ? above : Math.max(margin, viewportH - rect.height - margin);
      }
      if (left + rect.width > viewportW - margin) {
        left = Math.max(margin, viewportW - rect.width - margin);
      }
      setPosition({ top, left });
    });

    return () => cancelAnimationFrame(raf);
  }, [menuRef, x, y]);

  return position;
}
