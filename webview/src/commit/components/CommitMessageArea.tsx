import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bridge } from "../../shared/bridge";
import { Tooltip } from "../../shared/components/Tooltip";
import "../../shared/components/Tooltip.css";
import { t } from "../../shared/i18n";
import { useAutoResizeTextarea } from "../../shared/hooks/useAutoResizeTextarea";
import { useCommitStore } from "../../shared/store/commit-store";
import SparkleIcon from "~icons/codicon/sparkle";
import LoadingIcon from "~icons/codicon/loading";
import StopIcon from "~icons/codicon/debug-stop";
import ErrorIcon from "~icons/codicon/error";
import CloseIcon from "~icons/codicon/close";
import EraserIcon from "~icons/codicon/eraser";

type AiLanguageValue = "auto" | "en" | "zh" | "follow-locale";

export function CommitMessageArea() {
  // Field-level subscriptions — a whole-store subscription would re-render the
  // message area on every list highlight click.
  const commitMessage = useCommitStore((s) => s.commitMessage);
  const setCommitMessage = useCommitStore((s) => s.setCommitMessage);
  const amend = useCommitStore((s) => s.amend);
  const setAmend = useCommitStore((s) => s.setAmend);
  const commit = useCommitStore((s) => s.commit);
  const commitAndPush = useCommitStore((s) => s.commitAndPush);
  const stageAll = useCommitStore((s) => s.stageAll);
  const loading = useCommitStore((s) => s.loading);
  const selectedFiles = useCommitStore((s) => s.selectedFiles);
  const commitListStyle = useCommitStore((s) => s.commitListStyle);
  const skipPushConfirmation = useCommitStore((s) => s.skipPushConfirmation);
  const hasRemote = useCommitStore((s) => s.hasRemote);
  const commitError = useCommitStore((s) => s.commitError);
  const setCommitError = useCommitStore((s) => s.setCommitError);
  const changes = useCommitStore((s) => s.changes);
  const aiGenerating = useCommitStore((s) => s.aiGenerating);
  const aiGeneratingSince = useCommitStore((s) => s.aiGeneratingSince);
  const aiConfigured = useCommitStore((s) => s.aiConfigured);
  const aiApiUrl = useCommitStore((s) => s.aiApiUrl);
  const aiModel = useCommitStore((s) => s.aiModel);
  const aiLanguage = useCommitStore((s) => s.aiLanguage);
  const setAiLanguage = useCommitStore((s) => s.setAiLanguage);
  const generateCommitMessage = useCommitStore(
    (s) => s.generateCommitMessage,
  );
  const cancelCommitMessage = useCommitStore((s) => s.cancelCommitMessage);

  const [showDropdown, setShowDropdown] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [recentMessages, setRecentMessages] = useState<string[]>([]);
  const [aiHover, setAiHover] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const historyBtnRef = useRef<HTMLSpanElement>(null);
  const historyDropdownRef = useRef<HTMLDivElement>(null);
  // 动态高度：JS 量 scrollHeight 设定 height，CSS min/max-height 负责上下限
  // （最少 5 行、最多 20 行，超限后内部滚动），与 changelog 输入框共用逻辑。
  const taRef = useAutoResizeTextarea(commitMessage);

  // Submit-button enablement follows the active list style:
  //  - JetBrains: files are picked via checkboxes → require selectedFiles.
  //  - VSCode: files are staged via +/-. When nothing is staged yet but the
  //    working tree has changes, we keep the button clickable so the commit
  //    handler can prompt "stage all?". Fully-empty tree disables it.
  //  - amend (either style): rewrites the last commit → only needs a message,
  //    no new files required.
  const hasFiles = amend
    ? true
    : commitListStyle === "vscode"
      ? changes.length > 0
      : selectedFiles.size > 0;
  const canCommit = commitMessage.trim().length > 0 && hasFiles && !loading;

  // VSCode 风格下若无已暂存文件但工作区有更改，弹 webview 确认弹窗
  // （StageConfirmDialog，替代 host 原生 showConfirmMessage）询问是否
  // 全部暂存后提交。返回 true 表示可以继续提交（已有暂存 / 已确认并
  // 暂存 / 非 vscode 风格 / amend）。
  const ensureStagedForVscode = useCallback(async (): Promise<boolean> => {
    if (commitListStyle !== "vscode" || amend) return true;
    if (changes.some((f) => f.staged)) return true;
    if (changes.length === 0) return false;
    const confirmed = await useCommitStore.getState().requestStageConfirm();
    if (!confirmed) return false;
    // stageAll 被批量互斥挡下时返回 false（commitError 已由 beginBulkOp
    // 设置），必须中止提交流程，不能带着空暂存继续走 commit。
    if (!(await stageAll())) return false;
    return true;
  }, [commitListStyle, amend, changes, stageAll]);

  const handleCommit = useCallback(async () => {
    if (!canCommit) return;
    if (!(await ensureStagedForVscode())) return;
    await commit();
  }, [canCommit, commit, ensureStagedForVscode]);

  const handleCommitAndPush = useCallback(async () => {
    if (!canCommit) return;
    setShowDropdown(false);
    if (!(await ensureStagedForVscode())) return;
    // 跳过确认面板 → 直接提交并推送；否则提交后打开推送确认面板
    if (skipPushConfirmation) {
      await commitAndPush();
      return;
    }
    // commit() 失败（含超时）时不再打开推送面板，避免“已提交”的误导。
    if (!(await commit())) return;
    await bridge.request("openPushPanel");
  }, [canCommit, commit, commitAndPush, skipPushConfirmation, ensureStagedForVscode]);

  const handleCommitAndPushWithTags = useCallback(async () => {
    if (!canCommit) return;
    setShowDropdown(false);
    if (!(await ensureStagedForVscode())) return;
    if (!(await commit())) return;
    await bridge.request("openPushPanel", { withTags: true });
  }, [canCommit, commit, ensureStagedForVscode]);

  const handleCommitAndForcePush = useCallback(async () => {
    if (!canCommit) return;
    setShowDropdown(false);
    if (!(await ensureStagedForVscode())) return;
    // 用户在下拉中显式选择强制推送，意图已明确：直接 commit + force push，
    // 不走 skipPushConfirmation 分流，也不弹二次确认。
    await commitAndPush(true);
  }, [canCommit, commitAndPush, ensureStagedForVscode]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Ctrl/Cmd + Enter to commit
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        handleCommit();
      }
    },
    [handleCommit],
  );

  const hasChanges = changes.length > 0;
  const canGenerate = hasChanges && aiConfigured && !aiGenerating;

  // Simplified opacity/cursor logic (m4) — extracted to avoid nested ternaries in JSX
  // 生成中也可点击（用于取消），故 aiClickable 包含 aiGenerating
  const aiClickable = canGenerate || !aiConfigured || aiGenerating;
  const aiBaseOpacity = aiGenerating ? 1 : aiClickable ? 0.6 : 0.3;
  const aiTooltip = aiGenerating
    ? t("Stop generating")
    : !aiApiUrl || !aiModel
      ? t("AI not configured. Click to open settings.")
      : !aiConfigured
        ? t("AI API key not set. Click to set up.")
        : t("Generate commit message with AI");

  const handleAiGenerate = useCallback(async () => {
    // 生成中再次点击 → 取消
    if (aiGenerating) {
      await cancelCommitMessage();
      return;
    }
    // 配置引导：先检查 apiUrl/model，缺失则跳转设置页；再检查 apiKey，缺失则弹输入框
    if (!aiApiUrl || !aiModel) {
      await bridge.request("openAiSettings");
      return;
    }
    if (!aiConfigured) {
      await bridge.request("setAiApiKey", {}, { timeout: 120_000 });
      return;
    }
    if (!hasChanges) return;
    await generateCommitMessage();
  }, [aiApiUrl, aiModel, aiConfigured, hasChanges, aiGenerating, generateCommitMessage, cancelCommitMessage]);

  const handleHistoryClick = useCallback(async () => {
    if (showHistory) {
      setShowHistory(false);
      return;
    }
    try {
      const messages = (await bridge.request(
        "getRecentCommitMessages",
      )) as string[];
      setRecentMessages(messages ?? []);
    } catch {
      setRecentMessages([]);
    }
    setShowHistory(true);
  }, [showHistory]);

  const handleSelectMessage = useCallback(
    (msg: string) => {
      setCommitMessage(msg);
      setShowHistory(false);
    },
    [setCommitMessage],
  );

  const handleClearMessage = useCallback(() => {
    // 清空后回到输入框，便于直接输入新信息。
    setCommitMessage("");
    taRef.current?.focus();
  }, [setCommitMessage, taRef]);

  // Close history dropdown on outside click
  useEffect(() => {
    if (!showHistory) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      // Check if click is inside the dropdown or the button
      if (historyBtnRef.current?.contains(target)) return;
      if (historyDropdownRef.current?.contains(target)) return;
      setShowHistory(false);
    };
    // Use setTimeout to avoid the current click event triggering close immediately
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleClickOutside, true);
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handleClickOutside, true);
    };
  }, [showHistory]);

  // 无 remote 时收起可能残留的下拉（整组按钮会隐藏，但状态需复位）
  useEffect(() => {
    if (!hasRemote) setShowDropdown(false);
  }, [hasRemote]);

  // Close commit-and-push dropdown on outside click
  useEffect(() => {
    if (!showDropdown) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      // dropdownRef 同时包裹触发按钮和菜单，命中其中任意一个都不算 outside
      if (dropdownRef.current?.contains(target)) return;
      setShowDropdown(false);
    };
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleClickOutside, true);
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handleClickOutside, true);
    };
  }, [showDropdown]);

  // AI 生成计时：生成中实时显示已用时间，完成（或取消）后冻结显示，3 分钟后隐藏
  const aiGenStartRef = useRef<number | null>(null);
  const aiGenIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const aiGenHideRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [aiElapsed, setAiElapsed] = useState<string | null>(null);

  const formatElapsed = useCallback((ms: number) => {
    const totalSec = Math.floor(ms / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
  }, []);

  useEffect(() => {
    if (aiGenerating) {
      // 开始生成：清理可能挂起的隐藏定时器，记录起点，启动每秒刷新。
      // 起点取 store 里的发起时间戳（aiGeneratingSince）而不是 Date.now()：
      // 切到别的仓库再切回来时 aiGenerating 会 true→false→true 重跑本 effect，
      // 用 Date.now() 会把已用时间重置为 0，显示比真实耗时短。
      if (aiGenHideRef.current) {
        clearTimeout(aiGenHideRef.current);
        aiGenHideRef.current = null;
      }
      aiGenStartRef.current = aiGeneratingSince ?? Date.now();
      // 立刻回显已用时间（切回仍在生成的仓库时不至于空白 1 秒）；
      // 不足 1 秒不显示，与下方「结束生成」分支的 0s 抑制口径一致。
      const restoredMs = Date.now() - aiGenStartRef.current;
      if (restoredMs >= 1000) setAiElapsed(formatElapsed(restoredMs));
      if (aiGenIntervalRef.current) clearInterval(aiGenIntervalRef.current);
      aiGenIntervalRef.current = setInterval(() => {
        if (aiGenStartRef.current != null) {
          setAiElapsed(formatElapsed(Date.now() - aiGenStartRef.current));
        }
      }, 1000);
    } else {
      // 结束生成：停止刷新，冻结为最终耗时，3 分钟后清除显示
      if (aiGenIntervalRef.current) {
        clearInterval(aiGenIntervalRef.current);
        aiGenIntervalRef.current = null;
      }
      if (aiGenStartRef.current != null) {
        const finalMs = Date.now() - aiGenStartRef.current;
        if (finalMs < 1000) {
          // 不足 1 秒：避免显示 "0s"，直接清除
          setAiElapsed(null);
          aiGenStartRef.current = null;
        } else {
          setAiElapsed(formatElapsed(finalMs));
          aiGenHideRef.current = setTimeout(() => {
            setAiElapsed(null);
            aiGenStartRef.current = null;
            aiGenHideRef.current = null;
          }, 3 * 60 * 1000);
        }
      }
    }
  }, [aiGenerating, aiGeneratingSince, formatElapsed]);

  useEffect(() => {
    return () => {
      if (aiGenIntervalRef.current) clearInterval(aiGenIntervalRef.current);
      if (aiGenHideRef.current) clearTimeout(aiGenHideRef.current);
    };
  }, []);

  // 切仓时清掉计时显示：冻结的耗时属于上一个仓库的生成，显示在新仓库的
  // 输入框上会让人误以为当前仓库正在生成。仅清「冻结显示」——若切过去的
  // 仓库本身正在生成，上面的 effect 已按 aiGeneratingSince 重建了计时器，
  // 这里不能把它清掉（两个 effect 同帧执行，本 effect 在后）。
  const currentRepoPath = useCommitStore((s) => s.currentRepoPath);
  const elapsedRepoRef = useRef(currentRepoPath);
  useEffect(() => {
    if (elapsedRepoRef.current === currentRepoPath) return;
    elapsedRepoRef.current = currentRepoPath;
    if (aiGenerating) return;
    if (aiGenIntervalRef.current) {
      clearInterval(aiGenIntervalRef.current);
      aiGenIntervalRef.current = null;
    }
    if (aiGenHideRef.current) {
      clearTimeout(aiGenHideRef.current);
      aiGenHideRef.current = null;
    }
    aiGenStartRef.current = null;
    setAiElapsed(null);
  }, [currentRepoPath, aiGenerating]);

  return (
    <div className="commit-message-area">
      {commitError && (
        <div className="commit-message-banner" role="alert">
          <ErrorIcon className="commit-message-banner-icon" />
          <span className="commit-message-banner-text">{commitError}</span>
          <button
            type="button"
            className="commit-message-banner-close"
            aria-label={t("Dismiss")}
            onClick={() => setCommitError(null)}
          >
            <CloseIcon />
          </button>
        </div>
      )}
      <textarea
        ref={taRef}
        className="commit-message-textarea"
        placeholder={t("Commit message (Ctrl+Enter to commit)")}
        value={commitMessage}
        onChange={(e) => setCommitMessage(e.target.value)}
        onKeyDown={handleKeyDown}
      />

      <div className="commit-amend-row">
        <label>
          <input
            type="checkbox"
            checked={amend}
            onChange={(e) => setAmend(e.target.checked)}
          />
          {t("Amend")}
        </label>
        <MessageActionButton
          tooltip={t("Recent commit messages")}
          active={showHistory}
          onClick={handleHistoryClick}
          buttonRef={historyBtnRef}
        >
          <HistoryIcon />
        </MessageActionButton>
        {commitMessage.length > 0 && (
          <MessageActionButton
            tooltip={t("Clear commit message")}
            onClick={handleClearMessage}
          >
            <EraserIcon width={14} height={14} style={{ opacity: 0.5 }} />
          </MessageActionButton>
        )}
        {showHistory &&
          createPortal(
            <HistoryDropdown
              ref={historyDropdownRef}
              anchorRef={historyBtnRef}
              messages={recentMessages}
              onSelect={handleSelectMessage}
              onClose={() => setShowHistory(false)}
            />,
            document.body,
          )}
        {/* AI 生成按钮 + 计时 */}
        <div
          style={{
            marginLeft: "auto",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {aiElapsed && (
            <span
              style={{
                fontSize: 11,
                opacity: 0.7,
                fontVariantNumeric: "tabular-nums",
                lineHeight: 1,
                display: "inline-flex",
                alignItems: "center",
              }}
            >
              {aiElapsed}
            </span>
          )}
          <AiLanguageChip
            value={aiLanguage.effective}
            hasOverride={aiLanguage.workspaceOverride != null}
            globalDefault={aiLanguage.globalDefault}
            onSelect={(lang) => void setAiLanguage(lang)}
          />
          <Tooltip text={aiTooltip}>
            <span
              onClick={handleAiGenerate}
              style={{
                cursor: aiClickable ? "pointer" : "default",
                display: "inline-flex",
                alignItems: "center",
                borderRadius: 3,
                padding: 2,
                opacity: aiBaseOpacity,
                transition: "background 0.15s, opacity 0.15s",
              }}
              onMouseEnter={(e) => {
                setAiHover(true);
                if (aiClickable) (e.currentTarget as HTMLElement).style.opacity = "1";
              }}
              onMouseLeave={(e) => {
                setAiHover(false);
                if (aiClickable) (e.currentTarget as HTMLElement).style.opacity = String(aiBaseOpacity);
              }}
              onMouseDown={(e) => {
                (e.currentTarget as HTMLElement).style.background =
                  "var(--vscode-toolbar-activeBackground, rgba(0,0,0,0.15))";
              }}
              onMouseUp={(e) => {
                (e.currentTarget as HTMLElement).style.background = "transparent";
              }}
            >
              {aiGenerating ? (
                aiHover ? (
                  <StopIcon style={{ fontSize: 14, color: "var(--vscode-errorForeground, #f48771)" }} />
                ) : (
                  <LoadingIcon style={{ fontSize: 14, animation: "ai-spin 1s linear infinite" }} />
                )
              ) : (
                <SparkleIcon style={{ fontSize: 14, color: canGenerate ? "var(--vscode-textLink-foreground, #3794ff)" : undefined }} />
              )}
            </span>
          </Tooltip>
        </div>
      </div>

      <div className="btn-row">
        {/* 无 remote 时整组「提交并推送」隐藏（含下拉），只留「提交」 */}
        {hasRemote && (
          <div className="commit-dropdown" ref={dropdownRef}>
            <button
              type="button"
              className="btn btn-secondary commit-split-main"
              disabled={!canCommit}
              onClick={handleCommitAndPush}
            >
              {t("Commit and Push...")}
            </button>
            <button
              type="button"
              className="btn btn-secondary commit-split-arrow"
              disabled={!canCommit}
              onClick={() => setShowDropdown(!showDropdown)}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <polyline points="4,6 8,10 12,6" />
              </svg>
            </button>
            {showDropdown && (
              <div className="commit-dropdown-menu">
                <button
                  type="button"
                  className="commit-dropdown-item"
                  onClick={handleCommitAndPush}
                >
                  {t("Commit and Push")}
                </button>
                <button
                  type="button"
                  className="commit-dropdown-item"
                  onClick={handleCommitAndPushWithTags}
                >
                  {t("Commit and Push with Tags")}
                </button>
                <button
                  type="button"
                  className="commit-dropdown-item"
                  onClick={handleCommitAndForcePush}
                >
                  {t("Commit and Force Push")}
                </button>
                <div className="commit-dropdown-separator" />
                <button
                  type="button"
                  className="commit-dropdown-item"
                  onClick={() => {
                    setShowDropdown(false);
                  }}
                >
                  {t("Cancel")}
                </button>
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          className="btn btn-primary"
          disabled={!canCommit}
          onClick={handleCommit}
        >
          {t("Commit")}
        </button>
      </div>
    </div>
  );
}

/** AI language short label shown on the chip. */
function aiLangShort(lang: AiLanguageValue): string {
  if (lang === "zh") return "zh";
  if (lang === "en") return "en";
  if (lang === "follow-locale") return "locale";
  return "auto";
}

function aiLangLabel(lang: AiLanguageValue): string {
  if (lang === "zh") return t("Chinese");
  if (lang === "en") return t("English");
  if (lang === "follow-locale") return t("Follow VS Code");
  return t("Auto detect");
}

/**
 * Commit-message AI language chip (same interaction as the new-version
 * changelog language chip). Writes a Workspace override; "use global"
 * clears it so the User setting applies again.
 */
function AiLanguageChip({
  value,
  hasOverride,
  globalDefault,
  onSelect,
}: {
  value: AiLanguageValue;
  hasOverride: boolean;
  globalDefault: AiLanguageValue;
  onSelect: (lang: AiLanguageValue | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleClick, true);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleClick, true);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  const label = t("Commit language");
  const title = hasOverride
    ? `${label}: ${aiLangLabel(value)} (${t("Workspace")})`
    : `${label}: ${aiLangLabel(value)} (${t("Global default")})`;

  const options: AiLanguageValue[] = ["auto", "en", "zh", "follow-locale"];

  return (
    <span className="new-version-lang-wrap" ref={wrapRef}>
      <button
        type="button"
        className="new-version-lang-chip new-version-lang-chip-ghost interactive"
        title={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {aiLangShort(value)}
      </button>
      {open && (
        <span className="new-version-lang-menu opens-upward" role="menu">
          {options.map((lang) => (
            <button
              key={lang}
              type="button"
              role="menuitemradio"
              aria-checked={value === lang && (hasOverride || lang === globalDefault)}
              className={`new-version-lang-option${value === lang && hasOverride ? " active" : ""}`}
              onClick={() => {
                onSelect(lang);
                setOpen(false);
              }}
            >
              {aiLangLabel(lang)}
            </button>
          ))}
          {hasOverride && (
            <>
              <div className="commit-dropdown-separator" />
              <button
                type="button"
                role="menuitem"
                className="new-version-lang-option"
                onClick={() => {
                  onSelect(null);
                  setOpen(false);
                }}
              >
                {t("Use global default ({0})", aiLangLabel(globalDefault))}
              </button>
            </>
          )}
        </span>
      )}
    </span>
  );
}

interface HistoryDropdownProps {
  anchorRef: React.RefObject<HTMLSpanElement | null>;
  messages: string[];
  onSelect: (msg: string) => void;
  onClose: () => void;
}

const HistoryDropdown = React.forwardRef<HTMLDivElement, HistoryDropdownProps>(
  ({ anchorRef, messages, onSelect, onClose }, ref) => {
    const innerRef = useRef<HTMLDivElement>(null);
    const [pos, setPos] = useState<{ bottom: number; left: number } | null>(
      null,
    );

    // Combine forwarded ref and inner ref
    const setRefs = useCallback(
      (node: HTMLDivElement | null) => {
        (innerRef as React.MutableRefObject<HTMLDivElement | null>).current =
          node;
        if (typeof ref === "function") ref(node);
        else if (ref)
          (ref as React.MutableRefObject<HTMLDivElement | null>).current = node;
      },
      [ref],
    );

    useEffect(() => {
      if (anchorRef.current) {
        const rect = anchorRef.current.getBoundingClientRect();
        // Position above the button, align right edge to viewport
        const bottom = window.innerHeight - rect.top + 4;
        const left = Math.min(rect.left, window.innerWidth - 8);
        setPos({ bottom, left });
      }
    }, [anchorRef]);

    useEffect(() => {
      const handleKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") onClose();
      };
      document.addEventListener("keydown", handleKey);
      return () => document.removeEventListener("keydown", handleKey);
    }, [onClose]);

    if (!pos) return null;

    return (
      <div
        ref={setRefs}
        style={{
          position: "fixed",
          bottom: pos.bottom,
          left: 4,
          right: 4,
          zIndex: 99999,
          background: "var(--vscode-menu-background, #1e1e1e)",
          border: "1px solid var(--vscode-menu-border, #454545)",
          borderRadius: 4,
          padding: "4px 0",
          maxHeight: 250,
          overflowY: "auto",
          boxShadow: "0 -3px 12px rgba(0,0,0,0.1), 0 1px 4px rgba(0,0,0,0.06)",
        }}
      >
        {messages.length === 0 ? (
          <div
            style={{
              padding: "8px 12px",
              opacity: 0.5,
              fontSize: 12,
            }}
            >
            {t("No recent commit messages")}
          </div>
        ) : (
          messages.map((msg, i) => (
            <div
              key={`${i}-${msg}`}
              onClick={() => onSelect(msg)}
              style={{
                padding: "6px 12px",
                cursor: "pointer",
                fontSize: 12,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                color: "var(--vscode-menu-foreground, #ccc)",
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLElement).style.background =
                  "var(--vscode-list-hoverBackground, #2a2d2e)";
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLElement).style.background =
                  "transparent";
              }}
              title={msg}
            >
              {msg}
            </div>
          ))
        )}
      </div>
    );
  },
);

/**
 * 提交信息操作区的图标按钮（历史记录 / 清空），样式以历史记录按钮为基准：
 * 默认透明度 0.6，悬停 1；按下显示 toolbar-active 背景；active 时保持高亮。
 */
function MessageActionButton({
  tooltip,
  onClick,
  active = false,
  buttonRef,
  children,
}: {
  tooltip: string;
  onClick: () => void;
  active?: boolean;
  buttonRef?: React.RefObject<HTMLSpanElement | null>;
  children: React.ReactNode;
}) {
  return (
    <Tooltip text={tooltip}>
      <span
        ref={buttonRef}
        onClick={onClick}
        style={{
          cursor: "pointer",
          display: "inline-flex",
          alignItems: "center",
          borderRadius: 3,
          padding: 2,
          transition: "background 0.15s, opacity 0.15s",
          opacity: active ? 1 : 0.6,
          background: active
            ? "var(--vscode-toolbar-activeBackground, rgba(0,0,0,0.1))"
            : "transparent",
        }}
        onMouseEnter={(e) => {
          if (!active) (e.currentTarget as HTMLElement).style.opacity = "1";
        }}
        onMouseLeave={(e) => {
          if (!active) (e.currentTarget as HTMLElement).style.opacity = "0.6";
        }}
        onMouseDown={(e) => {
          (e.currentTarget as HTMLElement).style.background =
            "var(--vscode-toolbar-activeBackground, rgba(0,0,0,0.15))";
        }}
        onMouseUp={(e) => {
          (e.currentTarget as HTMLElement).style.background = active
            ? "var(--vscode-toolbar-activeBackground, rgba(0,0,0,0.1))"
            : "transparent";
        }}
      >
        {children}
      </span>
    </Tooltip>
  );
}

function HistoryIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="currentColor"
      style={{ opacity: 0.5 }}
    >
      <path d="M13.507 12.324a7 7 0 0 0 .065-8.56A7 7 0 0 0 2 4.393V2H1v3.5l.5.5H5V5H2.811a6.008 6.008 0 1 1-.135 5.77l-.887.462a7 7 0 0 0 11.718 1.092zM8 4v4.5l.5.5H12v-1H9V4H8z" />
    </svg>
  );
}
