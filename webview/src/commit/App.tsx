import { useCallback, useEffect, useState } from "react";
import { bridge } from "../shared/bridge";
import { EmptyRepoState } from "../shared/components/EmptyRepoState";
import { RepoSelector } from "../shared/components/RepoSelector";
import { GlobalPromptDialog } from "../shared/components/GlobalPromptDialog";
import { GlobalConfirmDialog } from "../shared/components/GlobalConfirmDialog";
import { t } from "../shared/i18n";
import { Tooltip } from "../shared/components/Tooltip";
import "../shared/components/Tooltip.css";
import { useCommitStore } from "../shared/store/commit-store";
import { CommitTab } from "./components/CommitTab";
import { StashTab } from "./components/StashTab";
import { NewVersionTab } from "./components/NewVersionTab";
import { ReleaseTab } from "./components/ReleaseTab";
import { StashPromptModal } from "./components/StashPromptModal";
import { GitConfirmDialog } from "./components/GitConfirmDialog";
import { StageConfirmDialog } from "./components/StageConfirmDialog";
import { PushRejectedDialog } from "../shared/components/PushRejectedDialog";
import { SyncReposModal } from "./components/SyncReposModal";
import { MessageBanner } from "./components/MessageBanner";
import CommitIcon from "~icons/codicon/git-commit";
import StashIcon from "~icons/codicon/archive";
import TagIcon from "~icons/codicon/tag";
import RocketIcon from "~icons/codicon/rocket";
import "./commit.css";
import { useDelayedVisible } from "../shared/hooks/useDelayedVisible";
import "./commit-vscode.css";

function ProgressBar({ visible }: { visible: boolean }) {
  const shown = useDelayedVisible(visible);
  return (
    <div className={`commit-progress-bar ${shown ? "" : "hidden"}`}>
      {shown && <div className="commit-progress-bar-inner" />}
    </div>
  );
}

// 共享的 git 状态事件订阅：RebaseBanner / CherryPickBanner / MergeBanner 都需要
// 在 gitStateChanged/commitStateChanged 时重新拉取自身状态。与其各挂一个
// bridge.onEvent 订阅（同一事件触发 3 个独立分发轮），不如用单个模块级订阅
// 向所有已注册回调扇出；最后一个回调取消订阅时才拆掉底层订阅。
type GitStateCallback = () => void;
const gitStateCallbacks = new Set<GitStateCallback>();
let gitStateUnsubscribe: (() => void) | null = null;
function subscribeGitStateChanged(callback: GitStateCallback): () => void {
  gitStateCallbacks.add(callback);
  if (!gitStateUnsubscribe) {
    gitStateUnsubscribe = bridge.onEvent((event) => {
      if (event === "gitStateChanged" || event === "commitStateChanged") {
        for (const cb of gitStateCallbacks) cb();
      }
    });
  }
  return () => {
    gitStateCallbacks.delete(callback);
    if (gitStateCallbacks.size === 0 && gitStateUnsubscribe) {
      gitStateUnsubscribe();
      gitStateUnsubscribe = null;
    }
  };
}

interface RebaseState {
  isRebasing: boolean;
  branchName?: string;
  step?: number;
  totalSteps?: number;
}

function RebaseBanner() {
  const [state, setState] = useState<RebaseState>({ isRebasing: false });
  const [loading, setLoading] = useState(false);

  const fetchState = useCallback(async () => {
    try {
      const result = (await bridge.request("getRebaseState")) as RebaseState;
      setState(result);
    } catch {
      setState({ isRebasing: false });
    }
  }, []);

  useEffect(() => {
    fetchState();
    const unsub = subscribeGitStateChanged(() => fetchState());
    return unsub;
  }, [fetchState]);

  const handleAction = useCallback(
    async (action: "continue" | "abort" | "skip") => {
      setLoading(true);
      try {
        await bridge.request("rebaseAction", { action });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        useCommitStore.getState().setCommitError(msg);
      } finally {
        setLoading(false);
        fetchState();
      }
    },
    [fetchState],
  );

  if (!state.isRebasing) return null;

  const label = state.branchName
    ? t("Rebasing {0}", state.branchName)
    : t("Rebasing");
  const progress =
    state.step && state.totalSteps
      ? t(" ({0}/{1})", state.step, state.totalSteps)
      : "";

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "6px 12px",
        background: "var(--vscode-inputValidation-infoBackground, #e8f5e9)",
        borderBottom:
          "1px solid var(--vscode-inputValidation-infoBorder, #c8e6c9)",
        fontSize: 12,
        flexShrink: 0,
      }}
    >
      <span style={{ fontSize: 14 }}>⚠️</span>
      <span style={{ fontWeight: 600, flex: 1, color: "var(--app-fg, #ccc)" }}>
        {label}
        {progress}
      </span>
      <Tooltip text={t("Continue Rebase (git rebase --continue)")}>
        <div
          role="button"
          tabIndex={0}
          aria-disabled={loading}
          onClick={() => !loading && handleAction("continue")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (!loading) handleAction("continue");
            }
          }}
          className="rebase-action-btn rebase-continue"
        >
          {/* JetBrains official expui double chevron >> icon */}
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M2.5 11.5L6 8L2.5 4.5"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M8.5 11.5L12 8L8.5 4.5"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </Tooltip>
      <Tooltip text={t("Abort Rebase (git rebase --abort)")}>
        <div
          role="button"
          tabIndex={0}
          aria-disabled={loading}
          onClick={() => !loading && handleAction("abort")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (!loading) handleAction("abort");
            }
          }}
          className="rebase-action-btn rebase-abort"
        >
          {/* JetBrains official expui/vcs/abort × icon */}
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M4 12L12 4M12 12L4 4"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </Tooltip>
    </div>
  );
}

