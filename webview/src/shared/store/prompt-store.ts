import { create } from "zustand";

/**
 * Webview 内部单输入弹窗的全局状态（替代 host 原生 showInputBox）。
 *
 * 面板里需要「问用户一个字符串」的地方不再回落到 VSCode 的输入框，而是在
 * webview 里渲染共享 PromptDialog：视觉与其余面板弹窗一致，也不打断 webview
 * 的焦点。
 *
 * 用法：组件内 `await requestPrompt({ title, confirmLabel })`，由挂在应用顶层
 * 的 GlobalPromptDialog 渲染并结算——确认返回 trim 后的输入值，取消
 * （Escape / 遮罩 / 取消按钮）返回 null。
 *
 * onSubmit 可选，用于把执行也纳入弹窗生命周期：执行期间弹窗忙碌；返回
 * string 视为失败提示（弹窗保持打开并显示，输入不丢），其余视为成功并关闭。
 */

export interface PromptOptions {
  /** 弹窗标题（已翻译）。 */
  title: string;
  /** 输入框上方说明（已翻译，可选）。 */
  label?: string;
  /** 初始值（重命名场景）；打开时全选，输入即替换。 */
  initialValue?: string;
  placeholder?: string;
  /** 确认按钮文案（已翻译）。 */
  confirmLabel: string;
  cancelLabel?: string;
  onSubmit?: (value: string) => Promise<string | void> | string | void;
}

interface PromptRequest extends PromptOptions {
  /** 单调递增，仅用作 React key，保证连续弹窗重新挂载。 */
  id: number;
  resolve: (value: string | null) => void;
  /** 校验/执行失败后的提示；非空时显示在输入框下方。 */
  error: string | null;
  /** onSubmit 执行中：控件禁用，Escape / 遮罩不关闭。 */
  busy: boolean;
}

interface PromptStore {
  prompt: PromptRequest | null;
  /** 弹出输入弹窗并等待用户选择。 */
  requestPrompt: (options: PromptOptions) => Promise<string | null>;
  /** 关闭弹窗并按取消结算挂起的 requestPrompt。仅由 GlobalPromptDialog 调用。 */
  cancelPrompt: () => void;
  /**
   * 确认：执行 onSubmit，失败写入 error 并保持打开，成功（或没有 onSubmit）
   * 则关闭并结算为输入值。仅由 GlobalPromptDialog 调用。
   */
  submitPrompt: (value: string) => Promise<void>;
}

let nextPromptId = 0;

export const usePromptStore = create<PromptStore>((set, get) => ({
  prompt: null,

  requestPrompt(options) {
    // 同一时刻只显示一个输入弹窗：新请求顶掉旧请求，旧请求按「取消」结算，
    // 避免旧 Promise 永久挂起。
    const previous = get().prompt;
    const id = ++nextPromptId;
    const promise = new Promise<string | null>((resolve) => {
      set({ prompt: { ...options, id, resolve, error: null, busy: false } });
    });
    previous?.resolve(null);
    return promise;
  },

  cancelPrompt() {
    const prompt = get().prompt;
    if (!prompt || prompt.busy) return;
    set({ prompt: null });
    prompt.resolve(null);
  },

  async submitPrompt(value) {
    const prompt = get().prompt;
    if (!prompt || prompt.busy) return;
    if (!prompt.onSubmit) {
      set({ prompt: null });
      prompt.resolve(value);
      return;
    }
    set({ prompt: { ...prompt, busy: true, error: null } });
    let result: string | void;
    try {
      result = await prompt.onSubmit(value);
    } catch (err) {
      result = err instanceof Error ? err.message : String(err);
    }
    // 执行期间被更新的请求顶掉：结果只属于旧请求，不再触碰当前弹窗。
    const current = get().prompt;
    if (!current || current.id !== prompt.id) return;
    if (typeof result === "string" && result) {
      set({ prompt: { ...current, busy: false, error: result } });
      return;
    }
    set({ prompt: null });
    prompt.resolve(value);
  },
}));

/** 组件内直接调用的输入弹窗入口（等价 usePromptStore.getState().requestPrompt）。 */
export function requestPrompt(options: PromptOptions): Promise<string | null> {
  return usePromptStore.getState().requestPrompt(options);
}
