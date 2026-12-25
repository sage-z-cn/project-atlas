import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bridge } from "../bridge";
import { useCommitStore } from "../store/commit-store";
import { usePanelStore } from "../store/panel-store";
import type { RepoInfo, RepoStatus } from "../types/git";
import { applyRepoOrder } from "../utils/repoOrder";
import type { BranchChangeReason } from "../utils/branchCheckout";
import { t } from "../i18n";
import RepoIcon from "~icons/codicon/repo";
import RepoSelectedIcon from "~icons/codicon/repo-selected";
import BranchIcon from "~icons/codicon/git-branch";
import ChevronDownIcon from "~icons/codicon/chevron-down";
import LoadingIcon from "~icons/codicon/loading";
import { RepoContextMenu } from "./RepoContextMenu";
import { RepoBranchPopover } from "./RepoBranchPopover";
import "./RepoSelector.css";

interface Props {
  /** Which store backs this selector — each webview owns its own store, but
   *  both listen to the host-broadcast repoChanged event so they stay in sync. */
  store: "panel" | "commit";
  /** 分支操作成功后回调，参数为目标仓库 path（可能不是当前仓库）与操作原因。 */
  onBranchChanged?: (repoPath: string, reason: BranchChangeReason) => void;
  /**
   * 分支浮层里「新建分支」的宿主实现（日志面板传入自己的 CreateBranchDialog）。
   * 缺省用全局 PromptDialog 从指定起点创建并切换。
   */
  onCreateBranch?: (startPoint: string, defaultName: string) => void;
}

/**
 * Repo chip list for picking the active repo (phase B').
 *
 * Orientation is vertical in both hosts: the git-log panel hosts it inside the
 * branch sidebar (above the Current Branch row), and the commit panel hosts it
 * at the top of the narrow activity-bar sidebar. Chips therefore stack.
 *
 * Multi-repo chips are draggable to reorder the list; the new order is
 * persisted host-side under `gitAtlas.repoOrder` and shared across both views.
 * Right-click also offers direction-aware move actions (Up/Down) for precise
 * tweaks.
 *
 * Each chip's branch label is a branch-switch trigger: clicking it opens
 * RepoBranchPopover for THAT repo (not necessarily the active one). The host
 * can also request it via the `showBranchSwitcher` event (status bar click).
 */
export function RepoSelector({
  store,
  onBranchChanged,
  onCreateBranch,
}: Props) {
  return store === "panel" ? (
    <PanelRepoSelector
      onBranchChanged={onBranchChanged}
      onCreateBranch={onCreateBranch}
    />
  ) : (
    <CommitRepoSelector
      onBranchChanged={onBranchChanged}
      onCreateBranch={onCreateBranch}
    />
  );
}

/** Persist display order + optimistically mirror it into the given store. */
async function persistRepoOrder(
  store: "panel" | "commit",
  order: string[],
): Promise<void> {
  try {
    const res = (await bridge.request("setRepoOrder", { order })) as {
      success?: boolean;
      repos?: RepoInfo[];
    };

    // 响应带完整列表时直接作为 incoming；否则回退用 order 路径从当前
    // 列表检索构造（对 applyRepoOrder 两者等价，只提供顺序信息）。
    const reorder = (current: RepoInfo[]): RepoInfo[] => {
      const incoming =
        Array.isArray(res?.repos) && res.repos.length > 0
          ? res.repos
          : order.flatMap((p) => {
              const hit = current.find((r) => r.path === p);
              return hit ? [hit] : [];
            });
      return applyRepoOrder(current, incoming);
    };

    if (store === "panel") {
      usePanelStore.setState({ repos: reorder(usePanelStore.getState().repos) });
    } else {
      useCommitStore.setState({
        repos: reorder(useCommitStore.getState().repos),
      });
    }
  } catch (err) {
    console.error("setRepoOrder failed:", err);
  }
}

