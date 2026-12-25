import { useEffect, useRef, useState } from "react";
import { bridge, bridgeWithProgress } from "../bridge";
import { t } from "../i18n";
import { requestConfirm } from "../store/confirm-store";
import { requestPrompt } from "../store/prompt-store";
import {
  checkoutBranch,
  gitErrorMessage,
  promptBranchName,
  type BranchChangeReason,
} from "../utils/branchCheckout";
import type { BranchInfo } from "../types/git";

/**
 * 把某个远程的 URL 复制到剪贴板。分支右键菜单与远程目录右键菜单共用；
 * repoPath 缺省时作用于当前仓库。
 */
export async function copyRemoteUrl(
  remoteName: string,
  onError: (message: string) => void,
  repoPath?: string | null,
): Promise<void> {
  try {
    const res = (await bridge.request("getRemoteUrl", {
      remote: remoteName,
      ...(repoPath ? { repoPath } : {}),
    })) as { url?: string };
    const url = res?.url;
    if (url) {
      await bridge.request("copyToClipboard", { text: url });
      void bridge.request("showInfoNotification", {
        message: t("Copied remote URL of {0}", remoteName),
      });
    } else {
      onError(t("No remote URL configured for {0}", remoteName));
    }
  } catch (err) {
    onError(gitErrorMessage(err));
  }
}

export interface BranchContextMenuProps {
  x: number;
  y: number;
  branch: BranchInfo;
  currentBranch: string;
  /** 该仓库的全量分支：检出判定、同名本地分支查找用。 */
  branches: BranchInfo[];
  /** 操作目标仓库；缺省 = 当前仓库。 */
  repoPath?: string | null;
  onClose: () => void;
  /** 「New Branch from 'x'...」：由宿主打开自己的新建分支对话框。 */
  onCreateBranch: (startPoint: string, defaultName: string) => void;
  /**
   * 打开设置上游的选择弹窗：remote = 为本地分支挑远程跟踪分支；
   * local = 为远程跟踪分支挑跟踪它的本地分支。
   */
  onPickUpstream: (mode: "remote" | "local", branch: BranchInfo) => void;
  /** 错误上报（面板错误横幅 / 浮层内的错误条）。 */
  onError: (message: string) => void;
  /** 任一修改操作成功后回调。侧栏靠 gitStateChanged 事件刷新可不传；浮层
   *  的分支列表是自己拉的，靠它触发重拉。reason 区分检出类操作与其它操作
   *  （宿主只对检出重置 amend）。 */
  onChanged?: (reason: BranchChangeReason) => void;
  /** 分支被删除后通知（侧栏用它清掉指向该分支的筛选）。 */
  onBranchDeleted?: (branchName: string) => void;
  /**
   * 是否提供「Push...」。推送面板只能作用于当前仓库，对非当前仓库的分支
   * 要隐藏这一项；缺省 true。
   */
  canPush?: boolean;
  /**
   * 根元素挂载/卸载回调。宿主的浮层用它把菜单登记为「点击不算点浮层外部」
   * 的区域——菜单 portal 在浮层 DOM 之外，不登记的话点菜单项会先关掉浮层。
   */
  rootRef?: (el: HTMLDivElement | null) => void;
}

/**
 * 分支右键菜单（webview 内，自包含行内样式 + VSCode 主题变量）。日志面板
 * 侧栏的分支树与 repo chip 分支切换浮层共用同一个组件：菜单项、顺序、
 * 确认弹窗与报错去向完全一致，只通过 props 区分宿主（分支数据来源、目标
 * 仓库、错误与刷新的上报方式）。
 *
 * 菜单项本身不聚焦，点击任意项后由该项的 action 自行 onClose。需要用户
 * 再输入的步骤（重命名、检出远程分支时另起名字）走 webview 内的
 * PromptDialog；危险动作走 ConfirmDialog。
 */
