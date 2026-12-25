import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bridge, bridgeWithProgress } from "../../shared/bridge";
import { t } from "../../shared/i18n";
import { requestConfirm } from "../../shared/store/confirm-store";
import { requestPrompt } from "../../shared/store/prompt-store";
import { gitErrorMessage } from "../../shared/utils/branchCheckout";
import { usePanelStore } from "../../shared/store/panel-store";
import type { Commit } from "../../shared/types/git";

// IntelliJ-style icons for commit context menu
function IconCopy() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect
        x="2.5"
        y="3.5"
        width="9"
        height="10"
        rx="1.5"
        stroke="currentColor"
      />
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M11 2h.6C12.37 2 13 2.63 13 3.4v.51c0 .03 0 .06 0 .09v7.55c.6-.44 1-1.15 1-1.95V3.4C14 2.07 12.93 1 11.6 1H6.4c-.8 0-1.51.39-1.95 1H6.4H11z"
        fill="currentColor"
      />
    </svg>
  );
}

function IconCherryPick() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="5" cy="11.5" r="2.5" stroke="currentColor" />
      <circle cx="10.5" cy="10.5" r="2.5" stroke="currentColor" />
      <path
        d="M5 9C5 6 4 4 7 2"
        stroke="currentColor"
        strokeLinecap="round"
        fill="none"
      />
      <path
        d="M10.5 8C10.5 5.5 11 4 8 2"
        stroke="currentColor"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  );
}

function IconRevert() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M5.85 1.85a.5.5 0 00-.7-.7L1.65 4.65 1.3 5l.35.35 3.5 3.5a.5.5 0 00.7-.7L3.21 5.5H10.5a3.5 3.5 0 010 7H5.5a.5.5 0 000 1h5a4.5 4.5 0 000-9H3.21l2.64-2.65z"
        fill="currentColor"
      />
    </svg>
  );
}

function IconBranch() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="4.5" cy="4" r="2" stroke="currentColor" />
      <path
        d="M4.5 11.5H8.5C9.6 11.5 10.5 10.6 10.5 9.5V8"
        stroke="currentColor"
      />
      <path d="M4.5 6.5V14.5" stroke="currentColor" strokeLinecap="round" />
      <circle cx="10.5" cy="6" r="2" stroke="currentColor" />
    </svg>
  );
}

function IconTag() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M3 2.5h4.5l6 6-4.5 4.5-6-6V2.5z" stroke="currentColor" />
      <circle cx="5.5" cy="5" r="1" fill="currentColor" />
    </svg>
  );
}

interface CommitContextMenuProps {
  x: number;
  y: number;
  commit: Commit;
  onClose: () => void;
  onCreateBranch?: (hash: string, defaultName: string) => void;
}