function PanelRepoSelector({
  onBranchChanged,
  onCreateBranch,
}: Pick<Props, "onBranchChanged" | "onCreateBranch">) {
  return (
    <RepoSelectorBody
      store="panel"
      repos={usePanelStore((s) => s.repos)}
      currentRepoPath={usePanelStore((s) => s.currentRepoPath)}
      switchRepo={usePanelStore((s) => s.switchRepo)}
      repoStatuses={usePanelStore((s) => s.repoStatuses)}
      refreshingRepos={usePanelStore((s) => s.refreshingRepos)}
      onBranchChanged={
        onBranchChanged ??
        // 只刷目标仓库的 chip（分支名 + 徽章）；提交图由 gitStateChanged 事件刷新。
        ((repoPath) => void usePanelStore.getState().fetchRepoStatuses([repoPath]))
      }
      onCreateBranch={onCreateBranch}
      orientation="vertical"
    />
  );
}

function CommitRepoSelector({
  onBranchChanged,
  onCreateBranch,
}: Pick<Props, "onBranchChanged" | "onCreateBranch">) {
  return (
    <RepoSelectorBody
      store="commit"
      repos={useCommitStore((s) => s.repos)}
      currentRepoPath={useCommitStore((s) => s.currentRepoPath)}
      switchRepo={useCommitStore((s) => s.switchRepo)}
      repoStatuses={useCommitStore((s) => s.repoStatuses)}
      refreshingRepos={useCommitStore((s) => s.refreshingRepos)}
      successFlash={useCommitStore((s) => s.successFlash)}
      onBranchChanged={
        onBranchChanged ??
        ((repoPath, reason) =>
          useCommitStore.getState().branchCheckoutDone(repoPath, reason))
      }
      onCreateBranch={onCreateBranch}
      orientation="vertical"
    />
  );
}

/** 分支切换浮层的打开状态：目标仓库 + 触发器位置快照 + 触发器实时查找函数。 */
interface BranchMenuState {
  repo: RepoInfo;
  left: number;
  bottom: number;
  getTrigger: () => HTMLElement | null;
}

interface BodyProps {
  store: "panel" | "commit";
  repos: RepoInfo[];
  currentRepoPath: string | null;
  switchRepo: (path: string) => Promise<void>;
  /** Per-repo ahead/behind/dirty counts keyed by repo path (for chip badges). */
  repoStatuses: Record<string, RepoStatus>;
  /** host 快照中正在刷新的仓库，chip 最右渲染旋转 loading。 */
  refreshingRepos: string[];
  /**
   * 推送成功后短暂打勾，值为目标仓库 path：仅命中该仓库 chip（单仓库
   * strip 则是唯一 chip），用 ✓ 替换 ahead/behind（dirty 仍显示），约 3s
   * 后恢复。即使推送期间切走，打勾也只落在真正被推送的仓库上。
   * 仅 commit 面板启用。
   */
  successFlash?: string | null;
  /** Layout direction: both current hosts pass "vertical" (branch/commit sidebars). */
  orientation: "horizontal" | "vertical";
  /** 分支操作成功后回调（参数为目标仓库 path 与操作原因）。 */
  onBranchChanged: (repoPath: string, reason: BranchChangeReason) => void;
  /** 「新建分支」的宿主实现；缺省走全局 PromptDialog。 */
  onCreateBranch?: (startPoint: string, defaultName: string) => void;
}

