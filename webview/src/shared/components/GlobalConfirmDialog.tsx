import { ConfirmDialog } from "./ConfirmDialog";
import { useConfirmStore } from "../store/confirm-store";

/**
 * 全局确认弹窗出口：由 confirm-store 的 prompt 状态驱动，挂在应用顶层
 * （panel App），任意组件用 `requestConfirm()` 即可弹出 webview 内部的
 * ConfirmDialog，不再走 host 原生 showWarningMessage。
 *
 * 消息里的 `\n` 按换行渲染（原生 modal 支持多段说明），其余样式沿用
 * ConfirmDialog 的共享语言。
 */
export function GlobalConfirmDialog() {
  const prompt = useConfirmStore((s) => s.prompt);
  const settleConfirm = useConfirmStore((s) => s.settleConfirm);
  if (!prompt) return null;
  return (
    <ConfirmDialog
      key={prompt.id}
      title={prompt.title}
      message={<div style={{ whiteSpace: "pre-line" }}>{prompt.message}</div>}
      confirmLabel={prompt.confirmLabel}
      danger={prompt.danger ?? true}
      onConfirm={() => settleConfirm(true)}
      onCancel={() => settleConfirm(false)}
    />
  );
}