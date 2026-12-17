/** 项目列表键盘导航公共能力（Recent / Favorites 共用）。 */

type ModifierLike = {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
};

/** Enter 组合键中的「备用打开」修饰键判断（Shift / Ctrl / Cmd）。 */
export function isAlternateOpenModifier(e: ModifierLike): boolean {
  return e.shiftKey || e.ctrlKey || e.metaKey;
}

type KeyEventLike = {
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
};

/** 输入法组合输入期间（含 keyCode 229）不处理导航/打开快捷键。 */
export function isImeComposing(e: KeyEventLike): boolean {
  return (
    e.isComposing === true ||
    e.nativeEvent?.isComposing === true ||
    e.keyCode === 229
  );
}

type PrintableKeyLike = {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
};

/** 无 Ctrl/Cmd/Alt 修饰的单字符键（字母、数字、标点、空格）。 */
export function isPrintableCharKey(e: PrintableKeyLike): boolean {
  return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
}

/**
 * 列表聚焦时直接把字符输入搜索框：
 * 聚焦输入框，在当前选区插入字符并触发受控 input 的 onChange。
 */
export function typeCharIntoSearchInput(
  input: HTMLInputElement | null,
  char: string,
): void {
  if (!input) return;
  input.focus();
  const value = input.value;
  const start = input.selectionStart ?? value.length;
  const end = input.selectionEnd ?? value.length;
  const nextValue = value.slice(0, start) + char + value.slice(end);
  const caret = start + char.length;
  // 通过原型原生 setter 改值，绕过 React 受控 value 跟踪后再派发 input 事件。
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  if (valueSetter) valueSetter.call(input, nextValue);
  else input.value = nextValue;
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

type ListPageDirection = "up" | "down";

/**
 * 列表 PageUp / PageDown：按容器可视高度滚动一页，并返回应聚焦的行 id。
 * 焦点随页面滚动保持在相近的视口纵向位置；已到顶/底时收敛到首/末行。
 * 注意：本函数会直接更新 container.scrollTop。
 */
export function getPageTargetId(
  container: HTMLElement | null,
  selector: string,
  ids: readonly string[],
  currentId: string | null,
  direction: ListPageDirection,
): string | null {
  if (!container || ids.length === 0) return null;
  const rowMap = new Map<string, HTMLElement>();
  for (const el of Array.from(
    container.querySelectorAll<HTMLElement>(selector),
  )) {
    const id = el.dataset.id;
    if (id) rowMap.set(id, el);
  }
  const currentIndex = currentId ? ids.indexOf(currentId) : -1;
  if (currentIndex === -1) return ids[0];
  const currentRow = rowMap.get(ids[currentIndex]);
  const pageHeight = container.clientHeight;
  if (!currentRow || pageHeight <= 0) return ids[currentIndex];

  const currentRect = currentRow.getBoundingClientRect();
  const currentCenter = currentRect.top + currentRect.height / 2;
  const maxScroll = Math.max(
    0,
    container.scrollHeight - container.clientHeight,
  );
  const delta =
    direction === "down"
      ? Math.min(pageHeight, maxScroll - container.scrollTop)
      : -Math.min(pageHeight, container.scrollTop);
  if (delta === 0) {
    return direction === "down" ? ids[ids.length - 1] : ids[0];
  }
  container.scrollTop += delta;

  let bestId: string | null = null;
  let bestDistance = Infinity;
  if (direction === "down") {
    for (let i = currentIndex + 1; i < ids.length; i++) {
      const row = rowMap.get(ids[i]);
      if (!row) continue;
      const rect = row.getBoundingClientRect();
      const distance = Math.abs(
        rect.top + rect.height / 2 - currentCenter,
      );
      if (distance < bestDistance) {
        bestDistance = distance;
        bestId = ids[i];
      }
    }
  } else {
    for (let i = currentIndex - 1; i >= 0; i--) {
      const row = rowMap.get(ids[i]);
      if (!row) continue;
      const rect = row.getBoundingClientRect();
      const distance = Math.abs(
        rect.top + rect.height / 2 - currentCenter,
      );
      if (distance < bestDistance) {
        bestDistance = distance;
        bestId = ids[i];
      }
    }
  }
  return bestId ?? ids[currentIndex];
}

/** 聚焦并滚动到列表中的指定行（按 data-id 匹配）。 */
export function focusListRow(
  container: HTMLElement | null,
  selector: string,
  id: string,
): void {
  if (!container) return;
  const row = Array.from(
    container.querySelectorAll<HTMLElement>(selector),
  ).find((el) => el.dataset.id === id);
  if (!row) return;
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: "nearest" });
}