function RepoSelectorBody({
  store,
  repos,
  currentRepoPath,
  switchRepo,
  repoStatuses,
  refreshingRepos,
  successFlash,
  orientation,
  onBranchChanged,
  onCreateBranch,
}: BodyProps) {
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    repo: RepoInfo;
  } | null>(null);
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [overPath, setOverPath] = useState<string | null>(null);
  /**
   * Insertion side relative to the hovered chip. Pointer on the first half
   * (top in vertical / left in horizontal) = insert before; second half =
   * insert after — so dragging onto the bottom of the last vertical chip
   * draws the indicator BELOW it, not above.
   */
  const [dropSide, setDropSide] = useState<"before" | "after">("before");
  const [branchMenu, setBranchMenu] = useState<BranchMenuState | null>(null);
  /** 各仓库 chip 上分支触发器元素：浮层定位 + 「点触发器不算点外部」都靠它。 */
  const triggerEls = useRef(new Map<string, HTMLElement>());

  /**
   * Deep-scan progress. A scan may be started from this webview or from the
   * view/title command, so the indicator is driven solely by the host's
   * repoScanStateChanged event; the stores stay unaware of it.
   */
  const [scanning, setScanning] = useState(false);

  useEffect(() => {
    return bridge.onEvent((event, data) => {
      if (event !== "repoScanStateChanged") return;
      const state = data as { scanning?: boolean } | null;
      if (typeof state?.scanning !== "boolean") return;
      setScanning(state.scanning);
    });
  }, []);

  /**
   * 分支浮层的打开状态：目标仓库 + 触发器位置快照。fallback 是右键菜单入口
   * 的坐标——该 chip 还没渲染出分支触发器（状态未就绪）时用它定位。
   */
  const buildBranchMenu = useCallback(
    (repo: RepoInfo, fallback?: { x: number; y: number }): BranchMenuState => {
      const trigger = triggerEls.current.get(repo.path);
      const rect = trigger?.getBoundingClientRect();
      return {
        repo,
        left: rect?.left ?? fallback?.x ?? 8,
        bottom: rect?.bottom ?? fallback?.y ?? 30,
        // 按仓库 path 实时查找触发器（不存元素快照）：仓库数变化时 chip 列表
        // 会整体重建，旧节点已从 DOM 移除，快照会让「点触发器不算点外部」失效。
        getTrigger: () => triggerEls.current.get(repo.path) ?? null,
      };
    },
    [],
  );

  /** 点击触发器：再点一次已打开的那个仓库即收起。 */
  const toggleBranchMenu = useCallback(
    (repo: RepoInfo) => {
      setBranchMenu((current) =>
        current?.repo.path === repo.path ? null : buildBranchMenu(repo),
      );
    },
    [buildBranchMenu],
  );

  /**
   * host 发起的分支切换入口（状态栏点击）。广播面向所有 webview，只有被
   * host 选中的面板响应——否则隐藏的那个面板里会留下一个看不见的浮层。
   */
  const host = store === "panel" ? "log" : "commit";
  /** 仓库列表尚未就绪时到达的 host 请求：等列表里出现目标仓库再打开。 */
  const pendingHostOpen = useRef<string | null>(null);
  const latest = useRef({ repos, currentRepoPath });
  useEffect(() => {
    latest.current = { repos, currentRepoPath };
  });

  useEffect(() => {
    const openFromHost = (repoPath: string | null | undefined): boolean => {
      const { repos, currentRepoPath } = latest.current;
      const target =
        repos.find((r) => r.path === repoPath) ??
        repos.find((r) => r.path === currentRepoPath) ??
        null;
      if (!target) return false;
      // 只打开、不开关切换：同一请求重复到达时不会把已打开的浮层关掉。
      setBranchMenu(buildBranchMenu(target));
      return true;
    };
    const off = bridge.onEvent((event, data) => {
      if (event !== "showBranchSwitcher") return;
      const payload = (data ?? {}) as {
        host?: string;
        repoPath?: string | null;
      };
      if (payload.host !== host) return;
      if (!openFromHost(payload.repoPath)) {
        pendingHostOpen.current = payload.repoPath ?? null;
      }
      // 已挂载时靠这条事件打开；顺手清掉 host 的待取槽位，避免本面板稍后
      // 重新挂载时把同一个请求再弹一次。
      void bridge
        .request("consumePendingBranchSwitcher", { host })
        .catch(() => {});
    });
    // 面板还没挂载时状态栏点击的广播会丢失：host 把请求存进单槽，挂载后
    // 在这里取回（与日志面板的 consumePendingFocus 同一套时序兜底）。
    let disposed = false;
    bridge
      .request("consumePendingBranchSwitcher", { host })
      .then((res) => {
        if (disposed) return;
        const repoPath = (res as { repoPath?: string | null } | null)
          ?.repoPath;
        if (!repoPath) return;
        // 通常此刻仓库列表已就绪，直接打开；未就绪才挂起等列表到位
        // （不能无条件挂起：列表不再变化时挂起项不会被消费，反而会在之后
        // 任何一次列表更新时莫名其妙地弹出）。
        if (!openFromHost(repoPath)) pendingHostOpen.current = repoPath;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      off();
    };
  }, [host, buildBranchMenu]);

  // 仓库列表就绪后，兑现之前挂起的 host 请求。
  useEffect(() => {
    const pending = pendingHostOpen.current;
    if (pending === null || repos.length === 0) return;
    const target = repos.find((r) => r.path === pending);
    if (!target) return;
    pendingHostOpen.current = null;
    setBranchMenu(buildBranchMenu(target));
  }, [repos, buildBranchMenu]);

  // 浮层的目标仓库被移除（rescan 后消失）时关掉浮层。
  useEffect(() => {
    if (
      branchMenu &&
      repos.length > 0 &&
      !repos.some((r) => r.path === branchMenu.repo.path)
    ) {
      setBranchMenu(null);
    }
  }, [repos, branchMenu]);

  const openMenu = (e: React.MouseEvent, repo: RepoInfo) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, repo });
  };

  const closeMenu = useCallback(() => setMenu(null), []);

  const menuEl = menu && (
    <RepoContextMenu
      x={menu.x}
      y={menu.y}
      repo={menu.repo}
      repos={repos}
      orientation={orientation}
      onClose={closeMenu}
      onReorder={(order) => void persistRepoOrder(store, order)}
      onSwitchBranch={() => {
        closeMenu();
        // 右键菜单入口：一律打开（不是开关切换）。
        setBranchMenu(buildBranchMenu(menu.repo, { x: menu.x, y: menu.y }));
      }}
    />
  );

  const branchMenuEl = branchMenu &&
    createPortal(
      <RepoBranchPopover
        repo={branchMenu.repo}
        isActiveRepo={branchMenu.repo.path === currentRepoPath}
        anchor={{ left: branchMenu.left, bottom: branchMenu.bottom }}
        getTrigger={branchMenu.getTrigger}
        onClose={() => setBranchMenu(null)}
        onChanged={onBranchChanged}
        onCreateBranch={onCreateBranch}
      />,
      document.body,
    );

  // `from` 由调用方解析（内部拖拽用闭包 dragPath，外部拖入回退读
  // dataTransfer）——不能在内部读 dragPath：onDrop 里同步调用本函数时
  // setState 尚未生效，闭包值会是旧值。
  const handleDrop = (
    from: string | null,
    targetPath: string,
    side: "before" | "after",
  ) => {
    setDragPath(null);
    setOverPath(null);
    if (!from || from === targetPath) return;
    const paths = repos.map((r) => r.path);
    const fromIdx = paths.indexOf(from);
    const toIdx = paths.indexOf(targetPath);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;

    const next = [...paths];
    next.splice(fromIdx, 1);
    // After removing `fromIdx`, indices left of it shift down by 1.
    // "before target": insert at the (possibly shifted) target index.
    // "after target":  insert one slot past the (possibly shifted) target.
    const insertAt =
      side === "after"
        ? fromIdx < toIdx
          ? toIdx
          : toIdx + 1
        : fromIdx < toIdx
          ? toIdx - 1
          : toIdx;
    next.splice(insertAt, 0, from);
    void persistRepoOrder(store, next);
  };

  // No repos: nothing to render.
  if (repos.length === 0) return null;

  // Single-repo workspace: a read-only status strip.
  if (repos.length === 1) {
    const repo = repos[0];
    return (
      <div className={`repo-selector ${orientation} readonly`}>
        <div
          className="repo-chip"
          title={repo.path}
          onContextMenu={(e) => openMenu(e, repo)}
        >
          <RepoSelectedIcon width={14} height={14} />
          <span className="repo-name">{repo.name}</span>
          <RepoBranch
            repo={repo}
            status={repoStatuses[repo.path]}
            open={branchMenu?.repo.path === repo.path}
            onToggle={toggleBranchMenu}
            triggerEls={triggerEls}
          />
          <RepoBadges
            status={repoStatuses[repo.path]}
            flashSuccess={successFlash === repo.path}
          />
          {refreshingRepos.includes(repo.path) && (
            <LoadingIcon className="repo-refreshing" width={12} height={12} />
          )}
          {scanning && (
            <span
              className="repo-scanning-indicator"
              title={t("Scanning deeper folders...")}
              role="status"
              aria-label={t("Scanning deeper folders...")}
            >
              <LoadingIcon
                className="repo-scanning-spin"
                width={12}
                height={12}
              />
            </span>
          )}
        </div>
        {menuEl}
        {branchMenuEl}
      </div>
    );
  }

  return (
    <div className={`repo-selector ${orientation}`}>
      {repos.map((repo) => {
        const isDragging = dragPath === repo.path;
        const isDropTarget =
          !!overPath &&
          overPath === repo.path &&
          !!dragPath &&
          dragPath !== repo.path;
        return (
          <button
            key={repo.path}
            type="button"
            className={[
              "repo-chip",
              repo.path === currentRepoPath ? "active" : "",
              isDragging ? "dragging" : "",
              isDropTarget
                ? dropSide === "after"
                  ? "drop-after"
                  : "drop-before"
                : "",
            ]
              .filter(Boolean)
              .join(" ")}
            title={`${repo.path}\n${t("Drag to reorder")}`}
            draggable
            onClick={() => void switchRepo(repo.path)}
            onContextMenu={(e) => openMenu(e, repo)}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", repo.path);
              setDragPath(repo.path);
              setDropSide("before");
            }}
            onDragEnd={() => {
              setDragPath(null);
              setOverPath(null);
            }}
            onDragOver={(e) => {
              if (!dragPath || dragPath === repo.path) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              const rect = e.currentTarget.getBoundingClientRect();
              const side =
                orientation === "vertical"
                  ? e.clientY < rect.top + rect.height / 2
                    ? "before"
                    : "after"
                  : e.clientX < rect.left + rect.width / 2
                    ? "before"
                    : "after";
              setOverPath(repo.path);
              setDropSide(side);
            }}
            onDragLeave={() => {
              if (overPath === repo.path) setOverPath(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              // 外部拖入（未经本组件 onDragStart）时 dragPath 为 null，回退
              // 读 dataTransfer；getData 无数据返回空串，用 || 归一为 null。
              // 非 repo path 的外部文本由 handleDrop 内 indexOf < 0 兜底早退。
              const from =
                dragPath || e.dataTransfer.getData("text/plain") || null;
              handleDrop(from, repo.path, dropSide);
            }}
          >
            {repo.path === currentRepoPath ? (
              <RepoSelectedIcon width={14} height={14} />
            ) : (
              <RepoIcon width={14} height={14} />
            )}
            <span className="repo-name">{repo.name}</span>
            <RepoBranch
              repo={repo}
              status={repoStatuses[repo.path]}
              open={branchMenu?.repo.path === repo.path}
              onToggle={toggleBranchMenu}
              triggerEls={triggerEls}
            />
            <RepoBadges
              status={repoStatuses[repo.path]}
              flashSuccess={successFlash === repo.path}
            />
            {refreshingRepos.includes(repo.path) && (
              <LoadingIcon className="repo-refreshing" width={12} height={12} />
            )}
          </button>
        );
      })}
      {scanning && (
        <div className="repo-scanning-chip" role="status">
          <LoadingIcon className="repo-scanning-spin" width={12} height={12} />
          <span>{t("Scanning...")}</span>
        </div>
      )}
      {menuEl}
      {branchMenuEl}
    </div>
  );
}

