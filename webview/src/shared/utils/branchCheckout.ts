import { bridge } from "../bridge";
import { t } from "../i18n";
import { requestPrompt } from "../store/prompt-store";
import type { BranchInfo } from "../types/git";

/**
 * checkout / 建分支类请求的超时。大仓库切换分支要重写整个工作树，Windows
 * （含杀软实时扫描）上可远超 bridge 默认的 10s——超时会在 git 实际仍在执行、
 * 稍后必然成功时误报失败。与 commit / push / pull 的 60s 口径对齐。
 */
export const BRANCH_OP_TIMEOUT_MS = 60_000;

export interface AskBranchNameOptions {
  /** 已翻译的说明（为什么要换名字）。 */
  label: string;
  /** 建议的新分支名，同时作为初始值与占位符。 */
  suggestedName: string;
}

/** 询问新的本地分支名；null = 用户取消。由调用方注入对话框实现。 */
export type AskBranchName = (
  opts: AskBranchNameOptions,
) => Promise<string | null>;

/**
 * 默认的询问实现：webview 内部的全局 PromptDialog（不走 host 原生输入框）。
 */
export const promptBranchName: AskBranchName = ({ label, suggestedName }) =>
  requestPrompt({
    title: t("Check Out Remote Branch"),
    label,
    initialValue: suggestedName,
    placeholder: suggestedName,
    confirmLabel: t("Checkout"),
  });

/** 分支操作成功后通知宿主的变更原因：只有检出类操作会移动 HEAD。 */
export type BranchChangeReason = "checkout" | "other";

/**
 * 从 git 报错里取出正文：去掉 execFile 的命令行前缀，并逐行去掉
 * `fatal:` / `error:` 标签，保留全部行（含缩进的继续行，例如被覆盖的文件
 * 列表），避免多行报错只剩第一行。
 */
export function gitErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lines = raw.split("\n");
  const body = /^Command failed:/.test(lines[0] ?? "") ? lines.slice(1) : lines;
  const text = body
    .map((line) => line.replace(/^\s*(?:fatal|error):\s*/, ""))
    .join("\n")
    .trim();
  return text || raw;
}

/**
 * 把「切到 branch」落成具体的 git 操作。commit 面板与日志面板的分支切换
 * 共用这一套判定：
 *
 * - 本地分支 → `checkoutBranch`
 * - 远程分支，且已有同名本地分支 → 切到该本地分支。同名分支的 strip 远程
 *   前缀规则与 `git checkout origin/x` 的 DWIM 一致；若同名本地分支跟踪的是
 *   另一个 remote（点 upstream/master 却会落到跟踪 origin/master 的 master
 *   上），改为询问新的本地分支名，从所选远程分支新建。
 * - 远程分支，且没有同名本地分支 → 以它为起点新建同名本地分支并切换
 *   （起点是远程跟踪分支时 git 会自动建立跟踪关系）。
 *
 * localBranches 是调用方已加载的全量本地分支；repoPath 为空时作用于当前
 * 仓库。返回是否真的执行了操作（用户在询问新名时取消返回 false）。
 */
export async function checkoutBranch(
  branch: BranchInfo,
  localBranches: BranchInfo[],
  askName: AskBranchName,
  repoPath?: string | null,
): Promise<boolean> {
  const request = (
    command: "checkoutBranch" | "createBranch",
    params: Record<string, unknown>,
  ) =>
    bridge.request(
      command,
      repoPath ? { ...params, repoPath } : params,
      { timeout: BRANCH_OP_TIMEOUT_MS },
    );

  if (!branch.isRemote) {
    await request("checkoutBranch", { branchName: branch.name });
    return true;
  }

  const slashIdx = branch.name.indexOf("/");
  const remoteName = branch.name.substring(0, slashIdx);
  const localName = branch.name.substring(slashIdx + 1);
  const local = localBranches.find((b) => !b.isRemote && b.name === localName);

  if (!local) {
    await request("createBranch", {
      newBranchName: localName,
      startPoint: branch.name,
      checkout: true,
    });
    return true;
  }

  const upstreamSlash = local.upstream?.indexOf("/") ?? -1;
  const localRemote =
    local.upstream && upstreamSlash !== -1
      ? local.upstream.substring(0, upstreamSlash)
      : undefined;

  if (!localRemote || localRemote === remoteName) {
    await request("checkoutBranch", { branchName: localName });
    return true;
  }

  const newName = await askName({
    label: t(
      "Local branch '{0}' tracks '{1}', not '{2}'. Enter a new local branch name to check out '{2}':",
      localName,
      local.upstream!,
      branch.name,
    ),
    suggestedName: `${remoteName}-${localName}`,
  });
  // 取消：什么也不做。
  if (newName === null) return false;
  // 用户原样输回了已存在的本地分支名：按切到它处理。
  if (newName === localName) {
    await request("checkoutBranch", { branchName: localName });
    return true;
  }
  await request("createBranch", {
    newBranchName: newName,
    startPoint: branch.name,
    checkout: true,
  });
  return true;
}