interface MergeStateInfo {
  isMerging: boolean;
  mergeHead?: string;
  mergeMsg?: string;
}

interface CherryPickStateInfo {
  isCherryPicking: boolean;
  cherryPickHead?: string;
}

function CherryPickBanner() {
  const [state, setState] = useState<CherryPickStateInfo>({
    isCherryPicking: false,
  });
  const [loading, setLoading] = useState(false);

  const fetchState = useCallback(async () => {
    try {
      const result = (await bridge.request(
        "getCherryPickState",
      )) as CherryPickStateInfo;
      setState(result);
    } catch {
      setState({ isCherryPicking: false });
    }
  }, []);

  useEffect(() => {
    fetchState();
    const unsub = subscribeGitStateChanged(() => fetchState());
    return unsub;
  }, [fetchState]);

  const handleAction = useCallback(
    async (action: "continue" | "abort" | "skip") => {
      setLoading(true);
      try {
        await bridge.request("cherryPickAction", { action });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        useCommitStore.getState().setCommitError(msg);
      } finally {
        setLoading(false);
        fetchState();
      }
    },
    [fetchState],
  );

  if (!state.isCherryPicking) return null;

  const shortHash = state.cherryPickHead
    ? state.cherryPickHead.substring(0, 7)
    : "";
  const label = shortHash
    ? t("Cherry-picking {0}", shortHash)
    : t("Cherry-picking");

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "6px 12px",
        background: "var(--vscode-inputValidation-warningBackground, #352a05)",
        borderBottom:
          "1px solid var(--vscode-inputValidation-warningBorder, #665500)",
        fontSize: 12,
        flexShrink: 0,
      }}
    >
      <span style={{ fontSize: 14 }}>🍒</span>
      <span style={{ fontWeight: 600, flex: 1, color: "var(--app-fg, #ccc)" }}>
        {label}
      </span>
      <Tooltip text={t("Continue Cherry-pick (git cherry-pick --continue)")}>
        <div
          role="button"
          tabIndex={0}
          aria-disabled={loading}
          onClick={() => !loading && handleAction("continue")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (!loading) handleAction("continue");
            }
          }}
          className="rebase-action-btn rebase-continue"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M2.5 11.5L6 8L2.5 4.5"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M8.5 11.5L12 8L8.5 4.5"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </Tooltip>
      <Tooltip text={t("Skip Cherry-pick (git cherry-pick --skip)")}>
        <div
          role="button"
          tabIndex={0}
          aria-disabled={loading}
          onClick={() => !loading && handleAction("skip")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (!loading) handleAction("skip");
            }
          }}
          className="rebase-action-btn rebase-continue"
          style={{ background: "var(--vscode-statusBarItem-warningBackground, #fb8c00)" }}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M5 4L11 8L5 12"
              stroke="var(--vscode-statusBarItem-warningForeground, #000)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </Tooltip>
      <Tooltip text={t("Abort Cherry-pick (git cherry-pick --abort)")}>
        <div
          role="button"
          tabIndex={0}
          aria-disabled={loading}
          onClick={() => !loading && handleAction("abort")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (!loading) handleAction("abort");
            }
          }}
          className="rebase-action-btn rebase-abort"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M4 12L12 4M12 12L4 4"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </Tooltip>
    </div>
  );
}

