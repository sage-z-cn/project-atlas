import { PromptDialog } from "./PromptDialog";
import { usePromptStore } from "../store/prompt-store";

/**
 * 全局输入弹窗出口：由 prompt-store 的 prompt 状态驱动，挂在应用顶层
 * （panel App / commit App），任意组件用 `requestPrompt()` 即可弹出 webview
 * 内部的 PromptDialog，不再走 host 原生 showInputBox。
 */
export function GlobalPromptDialog() {
  const prompt = usePromptStore((s) => s.prompt);
  const cancelPrompt = usePromptStore((s) => s.cancelPrompt);
  const submitPrompt = usePromptStore((s) => s.submitPrompt);
  if (!prompt) return null;
  return (
    <PromptDialog
      key={prompt.id}
      title={prompt.title}
      label={prompt.label}
      initialValue={prompt.initialValue}
      placeholder={prompt.placeholder}
      confirmLabel={prompt.confirmLabel}
      cancelLabel={prompt.cancelLabel}
      busy={prompt.busy}
      error={prompt.error}
      onConfirm={(value) => void submitPrompt(value)}
      onCancel={cancelPrompt}
    />
  );
}
