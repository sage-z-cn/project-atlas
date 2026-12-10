import { create } from "zustand";
import type { ReactNode } from "react";

/**
 * Webview 内部确认弹窗的全局状态。
 *
 * 面板内的破坏性操作（删除分支/标签、reset、drop commit 等）不再回落到
 * host 的 `showConfirmMessage`（原生 showWarningMessage modal），而是在
 * webview 里渲染 ConfirmDialog：视觉与其余面板弹窗一致，且不打断
 * webview 的焦点/滚动。
 *
 * 用法：组件内 `await requestConfirm({ title, message, confirmLabel })`，
 * 由挂在应用顶层的 GlobalConfirmDialog 渲染并结算为 boolean。
 */

export interface ConfirmOptions {
  /** 弹窗标题（已翻译）。 */
  title: string;
  /** 消息正文（已翻译，支持任意节点）。 */
  message: ReactNode;
  /** 主按钮文案（已翻译）。 */
  confirmLabel: string;
  /** 主按钮走危险语言（errorForeground），默认 true。 */
  danger?: boolean;
}

interface ConfirmPrompt extends ConfirmOptions {
  /** 单调递增，仅用作 React key，保证连续弹窗重新挂载。 */
  id: number;
  resolve: (confirmed: boolean) => void;
}

interface ConfirmStore {
  prompt: ConfirmPrompt | null;
  /** 弹出确认弹窗，返回用户选择（确认 true / 取消 false）。 */
  requestConfirm: (options: ConfirmOptions) => Promise<boolean>;
  /** 关闭当前弹窗并结算挂起的 requestConfirm。仅由 GlobalConfirmDialog 调用。 */
  settleConfirm: (confirmed: boolean) => void;
}

let nextPromptId = 0;

export const useConfirmStore = create<ConfirmStore>((set, get) => ({
  prompt: null,

  requestConfirm(options) {
    // 同一时刻只显示一个确认弹窗：新请求顶掉旧请求，旧请求按「取消」结算，
    // 避免旧 Promise 永久挂起。
    const previous = get().prompt;
    const id = ++nextPromptId;
    const promise = new Promise<boolean>((resolve) => {
      set({ prompt: { ...options, id, resolve } });
    });
    previous?.resolve(false);
    return promise;
  },

  settleConfirm(confirmed) {
    const prompt = get().prompt;
    if (!prompt) return;
    set({ prompt: null });
    prompt.resolve(confirmed);
  },
}));

/** 组件内直接调用的确认入口（等价 useConfirmStore.getState().requestConfirm）。 */
export function requestConfirm(options: ConfirmOptions): Promise<boolean> {
  return useConfirmStore.getState().requestConfirm(options);
}