export function BranchContextMenu({
  x,
  y,
  branch,
  currentBranch,
  branches,
  repoPath,
  onClose,
  onCreateBranch,
  onPickUpstream,
  onError,
  onChanged,
  onBranchDeleted,
  canPush = true,
  rootRef,
}: BranchContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);

  // Adjust position after first render to keep menu within viewport
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;

    // Use requestAnimationFrame to ensure the menu is rendered and measurable
    requestAnimationFrame(() => {
      const rect = menu.getBoundingClientRect();
      const viewportH = window.innerHeight;
      const viewportW = window.innerWidth;

      let top = y;
      let left = x;

      // If menu overflows bottom, show above cursor or clamp to bottom
      if (top + rect.height > viewportH) {
        // Try showing above the click point
        const above = y - rect.height;
        if (above >= 4) {
          top = above;
        } else {
          top = Math.max(4, viewportH - rect.height - 4);
        }
      }
      // If menu overflows right
      if (left + rect.width > viewportW) {
        left = Math.max(4, viewportW - rect.width - 4);
      }

      setPosition({ top, left });
    });
  }, [x, y]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const handleBlur = () => {
      onClose();
    };
    const handleScroll = (e: Event) => {
      // Only close if scroll happens outside the menu itself
      if (
        menuRef.current &&
        e.target instanceof Node &&
        !menuRef.current.contains(e.target)
      ) {
        onClose();
      }
    };
    const handleContextMenu = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    // Use capture phase to intercept clicks before any other handler
    document.addEventListener("mousedown", handleClickOutside, true);
    document.addEventListener("contextmenu", handleContextMenu, true);
    document.addEventListener("keydown", handleEscape);
    window.addEventListener("blur", handleBlur);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleBlur);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside, true);
      document.removeEventListener("contextmenu", handleContextMenu, true);
      document.removeEventListener("keydown", handleEscape);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleBlur);
    };
  }, [onClose]);

  const isCurrent = branch.name === currentBranch;

  /** 给请求参数带上目标仓库（缺省 = 当前仓库，与宿主原有调用一致）。 */
  const withRepo = (params: Record<string, unknown>): Record<string, unknown> =>
    repoPath ? { ...params, repoPath } : params;
  const reportError = (err: unknown) => onError(gitErrorMessage(err));

  const handleCheckout = async () => {
    onClose();
    try {
      // 判定与请求见 shared/utils/branchCheckout：本地分支直接切；远程分支
      // 按同名本地分支是否存在决定「切到本地」还是「从远程新建并跟踪」；
      // 同名本地分支跟踪着别的 remote 时，用 webview 内的 PromptDialog 询问
      // 新的本地分支名。
      const changed = await checkoutBranch(
        branch,
        branches.filter((b) => !b.isRemote),
        promptBranchName,
        repoPath,
      );
      if (changed) onChanged?.("checkout");
    } catch (err) {
      reportError(err);
    }
  };

  const handleNewBranch = () => {
    // For remote branches like "origin/stg", strip the remote prefix for the default name
    const defaultName = branch.isRemote
      ? branch.name.substring(branch.name.indexOf("/") + 1)
      : branch.name;
    onCreateBranch(branch.name, defaultName);
  };

  const handleDelete = async () => {
    onClose();
    const confirmed = await requestConfirm({
      title: t("Delete Branch"),
      message: t("Delete branch '{0}'?", branch.name),
      confirmLabel: t("Delete"),
    });
    if (!confirmed) return;
    const deleted = () => {
      onBranchDeleted?.(branch.name);
      onChanged?.("other");
    };
    try {
      await bridgeWithProgress(
        "deleteBranch",
        withRepo({
          branchName: branch.name,
          isRemote: branch.isRemote,
          force: false,
        }),
      );
      deleted();
    } catch (err) {
      // 远端分支删除失败（受保护分支、权限、网络等）没有「强制删除」这条
      // 退路，直接把 git 的报错显示出来。
      if (branch.isRemote) {
        reportError(err);
        return;
      }
      // If normal delete fails (unmerged), ask for force delete
      const forceConfirmed = await requestConfirm({
        title: t("Delete Branch"),
        message: t(
          "Branch '{0}' is not fully merged. Force delete?",
          branch.name,
        ),
        confirmLabel: t("Force Delete"),
      });
      if (forceConfirmed) {
        try {
          await bridgeWithProgress(
            "deleteBranch",
            withRepo({
              branchName: branch.name,
              isRemote: branch.isRemote,
              force: true,
            }),
          );
          deleted();
        } catch (err2) {
          reportError(err2);
        }
      }
    }
  };

  const handleRename = () => {
    onClose();
    void requestPrompt({
      title: t("Rename Branch"),
      label: t("Rename branch '{0}' to:", branch.name),
      initialValue: branch.name,
      placeholder: "branch-name",
      confirmLabel: t("Rename"),
      onSubmit: async (newName) => {
        // 名字没变：无事可做，关弹窗即可。
        if (newName === branch.name) return;
        try {
          await bridge.request(
            "renameBranch",
            withRepo({ oldName: branch.name, newName }),
          );
        } catch (err) {
          return gitErrorMessage(err);
        }
        onChanged?.("other");
      },
    });
  };

  const handlePush = async () => {
    onClose();
    try {
      // 直接打开 PushPanel（含 rebase/merge 入口、force push 菜单），
      // 替代原本简化的 PushDialog。branch 可能不是当前分支，后端
      // openPushPanel handler 会以此参数覆盖当前分支。
      await bridge.request("openPushPanel", withRepo({ branchName: branch.name }));
    } catch (err) {
      reportError(err);
    }
  };

  const handleCopyRemoteUrl = () => {
    onClose();
    const remoteName = branch.name.substring(0, branch.name.indexOf("/"));
    void copyRemoteUrl(remoteName, onError, repoPath);
  };

  const handleUpdate = async () => {
    onClose();
    try {
      await bridgeWithProgress(
        "pullBranch",
        withRepo({ branchName: branch.name }),
      );
      onChanged?.("other");
    } catch (err) {
      reportError(err);
    }
  };

  const handleMerge = async () => {
    onClose();
    const confirmed = await requestConfirm({
      title: t("Merge"),
      message: t("Merge '{0}' into '{1}'?", branch.name, currentBranch),
      confirmLabel: t("Merge"),
    });
    if (!confirmed) return;
    try {
      await bridgeWithProgress(
        "mergeBranch",
        withRepo({ branchName: branch.name }),
      );
      onChanged?.("other");
    } catch (err) {
      reportError(err);
    }
  };

  const handleRebase = async () => {
    onClose();
    const confirmed = await requestConfirm({
      title: t("Rebase"),
      message: t("Rebase '{0}' onto '{1}'?", currentBranch, branch.name),
      confirmLabel: t("Rebase"),
    });
    if (!confirmed) return;
    try {
      await bridgeWithProgress("rebaseBranch", withRepo({ onto: branch.name }));
      onChanged?.("other");
    } catch (err) {
      reportError(err);
    }
  };

  const handleCheckoutAndRebase = async () => {
    onClose();
    try {
      await bridgeWithProgress(
        "checkoutAndRebase",
        withRepo({ branchToCheckout: branch.name, rebaseOnto: currentBranch }),
      );
      onChanged?.("checkout");
    } catch (err) {
      reportError(err);
    }
  };

  /** Local branch: pick a remote-tracking branch in the webview picker, then set upstream. */
  const handleSetUpstream = () => {
    onClose();
    onPickUpstream("remote", branch);
  };

  const handleUnsetUpstream = async () => {
    onClose();
    if (branch.upstream) {
      const confirmed = await requestConfirm({
        title: t("Unset Upstream"),
        message: t(
          "Unset upstream for '{0}' (currently '{1}')?",
          branch.name,
          branch.upstream,
        ),
        confirmLabel: t("Unset Upstream"),
      });
      if (!confirmed) return;
    }
    try {
      await bridgeWithProgress(
        "unsetBranchUpstream",
        withRepo({ branchName: branch.name }),
      );
      onChanged?.("other");
    } catch (err) {
      reportError(err);
    }
  };

  /** Remote branch: pick the local branch that should track it in the webview picker. */
  const handleTrackAsUpstream = () => {
    onClose();
    onPickUpstream("local", branch);
  };

  /** Remote branch with a same-named local branch: set tracking directly. */
  const handleTrackMatchingLocal = async (localName: string) => {
    onClose();
    try {
      await bridgeWithProgress(
        "setBranchUpstream",
        withRepo({ branchName: localName, remoteBranch: branch.name }),
      );
      onChanged?.("other");
    } catch (err) {
      reportError(err);
    }
  };

  const items: {
    label: string;
    action: () => void;
    disabled?: boolean;
    separator?: boolean;
  }[] = [];

  if (!isCurrent) {
    items.push({ label: t("Checkout"), action: () => void handleCheckout() });
  }
  items.push({
    label: t("New Branch from '{0}'...", branch.name),
    action: handleNewBranch,
  });
  if (!isCurrent) {
    items.push({
      label: t("Checkout and Rebase onto '{0}'", currentBranch),
      action: () => void handleCheckoutAndRebase(),
    });
  }

  if (!isCurrent) {
    items.push({ label: "", action: () => {}, separator: true });
    items.push({
      label: t("Rebase '{0}' onto '{1}'", currentBranch, branch.name),
      action: () => void handleRebase(),
    });
    items.push({
      label: t("Merge '{0}' into '{1}'", branch.name, currentBranch),
      action: () => void handleMerge(),
    });
  }

  if (!isCurrent) {
    items.push({ label: "", action: () => {}, separator: true });
    if (!branch.isRemote) {
      items.push({ label: t("Rename..."), action: handleRename });
    }
    items.push({ label: t("Delete"), action: () => void handleDelete() });
  }

  if (!branch.isRemote) {
    items.push({ label: "", action: () => {}, separator: true });
    items.push({
      label: branch.upstream
        ? t("Change Upstream...")
        : t("Set Upstream..."),
      action: handleSetUpstream,
    });
    if (branch.upstream) {
      items.push({
        label: t("Unset Upstream"),
        action: () => void handleUnsetUpstream(),
      });
    }
    items.push({ label: "", action: () => {}, separator: true });
    items.push({ label: t("Update"), action: () => void handleUpdate() });
    if (canPush) {
      items.push({ label: t("Push..."), action: () => void handlePush() });
    }
  }

  if (branch.isRemote) {
    const slashIdx = branch.name.indexOf("/");
    const shortName =
      slashIdx > 0 ? branch.name.substring(slashIdx + 1) : branch.name;
    const matchingLocal = branches.find(
      (b) => !b.isRemote && b.name === shortName,
    );

    items.push({ label: "", action: () => {}, separator: true });
    if (matchingLocal) {
      items.push({
        label: t("Track '{0}' to '{1}'", shortName, branch.name),
        action: () => void handleTrackMatchingLocal(shortName),
      });
    }
    items.push({
      label: t("Track as Upstream for Local Branch..."),
      action: handleTrackAsUpstream,
    });
    items.push({ label: "", action: () => {}, separator: true });
    items.push({ label: t("Copy Remote URL"), action: handleCopyRemoteUrl });
  }

  if (items.length === 0) return null;

  return (
    <div
      ref={(el) => {
        menuRef.current = el;
        rootRef?.(el);
      }}
      // 菜单项不聚焦：阻止 mousedown 把焦点挪到 body，宿主（如分支切换浮层
      // 的筛选框）在菜单关闭后还能接着用键盘。
      onMouseDown={(e) => e.preventDefault()}
      style={{
        position: "fixed",
        top: position ? position.top : -9999,
        left: position ? position.left : -9999,
        zIndex: 9999,
        background: "var(--vscode-menu-background, #1e1e1e)",
        border: "1px solid var(--vscode-menu-border, #454545)",
        borderRadius: 4,
        padding: "4px 0",
        minWidth: 160,
        maxHeight: "calc(100vh - 8px)",
        overflowY: "auto",
        boxShadow: "0 4px 16px rgba(0,0,0,0.3)",
        visibility: position ? "visible" : "hidden",
      }}
    >
      {items.map((item, i) =>
        item.separator ? (
          <div
            key={`sep-${i}`}
            style={{
              height: 1,
              background: "var(--vscode-menu-separatorBackground, #454545)",
              margin: "4px 0",
            }}
          />
        ) : (
          <div
            key={item.label}
            onClick={item.disabled ? undefined : item.action}
            style={{
              padding: "6px 16px",
              cursor: item.disabled ? "default" : "pointer",
              opacity: item.disabled ? 0.5 : 1,
              color: "var(--vscode-menu-foreground, #ccc)",
              fontSize: "13px",
              whiteSpace: "nowrap",
            }}
            onMouseEnter={(e) => {
              if (!item.disabled) {
                (e.currentTarget as HTMLElement).style.background =
                  "var(--vscode-list-hoverBackground, #2a2d2e)";
                (e.currentTarget as HTMLElement).style.color =
                  "var(--vscode-menu-selectionForeground, #fff)";
              }
            }}
            onMouseLeave={(e) => {
              (e.currentTarget as HTMLElement).style.background = "transparent";
              (e.currentTarget as HTMLElement).style.color =
                "var(--vscode-menu-foreground, #ccc)";
            }}
          >
            {item.label}
          </div>
        ),
      )}
    </div>
  );
}