interface RepoBranchProps {
  repo: RepoInfo;
  status?: RepoStatus;
  /** 该仓库的分支浮层是否打开。 */
  open: boolean;
  onToggle: (repo: RepoInfo) => void;
  /** 各 chip 的触发器元素登记表（供浮层定位与「点触发器不算点外部」）。 */
  triggerEls: React.MutableRefObject<Map<string, HTMLElement>>;
}

/**
 * Current-branch label + branch-switch trigger. Renders a git-branch glyph +
 * branch name between the repo name and the status badges; clicking it opens
 * the branch popover for this repo, while the rest of the chip keeps switching
 * the active repo.
 *
 * The label reads `HEAD` when the repo has no current branch (detached HEAD or
 * a repo without commits — RepoStatus cannot tell them apart): the switcher is
 * exactly how you get back onto a branch from detached HEAD, so the trigger
 * must stay available. Nothing renders until the status has loaded at all,
 * otherwise every chip would flash `HEAD` during startup.
 *
 * chip 本体是一个 <button>，内部不能再嵌套按钮：触发器是带 role="button" 的
 * span。它落在 chip 的键盘可达路径上（Tab 进入 chip 后再 Tab 一步），Enter /
 * Space 打开浮层，筛选框自动聚焦。
 */
function RepoBranch({ repo, status, open, onToggle, triggerEls }: RepoBranchProps) {
  const branch = status?.branch;
  if (!status) return null;
  const switchHint = t("Click to switch branch");
  return (
    <span className="repo-branch">
      <span
        ref={(el) => {
          if (el) triggerEls.current.set(repo.path, el);
          else triggerEls.current.delete(repo.path);
        }}
        className="repo-branch-trigger"
        role="button"
        tabIndex={0}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("Switch Branch")}
        title={branch ? `${t("Branch: {0}", branch)}\n${switchHint}` : switchHint}
        onClick={(e) => {
          // 不冒泡到 chip：chip 的点击是「切换当前仓库」。
          e.stopPropagation();
          onToggle(repo);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          // 阻止外层 <button> 的默认激活（同样会触发切仓）与 Space 滚动。
          e.preventDefault();
          e.stopPropagation();
          onToggle(repo);
        }}
        onKeyUp={(e) => {
          // Space 的点击激活发生在 keyup，这里也要拦。
          if (e.key !== " ") return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <BranchIcon width={12} height={12} />
        <span className="branch-name">{branch || t("HEAD")}</span>
        <ChevronDownIcon className="repo-branch-chevron" width={12} height={12} />
      </span>
    </span>
  );
}

/**
 * ahead/behind/dirty badge cluster. Each badge renders only when its count is
 * truthy: `null` (no comparison ref / detached HEAD) hides ↑↓, and `0` hides
 * any of them. When all are zero/null the whole cluster is absent.
 */
function RepoBadges({
  status,
  flashSuccess,
}: {
  status?: RepoStatus;
  flashSuccess?: boolean;
}) {
  const { ahead, behind, dirty } = status ?? {};
  if (flashSuccess) {
    return (
      <span className="repo-badges">
        <span className="badge success-flash" title={t("Push succeeded")}>
          ✓
        </span>
        {dirty ? (
          <span className="badge dirty" title={t("{0} uncommitted files", dirty)}>
            ●{dirty}
          </span>
        ) : null}
      </span>
    );
  }
  if (!ahead && !behind && !dirty) return null;
  return (
    <span className="repo-badges">
      {ahead ? (
        <span className="badge ahead" title={t("Push {0} commits ahead", ahead)}>
          ↑{ahead}
        </span>
      ) : null}
      {behind ? (
        <span className="badge behind" title={t("Pull {0} commits behind", behind)}>
          ↓{behind}
        </span>
      ) : null}
      {dirty ? (
        <span className="badge dirty" title={t("{0} uncommitted files", dirty)}>
          ●{dirty}
        </span>
      ) : null}
    </span>
  );
}
