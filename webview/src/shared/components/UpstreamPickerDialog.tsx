import { useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "../bridge";
import { t } from "../i18n";
import { ModalOverlay } from "./Modal";
import { IconBranch } from "./BranchIcons";
import { gitErrorMessage } from "../utils/branchCheckout";
import { isImeComposing } from "../utils/keyboard";
import type { BranchInfo } from "../types/git";
import IconClose from "~icons/codicon/close";
import LoadingIcon from "~icons/codicon/loading";
import "./Dialog.css";
import "./UpstreamPickerDialog.css";

interface Props {
  /**
   * remote：为本地分支挑一个远程跟踪分支（Set Upstream）；
   * local：为远程跟踪分支挑一个跟踪它的本地分支（Track as Upstream）。
   */
  mode: "remote" | "local";
  /** 发起选择的分支：mode=remote 时是本地分支，mode=local 时是远程跟踪分支。 */
  branch: BranchInfo;
  /** 调用方已加载的全量分支快照。 */
  branches: BranchInfo[];
  /** 操作目标仓库（「抓取」按钮用）；缺省 = 当前仓库。 */
  repoPath?: string | null;
  /** 确认：执行设置上游；返回错误文案则弹窗保持打开并显示。 */
  onConfirm: (picked: string) => Promise<string | undefined>;
  /** 抓取成功后回调：宿主据此刷新自己的分支快照（浮层列表 / 徽章）。 */
  onFetched?: () => void;
  onClose: () => void;
}

/** 取最后一个 `/` 之后的短名：`origin/feature/x` → `x`。 */
function shortNameOf(name: string): string {
  const idx = name.lastIndexOf("/");
  return idx > 0 ? name.substring(idx + 1) : name;
}

/**
 * 设置分支上游的选择弹窗（webview 内，替代 host 侧的 QuickPick）。
 *
 * 候选列表里与发起分支同名的项排在最前并默认选中（`feat` → `origin/feat`），
 * 其余按名称排序；支持筛选与 ↑↓ / Enter 键盘操作。远程候选为空时提供
 * 「抓取」按钮：刚配置、从未 fetch 过的 remote 在抓取前没有任何
 * refs/remotes，而 `git branch --set-upstream-to` 要求它真实存在。
 */
export function UpstreamPickerDialog({
  mode,
  branch,
  branches,
  repoPath,
  onConfirm,
  onFetched,
  onClose,
}: Props) {
  // 抓取后重新拉取的分支列表；null = 仍使用调用方的快照。
  const [reloaded, setReloaded] = useState<BranchInfo[] | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<"fetch" | "submit" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /**
   * 弹窗打开时的焦点目标（交给 ModalOverlay）：有筛选框就落在筛选框上，
   * 没有候选（无筛选框）则落在 body 上——键盘操作挂在 body 上，焦点必须在
   * 它内部才能收到按键。ref 挂载顺序是子先于父，所以筛选框先占到位，
   * body 的回调不会覆盖它。
   */
  const initialFocusRef = useRef<HTMLElement | null>(null);

  const candidates = useMemo(() => {
    const wantRemote = mode === "remote";
    const wanted = shortNameOf(branch.name);
    const list = (reloaded ?? branches).filter(
      (b) => b.isRemote === wantRemote,
    );
    const preferred = list.filter((b) => shortNameOf(b.name) === wanted);
    const rest = list
      .filter((b) => shortNameOf(b.name) !== wanted)
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      );
    return [...preferred, ...rest];
  }, [reloaded, branches, mode, branch.name]);

  const q = query.trim().toLowerCase();
  const visible = candidates.filter(
    (b) => !q || b.name.toLowerCase().includes(q),
  );

  // 没有选中项、或选中项已不在候选里（抓取后列表变化）→ 落到首选项。
  useEffect(() => {
    if (!selected || !candidates.some((b) => b.name === selected)) {
      setSelected(candidates[0]?.name ?? null);
    }
  }, [candidates, selected]);

  // 键盘移动选中项时跟随滚动。
  useEffect(() => {
    if (!selected) return;
    listRef.current
      ?.querySelector(`[data-name="${CSS.escape(selected)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const submit = async (name: string | null = selected) => {
    if (!name || busy) return;
    setBusy("submit");
    setError(null);
    try {
      const errMsg = await onConfirm(name);
      if (errMsg) setError(errMsg);
    } catch (err) {
      setError(gitErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const fetchRemotes = async () => {
    setBusy("fetch");
    setError(null);
    try {
      // 多远程 / 大仓库 fetch 耗时不可预估，与「检查远端更新」同口径 3 分钟。
      const target = repoPath ? { repoPath } : {};
      await bridge.request("fetchAll", target, { timeout: 180_000 });
      // fetchAll 已失效分支缓存，这里拿到的是抓取后的远程分支。
      const fresh = (await bridge.request("getBranches", target)) as
        | BranchInfo[]
        | null;
      setReloaded(Array.isArray(fresh) ? fresh : []);
      // 宿主（分支切换浮层）持有自己的分支快照与徽章，抓取后也要刷新，
      // 否则取消弹窗后浮层里仍然看不到新抓到的远程分支。
      onFetched?.();
    } catch (err) {
      setError(gitErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (busy) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (visible.length === 0) return;
      const idx = visible.findIndex((b) => b.name === selected);
      // 选中项不在筛选结果里时，上下键都先落到第一条可见项。
      const base = idx === -1 ? 0 : idx;
      const next =
        e.key === "ArrowDown"
          ? Math.min(base + 1, visible.length - 1)
          : Math.max(base - 1, 0);
      setSelected(visible[idx === -1 ? 0 : next].name);
    } else if (e.key === "Enter" && !isImeComposing(e.nativeEvent)) {
      e.preventDefault();
      void submit();
    }
  };

  const title =
    mode === "remote"
      ? t("Set Upstream for '{0}'", branch.name)
      : t("Set Upstream from '{0}'", branch.name);
  const help =
    mode === "remote"
      ? t("Select a remote-tracking branch for '{0}':", branch.name)
      : t("Select the local branch that should track '{0}':", branch.name);
  const confirmLabel = t("Set Upstream");

  let emptyHint: React.ReactNode = null;
  if (candidates.length === 0) {
    emptyHint =
      mode === "remote" ? (
        <>
          <span>
            {t("No remote branches available. Fetch the remote and try again.")}
          </span>
          <button
            type="button"
            className="dialog-btn dialog-btn-secondary"
            disabled={busy !== null}
            onClick={() => void fetchRemotes()}
          >
            {busy === "fetch" ? t("Fetching...") : t("Fetch")}
          </button>
        </>
      ) : (
        <span>{t("No local branches available")}</span>
      );
  } else if (visible.length === 0) {
    emptyHint = <span>{t("No matching branches")}</span>;
  }

  return (
    <ModalOverlay
      onClose={() => {
        if (!busy) onClose();
      }}
      ariaLabel={title}
      initialFocusRef={initialFocusRef}
      cardClass="modal-sm"
    >
      <div className="dialog-head">
        <span className="dialog-title">{title}</span>
        <button
          type="button"
          className="dialog-close"
          aria-label={t("Cancel")}
          disabled={busy !== null}
          onClick={onClose}
        >
          <IconClose />
        </button>
      </div>

      <div className="dialog-help">{help}</div>

      <div
        className="upstream-picker-body"
        tabIndex={-1}
        ref={(el) => {
          if (!initialFocusRef.current) initialFocusRef.current = el;
        }}
        onKeyDown={onKeyDown}
      >
        {candidates.length > 0 && (
          <input
            ref={(el) => {
              initialFocusRef.current = el;
            }}
            type="text"
            className="dialog-input"
            value={query}
            placeholder={t("Filter branches...")}
            spellCheck={false}
            aria-label={t("Filter branches...")}
            disabled={busy !== null}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}

        {candidates.length > 0 && (
          <div
            ref={listRef}
            className="upstream-picker-list"
            role="listbox"
            aria-label={help}
            // 行不可聚焦：阻止 mousedown 抢走筛选框焦点，键盘操作才连贯。
            onMouseDown={(e) => e.preventDefault()}
          >
            {visible.map((b) => (
              <div
                key={b.name}
                data-name={b.name}
                role="option"
                aria-selected={b.name === selected}
                className="upstream-picker-row"
                title={b.name}
                onClick={() => setSelected(b.name)}
                onDoubleClick={() => void submit(b.name)}
              >
                {/* 与侧栏分支行同一套图标：本地 / 远程都是描边分支图标。 */}
                <IconBranch style={{ color: "var(--description-fg)" }} />
                <span className="upstream-picker-row-name">{b.name}</span>
                {!b.isRemote && b.isCurrent ? (
                  <span className="upstream-picker-row-note">
                    {t("Current branch")}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        )}

        {emptyHint && (
          <div className="upstream-picker-hint">
            {busy === "fetch" ? (
              <LoadingIcon className="upstream-picker-spin" />
            ) : null}
            {emptyHint}
          </div>
        )}
      </div>

      {error && (
        <div className="dialog-error" role="alert">
          {error}
        </div>
      )}

      <div className="dialog-actions">
        <span className="dialog-spacer" />
        <button
          type="button"
          className="dialog-btn dialog-btn-secondary"
          disabled={busy !== null}
          onClick={onClose}
        >
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="dialog-btn dialog-btn-primary"
          disabled={!selected || busy !== null}
          onClick={() => void submit()}
        >
          {confirmLabel}
        </button>
      </div>
    </ModalOverlay>
  );
}