function MergeBanner() {
  const [state, setState] = useState<MergeStateInfo>({ isMerging: false });
  const [loading, setLoading] = useState(false);

  const fetchState = useCallback(async () => {
    try {
      const result = (await bridge.request("getMergeState")) as MergeStateInfo;
      setState(result);
    } catch {
      setState({ isMerging: false });
    }
  }, []);

  useEffect(() => {
    fetchState();
    const unsub = subscribeGitStateChanged(() => fetchState());
    return unsub;
  }, [fetchState]);

  const handleContinue = useCallback(async () => {
    setLoading(true);
    try {
      // Check if there are unresolved conflicts
      const conflicts = (await bridge.request("getConflictFiles")) as string[];
      if (conflicts && conflicts.length > 0) {
        // Open conflicts panel to let user resolve
        await bridge.request("openConflictsPanel");
      } else {
        // All conflicts resolved, commit
        await bridge.request("mergeAction", { action: "continue" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      useCommitStore.getState().setCommitError(msg);
    } finally {
      setLoading(false);
      fetchState();
    }
  }, [fetchState]);

  const handleAbort = useCallback(async () => {
    setLoading(true);
    try {
      await bridge.request("mergeAction", { action: "abort" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      useCommitStore.getState().setCommitError(msg);
    } finally {
      setLoading(false);
      fetchState();
    }
  }, [fetchState]);

  if (!state.isMerging) return null;

  // Parse branch name from merge message like "Merge branch 'feature' into main"
  let label = t("Merging");
  if (state.mergeMsg) {
    const match = state.mergeMsg.match(
      /Merge (?:branch '([^']+)'|remote-tracking branch '([^']+)')/,
    );
    if (match) {
      label = t("Merging {0}", match[1] || match[2] || "");
    }
  }

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "6px 12px",
        background: "var(--vscode-inputValidation-infoBackground, #e8f5e9)",
        borderBottom:
          "1px solid var(--vscode-inputValidation-infoBorder, #c8e6c9)",
        fontSize: 12,
        flexShrink: 0,
      }}
    >
      <span style={{ fontSize: 14 }}>⚠️</span>
      <span style={{ fontWeight: 600, flex: 1, color: "var(--app-fg, #ccc)" }}>
        {label}
      </span>
      <Tooltip text={t("Resolve Conflicts")} position="top">
        <div
          role="button"
          tabIndex={0}
          aria-disabled={loading}
          onClick={() => !loading && handleContinue()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (!loading) handleContinue();
            }
          }}
          className="rebase-action-btn rebase-continue"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M2.5 11.5L6 8L2.5 4.5"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M8.5 11.5L12 8L8.5 4.5"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </Tooltip>
      <Tooltip text={t("Abort Merge (git merge --abort)")} position="top">
        <div
          role="button"
          tabIndex={0}
          aria-disabled={loading}
          onClick={() => !loading && handleAbort()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (!loading) handleAbort();
            }
          }}
          className="rebase-action-btn rebase-abort"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M4 12L12 4M12 12L4 4"
                stroke="var(--vscode-button-foreground, #ffffff)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </Tooltip>
    </div>
  );
}

/** skipPushConfirmation 流程下 push 被拒的 Rebase/Merge 选择弹窗，由
 *  commit-store 的 pushRejected 状态驱动，任意 tab 均可弹出。 */
function PushRejectedModal() {
  const pushRejected = useCommitStore((s) => s.pushRejected);
  const pushResolveBusy = useCommitStore((s) => s.pushResolveBusy);
  const resolvePushRejected = useCommitStore((s) => s.resolvePushRejected);
  const setPushRejected = useCommitStore((s) => s.setPushRejected);
  if (!pushRejected) return null;
  return (
    <PushRejectedDialog
      branchName={pushRejected.branchName}
      busy={pushResolveBusy}
      error={pushRejected.pushError ?? null}
      onRebase={() => void resolvePushRejected("rebase")}
      onMerge={() => void resolvePushRejected("merge")}
      onCancel={() => setPushRejected(null)}
    />
  );
}

