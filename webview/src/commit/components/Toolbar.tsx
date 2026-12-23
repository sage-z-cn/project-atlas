import { useCallback, useEffect, useState } from "react";
import { bridge } from "../../shared/bridge";
import { Tooltip } from "../../shared/components/Tooltip";
import "../../shared/components/Tooltip.css";
import { t } from "../../shared/i18n";
import ExpandAllIcon from "~icons/codicon/expand-all";
import CollapseAllIcon from "~icons/codicon/collapse-all";
import SettingsIcon from "~icons/codicon/settings";
import RefreshIcon from "~icons/codicon/refresh";
import PullIcon from "~icons/codicon/repo-pull";
import PushIcon from "~icons/codicon/repo-push";
import StashIcon from "~icons/codicon/archive";
import RollbackIcon from "~icons/codicon/discard";
import { useCommitStore } from "../../shared/store/commit-store";
import {
  buildDirTree,
  collectDirPaths,
  dirCollapseKey,
} from "../utils/dirTree";
import { promptAndStash } from "../utils/stashPrompt";

interface ToolbarProps {
  onRefresh: () => void;
  onRollback: () => void;
  hasChanges: boolean;
}

export function Toolbar({
  onRefresh,
  onRollback,
  hasChanges,
}: ToolbarProps) {
  const [showViewMenu, setShowViewMenu] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [pushing, setPushing] = useState(false);
  // Field-level subscriptions — a whole-store subscription would re-render the
  // toolbar on every keystroke / highlight change.
  const expandedGroups = useCommitStore((s) => s.expandedGroups);
  const toggleGroup = useCommitStore((s) => s.toggleGroup);
  const expandAllDirs = useCommitStore((s) => s.expandAllDirs);
  const collapseAllDirs = useCommitStore((s) => s.collapseAllDirs);
  const commitListStyle = useCommitStore((s) => s.commitListStyle);
  const groupByDirectory = useCommitStore((s) => s.groupByDirectory);
  const changes = useCommitStore((s) => s.changes);
  const skipPushConfirmation = useCommitStore((s) => s.skipPushConfirmation);
  const hasRemote = useCommitStore((s) => s.hasRemote);
  // host 侧推送真实执行中（「提交并推送」等入口也会置位），与本地点击反馈
  // 取或：任一为真即展示推送中状态。
  const storePushing = useCommitStore((s) => s.pushing);
  const pushBusy = pushing || storePushing;

  // skipPushConfirmation=true 时工具栏「推送」直接推当前分支，不打开确认面板；
  // 被拒则在 commit 面板内弹出 Rebase/Merge 对话框（pushRejected 状态）。
  // false 时保持原确认面板流程。错误一律走 remoteError 内联展示
  // （RemoteBanner），不弹 VSCode 通知。
  const handlePush = useCallback(async () => {
    if (pushing) return;
    if (!skipPushConfirmation) {
      await bridge.request("openPushPanel");
      return;
    }
    const { setRemoteError, showRepoSuccessFlash, currentRepoPath } = useCommitStore.getState();
    setRemoteError(null);
    setPushing(true);
    try {
      const result = (await bridge.request(
        "openPushPanel",
        { skipConfirmation: true },
        // push 是网络操作，默认 10s 超时不够；与 commitAndPush 对齐到 60s。
        { timeout: 60_000 },
      )) as {
        error?: string;
        pushed?: boolean;
        rejected?: boolean;
        pushError?: string;
        branch?: string;
        data?: { isUpToDate?: boolean; branch?: string; remote?: string };
      };
      if (result?.error) {
        setRemoteError(result.error);
        return;
      }
      if (result?.pushed) {
        // 成功反馈：按点击瞬间的仓库 chip 的 ahead/behind 位短暂打勾
        // （约 3s），期间隐藏 ahead/behind；不再走顶部 MessageBanner。
        showRepoSuccessFlash(currentRepoPath ?? undefined);
        return;
      }
      // rejected：后端不再打开 PushPanel，改为在 commit 面板内弹出
      // Rebase/Merge 对话框承载后续的拉取整合与重试推送。repoPath 随状态
      // 固化，避免对话框打开期间当前仓库被切换后重试打到错误仓库。
      if (result?.rejected) {
        useCommitStore.setState({
          pushRejected: {
            repoPath: useCommitStore.getState().currentRepoPath ?? undefined,
            branchName: result.branch ?? "",
            pushError: result.pushError,
          },
        });
        return;
      }
      if (result?.pushError) {
        setRemoteError(result.pushError);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRemoteError(msg);
    } finally {
      setPushing(false);
    }
  }, [pushing, skipPushConfirmation]);

  const handlePull = useCallback(async () => {
    if (pulling) return;
    const { setRemoteError } = useCommitStore.getState();
    setRemoteError(null);
    setPulling(true);
    try {
      // pull 是网络操作，默认 10s 超时不够（慢网络/大仓库）；与 push 对齐到 60s。
      await bridge.request("pullBranch", {}, { timeout: 60_000 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRemoteError(msg);
    } finally {
      setPulling(false);
    }
  }, [pulling]);

  const handleExpandAll = useCallback(() => {
    // Expand file groups
    const groups = ["changes", "staged", "unversioned"];
    for (const g of groups) {
      if (!expandedGroups.has(g)) {
        toggleGroup(g);
      }
    }
    // Expand all directories in tree view
    expandAllDirs();
  }, [expandedGroups, toggleGroup, expandAllDirs]);

  const handleCollapseAll = useCallback(() => {
    // vscode 风格 + 按目录分组：对齐 VSCode 资源管理器 Collapse All 语义 ——
    // 顶层分组保持当前展开态不动，收起目录树全部节点（含嵌套中间目录，
    // 每组只剩第一层目录可见且为收起态；根级文件不涉及目录，自然保持显示）。
    // 目录 key 必须取自 buildDirTree（含 compact）的 fullPath，并按分组
    // 前缀（dirCollapseKey）写入，保证各列表独立折叠。
    if (commitListStyle === "vscode" && groupByDirectory) {
      const allPaths = collectDirPaths(buildDirTree(changes));
      // Mixed-tree paths are a superset of any single group's compacted tree
      // paths, so reusing them for every group is safe (extra keys are no-ops).
      const groups = ["conflicts", "changes", "staged", "unversioned"];
      collapseAllDirs(
        groups.flatMap((g) => allPaths.map((p) => dirCollapseKey(g, p))),
      );
      return;
    }
    // jetbrains 风格（或 vscode 风格但未按目录分组）：折叠顶层分组（现状行为）。
    const groups = ["changes", "staged", "unversioned"];
    for (const g of groups) {
      if (expandedGroups.has(g)) {
        toggleGroup(g);
      }
    }
  }, [
    commitListStyle,
    groupByDirectory,
    changes,
    collapseAllDirs,
    expandedGroups,
    toggleGroup,
  ]);

  return (
    <div
      className={`commit-toolbar${hasRemote ? " commit-toolbar--has-remote" : ""}`}
    >
      {/* Refresh group: local refresh + remote fetch */}
      <Tooltip text={t("Refresh")}>
        <button
          type="button"
          className="commit-toolbar-btn"
          onClick={onRefresh}
        >
          <RefreshIcon />
        </button>
      </Tooltip>
      <div className="commit-toolbar-separator" />

      {/* Remote sync group：进行中图标 opacity 呼吸 + 禁用，防连点。
          无 remote 时整组隐藏（含尾部分隔线），避免双分隔线。 */}
      {hasRemote && (
        <>
          <Tooltip text={pulling ? t("Pulling...") : t("Pull")}>
            <button
              type="button"
              className={`commit-toolbar-btn${pulling ? " is-busy" : ""}`}
              onClick={() => void handlePull()}
              disabled={pulling}
              aria-busy={pulling}
            >
              <PullIcon />
            </button>
          </Tooltip>
          <Tooltip
            text={
              pushBusy
                ? t("Pushing...")
                : skipPushConfirmation
                  ? t("Push")
                  : t("Push...")
            }
          >
            <button
              type="button"
              className={`commit-toolbar-btn${pushBusy ? " is-busy" : ""}`}
              onClick={() => void handlePush()}
              disabled={pushBusy}
              aria-busy={pushBusy}
            >
              <PushIcon />
            </button>
          </Tooltip>

          <div className="commit-toolbar-separator" />
        </>
      )}
      {/* Stash: 全量入口（vscode 列表风格下弹窗内可选范围，见 StashPromptModal）。 */}
      {/* jetbrains 风格无范围选择、直接全量贮藏，存在冲突文件时必然
          needs merge 失败，提前禁用；vscode 风格入口有范围选择弹窗
          （All 在有冲突时禁用），保持可用。 */}
      <Tooltip text={t("Stash Changes...")}>
        <button
          type="button"
          className="commit-toolbar-btn"
          onClick={() => void promptAndStash(undefined)}
          disabled={
            !hasChanges ||
            (commitListStyle === "jetbrains" &&
              changes.some((f) => f.status === "conflicted"))
          }
        >
          <StashIcon />
        </button>
      </Tooltip>
      <Tooltip text={t("Rollback")}>
        <button
          type="button"
          className="commit-toolbar-btn"
          onClick={onRollback}
          disabled={!hasChanges}
        >
          <RollbackIcon />
        </button>
      </Tooltip>

      <div className="commit-toolbar-spacer" />

      <span className="commit-toolbar-bulk-group">
        <Tooltip text={t("Expand All")}>
          <button
            type="button"
            className="commit-toolbar-btn"
            onClick={handleExpandAll}
          >
            <ExpandAllIcon />
          </button>
        </Tooltip>
        <Tooltip text={t("Collapse All")}>
          <button
            type="button"
            className="commit-toolbar-btn"
            onClick={handleCollapseAll}
          >
            <CollapseAllIcon />
          </button>
        </Tooltip>
      </span>
      <div style={{ position: "relative" }}>
        <Tooltip text={t("Options")}>
          <button
            type="button"
            className="commit-toolbar-btn"
            onClick={() => setShowViewMenu(!showViewMenu)}
          >
            <SettingsIcon />
          </button>
        </Tooltip>
        {showViewMenu && (
          <ViewOptionsMenu onClose={() => setShowViewMenu(false)} />
        )}
      </div>
    </div>
  );
}

/* ─── View Options Menu ──────────────────────────────────────────── */

function ViewOptionsMenu({ onClose }: { onClose: () => void }) {
  // Only mounted while the menu is open; field selectors keep unrelated store
  // updates from re-rendering it.
  const groupByDirectory = useCommitStore((s) => s.groupByDirectory);
  const toggleGroupByDirectory = useCommitStore(
    (s) => s.toggleGroupByDirectory,
  );
  const showUnversioned = useCommitStore((s) => s.showUnversioned);
  const toggleShowUnversioned = useCommitStore(
    (s) => s.toggleShowUnversioned,
  );
  const commitListStyle = useCommitStore((s) => s.commitListStyle);
  const setCommitListStyle = useCommitStore((s) => s.setCommitListStyle);
  const commitBadgeMode = useCommitStore((s) => s.commitBadgeMode);
  const setCommitBadgeMode = useCommitStore((s) => s.setCommitBadgeMode);

  useEffect(() => {
    const handleBlur = () => onClose();
    window.addEventListener("blur", handleBlur);
    return () => window.removeEventListener("blur", handleBlur);
  }, [onClose]);

  return (
    <>
      {/* Backdrop to close */}
      <div
        style={{ position: "fixed", inset: 0, zIndex: 999 }}
        onClick={onClose}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
      />
      <div
        className="commit-context-menu"
        style={{
          position: "absolute",
          top: "100%",
          right: 0,
          marginTop: 4,
          zIndex: 1000,
        }}
      >
        <button
          type="button"
          className="commit-context-menu-item"
          onClick={() => {
            void bridge.request("openGitSettings");
            onClose();
          }}
        >
          <span className="commit-context-menu-icon" />
          <span>{t("Open Settings")}</span>
        </button>
        <div className="commit-context-menu-separator" />
        <div className="commit-context-menu-header">{t("List Style")}</div>
        <button
          type="button"
          className="commit-context-menu-item"
          onClick={() => {
            void setCommitListStyle("vscode");
            onClose();
          }}
        >
          <span className="commit-context-menu-icon">
            {commitListStyle === "vscode" && <CheckIcon />}
          </span>
          <span>{t("VSCode")}</span>
        </button>
        <button
          type="button"
          className="commit-context-menu-item"
          onClick={() => {
            void setCommitListStyle("jetbrains");
            onClose();
          }}
        >
          <span className="commit-context-menu-icon">
            {commitListStyle === "jetbrains" && <CheckIcon />}
          </span>
          <span>{t("JetBrains")}</span>
        </button>
        <div className="commit-context-menu-separator" />
        <div className="commit-context-menu-header">{t("Group By")}</div>
        <button
          type="button"
          className="commit-context-menu-item"
          onClick={() => {
            toggleGroupByDirectory();
            onClose();
          }}
        >
          <span className="commit-context-menu-icon">
            {groupByDirectory && <CheckIcon />}
          </span>
          <span>{t("Directory")}</span>
          <span className="commit-context-menu-shortcut">^P</span>
        </button>
        <div className="commit-context-menu-separator" />
        <div className="commit-context-menu-header">{t("Show")}</div>
        <button
          type="button"
          className="commit-context-menu-item"
          onClick={() => {
            toggleShowUnversioned();
            onClose();
          }}
        >
          <span className="commit-context-menu-icon">
            {showUnversioned && <CheckIcon />}
          </span>
          <span>{t("Unversioned Files")}</span>
        </button>
        <div className="commit-context-menu-separator" />
        <div className="commit-context-menu-header">{t("Badge")}</div>
        <button
          type="button"
          className="commit-context-menu-item"
          onClick={() => {
            void setCommitBadgeMode("total");
            onClose();
          }}
        >
          <span className="commit-context-menu-icon">
            {commitBadgeMode === "total" && <CheckIcon />}
          </span>
          <span>{t("Total")}</span>
        </button>
        <button
          type="button"
          className="commit-context-menu-item"
          onClick={() => {
            void setCommitBadgeMode("current");
            onClose();
          }}
        >
          <span className="commit-context-menu-icon">
            {commitBadgeMode === "current" && <CheckIcon />}
          </span>
          <span>{t("Current")}</span>
        </button>
        <button
          type="button"
          className="commit-context-menu-item"
          onClick={() => {
            void setCommitBadgeMode("off");
            onClose();
          }}
        >
          <span className="commit-context-menu-icon">
            {commitBadgeMode === "off" && <CheckIcon />}
          </span>
          <span>{t("Off")}</span>
        </button>
      </div>
    </>
  );
}

function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path
        d="M3.5 8.5L6.5 11.5L12.5 4.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