export function CommitContextMenu({
  x,
  y,
  commit,
  onClose,
  onCreateBranch,
}: CommitContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const currentBranch = usePanelStore((s) => s.currentBranch);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const [isRebasing, setIsRebasing] = useState(false);
  const [isMerging, setIsMerging] = useState(false);
  const [isCherryPicking, setIsCherryPicking] = useState(false);

  // Query rebase/merge/cherry-pick state to determine if Drop Commit should be disabled
  useEffect(() => {
    const fetchRepoState = async () => {
      try {
        const [rebaseState, mergeState, cherryPickState] = await Promise.all([
          bridge.request("getRebaseState") as Promise<{ isRebasing: boolean }>,
          bridge.request("getMergeState") as Promise<{ isMerging: boolean }>,
          bridge.request("getCherryPickState") as Promise<{
            isCherryPicking: boolean;
          }>,
        ]);
        setIsRebasing(rebaseState?.isRebasing ?? false);
        setIsMerging(mergeState?.isMerging ?? false);
        setIsCherryPicking(cherryPickState?.isCherryPicking ?? false);
      } catch {
        // If we can't determine state, leave as not disabled
      }
    };
    fetchRepoState();
  }, []);

  // Adjust position after first render
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    requestAnimationFrame(() => {
      const rect = menu.getBoundingClientRect();
      const viewportH = window.innerHeight;
      const viewportW = window.innerWidth;

      let top = y;
      let left = x;

      if (top + rect.height > viewportH) {
        const above = y - rect.height;
        if (above >= 4) {
          top = above;
        } else {
          top = Math.max(4, viewportH - rect.height - 4);
        }
      }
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
    const handleBlur = () => onClose();
    const handleScroll = (e: Event) => {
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

  const shortHash = commit.shortHash || commit.hash.slice(0, 8);

  const handleCopyHash = async () => {
    onClose();
    try {
      await bridge.request("copyToClipboard", { text: commit.hash });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyMessage = async () => {
    onClose();
    try {
      const message = commit.body
        ? `${commit.subject}\n\n${commit.body}`
        : commit.subject;
      await bridge.request("copyToClipboard", { text: message });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCherryPick = async () => {
    onClose();
    try {
      await bridgeWithProgress("cherryPick", { hash: commit.hash });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  /** Multi-select: cherry-pick every selected commit, oldest first. */
  const handleCherryPickRange = async () => {
    onClose();
    const selected = usePanelStore.getState().selectedCommitHashes;
    if (selected.length < 2) {
      usePanelStore.getState().setPanelError(t("Select at least 2 commits"));
      return;
    }
    const branchLabel = currentBranch || t("current branch");
    const confirmed = await requestConfirm({
      title: t("Cherry-Pick"),
      message: t(
        "Cherry-pick {0} commits onto '{1}'?\n\nCommits are applied oldest first. A conflict stops the sequence.",
        selected.length,
        branchLabel,
      ),
      confirmLabel: t("Cherry-Pick"),
    });
    if (!confirmed) return;

    try {
      // Each commit is a separate git process; scale the timeout with the
      // selection size so large ranges don't time out client-side while the
      // extension keeps applying commits in the background.
      const res = (await bridge.request(
        "cherryPickRange",
        { hashes: selected },
        { timeout: 30_000 + selected.length * 10_000 },
      )) as {
        success?: boolean;
        appliedHashes?: string[];
        total?: number;
        failedHash?: string;
        conflicted?: boolean;
        error?: string;
      };

      const applied = res.appliedHashes?.length ?? 0;
      const total = res.total ?? selected.length;

      if (res.failedHash) {
        const short = res.failedHash.slice(0, 8);
        if (res.conflicted) {
          void bridge.request("showInfoNotification", {
            message: t(
              "Cherry-pick applied {0}/{1}. Conflict at {2} — resolve to continue.",
              applied,
              total,
              short,
            ),
          });
          void bridge.request("openConflictsPanel");
        } else {
          usePanelStore
            .getState()
            .setPanelError(
              t(
                "Cherry-pick stopped after {0}/{1} commits at {2}: {3}",
                applied,
                total,
                short,
                res.error || t("Unknown error"),
              ),
            );
        }
        return;
      }

      void bridge.request("showInfoNotification", {
        message: t("Cherry-picked {0} commit(s)", applied),
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckoutRevision = async () => {
    onClose();
    try {
      await bridgeWithProgress("checkoutCommit", { hash: commit.hash });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetHard = async () => {
    onClose();
    const confirmed = await requestConfirm({
      title: t("Reset"),
      message: t("Reset '{0}' to {1} (hard)? This will discard all uncommitted changes.", currentBranch, shortHash),
      confirmLabel: t("Reset"),
    });
    if (!confirmed) return;
    try {
      await bridgeWithProgress("resetToCommit", {
        hash: commit.hash,
        mode: "hard",
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetMixed = async () => {
    onClose();
    try {
      await bridgeWithProgress("resetToCommit", {
        hash: commit.hash,
        mode: "mixed",
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetSoft = async () => {
    onClose();
    try {
      await bridgeWithProgress("resetToCommit", {
        hash: commit.hash,
        mode: "soft",
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevert = async () => {
    onClose();
    try {
      await bridgeWithProgress("revertCommit", { hash: commit.hash });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDropCommit = async () => {
    onClose();
    try {
      const confirmed = await requestConfirm({
        title: t("Drop Commit"),
        message: t("Drop commit {0} \"{1}\"?\n\nThis will remove the commit from history but keep its changes as unstaged modifications.\n\nThis operation cannot be undone.", shortHash, commit.subject),
        confirmLabel: t("Drop Commit"),
      });
      if (!confirmed) return;
      await bridgeWithProgress("dropCommit", { hash: commit.hash });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewBranch = () => {
    onClose();
    if (onCreateBranch) {
      onCreateBranch(commit.hash, "");
      return;
    }
    // No dialog handler provided: webview 内的 PromptDialog（从该提交建分支，不切换）。
    void requestPrompt({
      title: t("Create Branch"),
      label: t("Create new branch from {0}:", shortHash),
      placeholder: "branch-name",
      confirmLabel: t("Create"),
      onSubmit: async (branchName) => {
        try {
          await bridge.request("createBranchFromCommit", {
            branchName,
            hash: commit.hash,
          });
        } catch (err) {
          return gitErrorMessage(err);
        }
      },
    });
  };

  const handleNewTag = () => {
    onClose();
    // 轻量标签：只要名字。需要附注信息时走分支侧栏的 CreateTagDialog。
    void requestPrompt({
      title: t("Create Tag"),
      label: t("Create tag at {0}:", shortHash),
      placeholder: "tag-name",
      confirmLabel: t("Create"),
      onSubmit: async (tagName) => {
        try {
          await bridge.request("createTag", { tagName, hash: commit.hash });
        } catch (err) {
          return gitErrorMessage(err);
        }
      },
    });
  };

  const filter = usePanelStore((s) => s.filter);
  const selectCommit = usePanelStore((s) => s.selectCommit);

  const handleShowInGitLog = () => {
    onClose();
    // Clear file filter and select this commit in the full log
    usePanelStore.getState().setFilter({ file: "" });
    // After refresh, select this commit
    setTimeout(() => {
      selectCommit(commit.hash);
    }, 500);
  };

  // Drop Commit is disabled when in detached HEAD, rebasing, merging, or cherry-picking
  const isDropCommitDisabled =
    !currentBranch || isRebasing || isMerging || isCherryPicking;

  // Multi-select cherry-pick: only offered when the right-clicked commit is
  // part of a selection of 2+ commits (Ctrl/Shift click in the log list).
  const rangeSelection = usePanelStore((s) => s.selectedCommitHashes);
  const isInRangeSelection =
    rangeSelection.length > 1 && rangeSelection.includes(commit.hash);
  const rangeCount = isInRangeSelection ? rangeSelection.length : 0;

  const items: {
    label: string;
    action: () => void;
    separator?: boolean;
    icon?: React.ReactNode;
    disabled?: boolean;
  }[] = [
    {
      label: t("Copy Commit Message"),
      action: handleCopyMessage,
      icon: <IconCopy />,
    },
    {
      label: t("Copy Revision Number"),
      action: handleCopyHash,
      icon: <IconCopy />,
    },
    {
      label: isInRangeSelection
        ? t("Cherry-Pick (this commit only)")
        : t("Cherry-Pick"),
      action: handleCherryPick,
      icon: <IconCherryPick />,
    },
  ];

  if (isInRangeSelection) {
    items.push({
      label: t("Cherry-Pick {0} Commits", rangeCount),
      action: handleCherryPickRange,
      icon: <IconCherryPick />,
      disabled: isRebasing || isMerging || isCherryPicking,
    });
  }

  items.push(
    { label: "", action: () => {}, separator: true },
    { label: t("Checkout Revision"), action: handleCheckoutRevision },
    { label: "", action: () => {}, separator: true },
    {
      label: t("Reset Current Branch to Here (Mixed)..."),
      action: handleResetMixed,
      icon: <IconRevert />,
    },
    {
      label: t("Reset Current Branch to Here (Soft)..."),
      action: handleResetSoft,
      icon: <IconRevert />,
    },
    {
      label: t("Reset Current Branch to Here (Hard)..."),
      action: handleResetHard,
      icon: <IconRevert />,
    },
    { label: t("Revert Commit"), action: handleRevert, icon: <IconRevert /> },
    {
      label: t("Drop Commit"),
      action: handleDropCommit,
      icon: <IconRevert />,
      disabled: isDropCommitDisabled,
    },
    { label: "", action: () => {}, separator: true },
    { label: t("New Branch..."), action: handleNewBranch, icon: <IconBranch /> },
    { label: t("New Tag..."), action: handleNewTag, icon: <IconTag /> },
  );

  // Add "Show in Git Log" when file filter is active
  if (filter.file) {
    items.push({ label: "", action: () => {}, separator: true });
    items.push({
      label: t("Show in Git Log"),
      action: handleShowInGitLog,
      icon: <IconBranch />,
    });
  }

  const menu = (
    <div
      ref={menuRef}
      style={{
        position: "fixed",
        top: position ? position.top : -9999,
        left: position ? position.left : -9999,
        zIndex: 9999,
        background: "var(--vscode-menu-background, #1e1e1e)",
        border: "1px solid var(--vscode-menu-border, #454545)",
        borderRadius: 4,
        padding: "4px 0",
        minWidth: 200,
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
              padding: "6px 12px",
              cursor: item.disabled ? "default" : "pointer",
              opacity: item.disabled ? 0.5 : 1,
              color: "var(--vscode-menu-foreground, #ccc)",
              fontSize: "13px",
              whiteSpace: "nowrap",
              display: "flex",
              alignItems: "center",
              gap: 8,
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
            <span style={{ width: 16, flexShrink: 0, opacity: 0.7 }}>
              {item.icon ?? null}
            </span>
            {item.label}
          </div>
        ),
      )}
    </div>
  );

  return createPortal(menu, document.body);
}