export function CommitApp() {
  // Field-level subscriptions — a whole-store subscription here would re-render
  // the active tab (and its file list) on every keystroke / highlight change.
  const activeTab = useCommitStore((s) => s.activeTab);
  const setActiveTab = useCommitStore((s) => s.setActiveTab);
  const loading = useCommitStore((s) => s.loading);
  const repos = useCommitStore((s) => s.repos);
  const repoInitialized = useCommitStore((s) => s.repoInitialized);

  // Ready handshake: query the host for the current repo + repo list, then
  // fetch changes/stashes against that repo. Replaces the previous
  // unconditional fetch trio — we can no longer assume a default repo now that
  // multiple repos are possible.
  useEffect(() => {
    void useCommitStore.getState().initRepo();
  }, []);

  // 失去焦点/可见性超过 1 分钟后重新激活时，自动触发一次本地 git 刷新。
  // 同时监听 webview 视图可见性（切换到其他视图/编辑器）与窗口焦点
  // （切到其他应用）。任一信号触发"激活"且距上次"非激活"开始已超过阈值
  // 即调用 refresh()（fetchChanges + fetchStashes，纯本地操作）。
  useEffect(() => {
    const STALE_THRESHOLD_MS = 60_000;
    let inactiveSince: number
     | null = null;

    const markActive = () => {
      if (inactiveSince !== null) {
        const elapsed = Date.now() - inactiveSince;
        inactiveSince = null;
        if (elapsed >= STALE_THRESHOLD_MS) {
          void useCommitStore.getState().refresh();
        }
      }
    };

    const markInactive = () => {
      if (inactiveSince === null) {
        inactiveSince = Date.now();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        markActive();
      } else {
        markInactive();
      }
    };

    const onFocus = () => markActive();
    const onBlur = () => markInactive();

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // Empty state: the ready handshake confirmed a repoless workspace. Rendered
  // before the main shell so neither the misleading "No changes detected" nor
  // a blank RepoSelector flashes. `repoInitialized` gates this so the loading
  // phase (handshake in flight) doesn't briefly show the empty card.
  if (repoInitialized && repos.length === 0) {
    return (
      <div className="commit-app">
        <EmptyRepoState />
      </div>
    );
  }

  return (
    <div className="commit-app">
      <RepoSelector store="commit" />
      <div className="commit-tabs">
        <button
          type="button"
          className={`commit-tab ${activeTab === "commit" ? "active" : ""}`}
          onClick={() => setActiveTab("commit")}
        >
          <CommitIcon className="commit-tab-icon" />
          {t("Commit")}
        </button>
        <button
          type="button"
          className={`commit-tab ${activeTab === "stash" ? "active" : ""}`}
          onClick={() => setActiveTab("stash")}
        >
          <StashIcon className="commit-tab-icon" />
          {t("Stash")}
        </button>
        <button
          type="button"
          className={`commit-tab ${activeTab === "newVersion" ? "active" : ""}`}
          onClick={() => setActiveTab("newVersion")}
        >
          <TagIcon className="commit-tab-icon" />
          {t("Version")}
        </button>
        <button
          type="button"
          className={`commit-tab ${activeTab === "release" ? "active" : ""}`}
          onClick={() => setActiveTab("release")}
        >
          <RocketIcon className="commit-tab-icon" />
          {t("Release")}
        </button>
      </div>
      <MessageBanner />
      <RebaseBanner />
      <CherryPickBanner />
      <MergeBanner />
      <ProgressBar visible={loading} />
      <div className="commit-content">
        {activeTab === "commit" && <CommitTab />}
        {activeTab === "stash" && <StashTab />}
        {activeTab === "newVersion" && <NewVersionTab />}
        {activeTab === "release" && <ReleaseTab />}
      </div>
      {/* Stash 消息弹窗：portal 到 body，任意 tab 下右键 "Stash Changes..."
          都能弹出（由 stashPrompt.open 驱动，平时渲染 null）。 */}
      <StashPromptModal />
      {/* git 危险动作确认弹窗（rollback / 删除文件 / 删 stash / 覆盖恢复）：
          由 gitConfirm 状态驱动，任意 tab 均可弹出。 */}
      <GitConfirmDialog />
      {/* 无已暂存更改的暂存确认弹窗：任意 tab 均可弹出。 */}
      <StageConfirmDialog />
      {/* push 被拒弹窗：跳过推送确认的推送被拒时弹出 Rebase/Merge 选择。 */}
      <PushRejectedModal />
      {/* 多仓库拉取/推送勾选弹窗：由 view/title 命令广播事件打开。 */}
      <SyncReposModal />
      {/* 全局输入弹窗：repo chip 分支切换浮层里的「新建分支 / 询问新分支名」
          经 requestPrompt() 弹出（webview 内，不走 host 原生输入框）。 */}
      <GlobalPromptDialog />
      {/* 全局确认弹窗：分支切换浮层的右键菜单（删除 / 合并 / 变基 / 取消
          上游）经 requestConfirm() 弹出。面板自身的 GitConfirmDialog /
          StageConfirmDialog 走 commit-store，与此互不相干。 */}
      <GlobalConfirmDialog />
    </div>
  );
}
