import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bridge } from "../bridge";
import { t } from "../i18n";
import { useClampedPosition } from "../hooks/useClampedPosition";
import { useMenuDismiss, type MenuDismissReason } from "../hooks/useMenuDismiss";
import { isImeComposing } from "../utils/keyboard";
import {
  BRANCH_OP_TIMEOUT_MS,
  checkoutBranch,
  gitErrorMessage,
  promptBranchName,
  type BranchChangeReason,
} from "../utils/branchCheckout";
import {
  branchesToFlatTree,
  branchesToTree,
  loadBranchGroupByDirectory,
  moveCurrentToTop,
  type TreeNode,
} from "../utils/branchTree";
import { requestPrompt, usePromptStore } from "../store/prompt-store";
import { useConfirmStore } from "../store/confirm-store";
import type { BranchInfo, RepoInfo } from "../types/git";
import { BranchContextMenu } from "./BranchContextMenu";
import { UpstreamPickerDialog } from "./UpstreamPickerDialog";
import {
  IconBranch,
  IconChevronDown,
  IconChevronRight,
  IconFolder,
  IconTag,
} from "./BranchIcons";
import AddIcon from "~icons/codicon/add";
import SearchIcon from "~icons/codicon/search";
import CloseIcon from "~icons/codicon/close";
import LoadingIcon from "~icons/codicon/loading";
import "./Dialog.css";
import "./RepoBranchPopover.css";

interface Props {
  /** 切换分支的目标仓库（可以不是当前仓库：请求显式带 repoPath）。 */
  repo: RepoInfo;
  /** 目标仓库是否就是当前仓库。推送面板只能作用于当前仓库，否则不提供「Push...」。 */
  isActiveRepo: boolean;
  /** 触发器的位置快照：浮层左对齐其左边缘、展开在其正下方。 */
  anchor: { left: number; bottom: number };
  /**
   * 触发器元素查找函数（按仓库实时查找）：chip 列表可能因仓库数变化整体
   * 重建，元素快照会指向已移除的节点，导致「点触发器不算点外部」失效。
   */
  getTrigger: () => HTMLElement | null;
  onClose: () => void;
  /** 分支操作成功后回调（浮层可能已先行关闭，回调仍会执行）。 */
  onChanged: (repoPath: string, reason: BranchChangeReason) => void;
  /**
   * 「新建分支」入口，由宿主注入自己的新建分支对话框（日志面板用带起点
   * 选择、检出开关的 CreateBranchDialog）；缺省用全局 PromptDialog 从指定
   * 起点创建并切换。
   */
  onCreateBranch?: (startPoint: string, defaultName: string) => void;
}

type BranchGroup = "local" | "remote";

/**
 * 浮层列表的一行。前两类是结构行（分组标题 / 目录节点，点击折叠），hint
 * 是分组内的空态提示（不可激活），其余是「新建分支」与分支。
 */
type Row =
  | { kind: "create" }
  | { kind: "group"; group: BranchGroup; collapsed: boolean }
  | { kind: "hint"; text: string }
  | { kind: "dir"; key: string; name: string; depth: number; collapsed: boolean }
  | { kind: "branch"; branch: BranchInfo; label: string; depth: number };

/**
 * 仓库 chip 上分支标签的分支切换浮层（commit 面板与日志面板共用）。
 *
 * 列表的样式与形态对齐日志面板侧栏的分支树：`Local` / `Remote` 两个分组
 * 标题、当前分支置顶（加粗 + 金色标签图标）、行首缩进与图标、悬停显示
 * `→ 上游`、行尾 ↗/↙ 领先落后计数；「按目录分组」跟随侧栏的开关（同一个
 * localStorage 偏好），平铺时显示全名，分组时目录可折叠、叶子只显示末段。
 * 树的构建与排序直接复用侧栏的 branchTree 工具。
 *
 * 分支行右键打开的是侧栏同一个 BranchContextMenu（检出、新建、变基、合并、
 * 重命名、删除、上游、更新、推送……），菜单项与确认弹窗完全一致。菜单里
 * 的修改操作成功后浮层重拉分支列表，失败把 git 的报错显示在浮层底部。
 *
 * 「新建分支」排在列表最前，其后依次是 Local、Remote 两个分组（默认都
 * 展开）。打开时才向 host 拉取该仓库的分支列表，数据只存在于浮层内部。
 * 全程 webview 内实现——询问分支名、选择上游都走 webview 内的弹窗。
 *
 * 浮层 portal 到 body（RepoSelector 自身 overflow 会裁掉内联浮层），并由
 * RepoSelectorBody 层级渲染而不是 chip 内部，避免浮层里的点击沿 React 树
 * 冒泡到 chip 的切仓 / 拖拽处理。
 */
export function RepoBranchPopover({
  repo,
  isActiveRepo,
  anchor,
  getTrigger,
  onClose,
  onChanged,
  onCreateBranch,
}: Props) {
  // null = 首次加载中
  const [branches, setBranches] = useState<BranchInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // 每次成功修改后 +1，触发重拉分支列表。
  const [reloadSeq, setReloadSeq] = useState(0);
  const [query, setQuery] = useState("");
  // 两个分组默认都展开，与日志面板侧栏一致。
  const [groupsCollapsed, setGroupsCollapsed] = useState<Record<BranchGroup, boolean>>({
    local: false,
    remote: false,
  });
  // 目录节点的折叠状态（仅「按目录分组」时有目录行），键 = 分组:完整路径。
  const [dirCollapsed, setDirCollapsed] = useState<Record<string, boolean>>({});
  const [groupByDir] = useState(loadBranchGroupByDirectory);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 键盘高亮行在 rows 中的下标；-1 = 未高亮（焦点在筛选框）。鼠标悬停走
  // CSS :hover，不占用这个下标。
  const [activeIndex, setActiveIndex] = useState(-1);
  // 分支行右键菜单；null = 关闭。
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    branch: BranchInfo;
  } | null>(null);
  // 菜单「设置上游 / 跟踪为上游」打开的选择弹窗；null = 关闭。
  const [upstreamPicker, setUpstreamPicker] = useState<{
    mode: "remote" | "local";
    branch: BranchInfo;
  } | null>(null);
  // 弹窗（上游选择 / 全局输入弹窗 / 全局确认弹窗）打开期间浮层不响应关闭。
  const promptOpen = usePromptStore((s) => s.prompt !== null);
  const confirmOpen = useConfirmStore((s) => s.prompt !== null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const ignoreRef = useMemo<React.RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        return getTrigger();
      },
    }),
    [getTrigger],
  );
  /** 右键菜单的根元素：登记为「点击不算点浮层外部」的区域。 */
  const ctxMenuElRef = useRef<HTMLDivElement | null>(null);
  const ignoreRefs = useMemo(
    () => [ignoreRef, ctxMenuElRef],
    [ignoreRef, ctxMenuElRef],
  );
  const registerMenuEl = useCallback((el: HTMLDivElement | null) => {
    ctxMenuElRef.current = el;
  }, []);
  // 最新的 onClose / onChanged，供不随渲染重建的回调读取。
  const latest = useRef({ onClose, onChanged });
  useEffect(() => {
    latest.current = { onClose, onChanged };
  });

  // 宽度贴合窄侧栏：侧栏多宽浮层就多宽，最宽 300；高度用触发器下方的剩余
  // 视口空间，这样 useClampedPosition 不需要把浮层往上拉去盖住 chip。
  const width = Math.min(300, window.innerWidth - 8);
  const x = Math.max(4, Math.min(anchor.left, window.innerWidth - width - 4));
  const maxHeight = Math.max(
    160,
    Math.min(440, window.innerHeight - anchor.bottom - 8),
  );
  const { ref, pos } = useClampedPosition(x, anchor.bottom + 4);

  /**
   * 关闭请求的统一决策点：
   * - 右键菜单开着时 Escape 只关菜单（菜单自己的监听会处理）；
   * - 弹窗（上游选择 / 全局输入 / 确认弹窗）开着时不关——弹窗盖在浮层上面，
   *   取消弹窗后用户应该还能接着在列表上操作；
   * - 点到右键菜单里不算点外部（ignoreRefs 已排除），其余情况照常关闭。
   */
  const modalOpen = upstreamPicker !== null || promptOpen || confirmOpen;
  const handleDismiss = useCallback(
    (reason: MenuDismissReason) => {
      if (reason === "escape" && ctxMenu) return;
      if (modalOpen) return;
      latest.current.onClose();
    },
    [ctxMenu, modalOpen],
  );
  useMenuDismiss(ref, handleDismiss, ignoreRefs);

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    let cancelled = false;
    // 首次加载清空旧状态；重拉（reloadSeq > 0）时列表原样保留，拿到新数据
    // 再整体替换，避免操作成功后列表闪一下「加载中」。
    if (reloadSeq === 0) {
      setBranches(null);
      setLoadError(null);
    }
    bridge
      .request("getBranches", { repoPath: repo.path })
      .then((res) => {
        if (cancelled) return;
        setBranches(Array.isArray(res) ? (res as BranchInfo[]) : []);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (reloadSeq > 0) setError(gitErrorMessage(err));
        else setLoadError(gitErrorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [repo.path, reloadSeq]);

  /** 菜单里的操作成功后：重拉列表 + 通知宿主（chip 徽章、提交面板刷新）。
   *  reason 默认 "other"：只有检出 / 新建并切换会重置提交面板的 amend。 */
  const notifyChanged = useCallback(
    (reason: BranchChangeReason = "other") => {
      setReloadSeq((seq) => seq + 1);
      latest.current.onChanged(repo.path, reason);
    },
    [repo.path],
  );

  const { rows, locals, activatable } = useMemo(() => {
    const all = branches ?? [];
    const q = query.trim().toLowerCase();
    const match = (b: BranchInfo) => !q || b.name.toLowerCase().includes(q);
    // 当前分支排第一；sort 稳定，其余保持 git 的字母序。
    const locals = all
      .filter((b) => !b.isRemote)
      .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
    const rows: Row[] = [{ kind: "create" }];

    const emitGroup = (group: BranchGroup, list: BranchInfo[], emptyText: string) => {
      // 筛选时分组一律展开：折叠着的分组会让匹配项不可达。
      const collapsed = !q && groupsCollapsed[group];
      rows.push({ kind: "group", group, collapsed });
      if (collapsed) return;
      if (list.length === 0) {
        rows.push({ kind: "hint", text: emptyText });
        return;
      }
      const tree = groupByDir ? branchesToTree(list) : branchesToFlatTree(list);
      // 本地分支：当前分支（或它所在的目录）挪到最前，与侧栏一致。
      const roots = group === "local" ? moveCurrentToTop(tree) : tree;
      const walk = (nodes: TreeNode[], depth: number) => {
        for (const node of nodes) {
          if (node.isLeaf && node.branch) {
            rows.push({
              kind: "branch",
              branch: node.branch,
              // 分组时叶子只显示末段名称（目录名已经在上层），平铺显示全名。
              label: groupByDir ? node.name : node.branch.name,
              depth,
            });
            continue;
          }
          const key = `${group}:${node.fullPath}`;
          const isCollapsed = !!dirCollapsed[key];
          rows.push({ kind: "dir", key, name: node.name, depth, collapsed: isCollapsed });
          if (!isCollapsed) walk(node.children, depth + 1);
        }
      };
      walk(roots, 0);
    };

    // 没有任何分支（尚未提交过的仓库）时不提供新建：没有 HEAD 可作起点。
    if (all.length === 0) rows.length = 0;
    emitGroup("local", locals.filter(match), t("No local branches"));
    emitGroup("remote", all.filter((b) => b.isRemote && match(b)), t("No remote branches"));

    const activatable = rows.flatMap((row, index) =>
      row.kind === "hint" ? [] : [index],
    );
    return { rows, locals, activatable };
  }, [branches, query, groupByDir, groupsCollapsed, dirCollapsed]);

  // 键盘高亮行跟随滚动。
  useEffect(() => {
    if (activeIndex < 0) return;
    listRef.current
      ?.querySelector(`[data-row="${activeIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const selectBranch = async (branch: BranchInfo) => {
    if (busyRef.current) return;
    if (branch.isCurrent) {
      onClose();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const changed = await checkoutBranch(
        branch,
        locals,
        promptBranchName,
        repo.path,
      );
      if (!changed) return;
      onChanged(repo.path, "checkout");
      onClose();
    } catch (err) {
      setError(gitErrorMessage(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  /**
   * 新建分支。宿主有自己的对话框（日志面板的 CreateBranchDialog）时交给
   * 宿主并收起浮层——那个对话框不受浮层管控；否则用全局 PromptDialog 从
   * startPoint 创建并切换（与侧栏对话框默认勾选「检出」一致），浮层保持
   * 打开，成功后列表刷新能看到新分支。
   */
  const createBranch = (startPoint: string, defaultName: string) => {
    // 从右键菜单的「New Branch from…」进来时先收起菜单（与侧栏调用处一致）。
    setCtxMenu(null);
    if (onCreateBranch) {
      onClose();
      onCreateBranch(startPoint, defaultName);
      return;
    }
    void requestPrompt({
      title: t("Create New Branch"),
      label:
        startPoint === "HEAD"
          ? t("Create from HEAD and switch to it")
          : t("Create from '{0}' and switch to it", startPoint),
      initialValue: defaultName || undefined,
      placeholder: "branch-name",
      confirmLabel: t("Create"),
      onSubmit: async (name) => {
        try {
          await bridge.request(
            "createBranch",
            {
              newBranchName: name,
              startPoint,
              checkout: true,
              repoPath: repo.path,
            },
            { timeout: BRANCH_OP_TIMEOUT_MS },
          );
        } catch (err) {
          return gitErrorMessage(err);
        }
        notifyChanged("checkout");
        return undefined;
      },
    });
  };

  const toggleRow = (row: Row) => {
    if (row.kind === "group") {
      setGroupsCollapsed((current) => ({
        ...current,
        [row.group]: !current[row.group],
      }));
    } else if (row.kind === "dir") {
      setDirCollapsed((current) => ({ ...current, [row.key]: !current[row.key] }));
    }
  };

  const activate = (row: Row) => {
    if (busy) return;
    if (row.kind === "group" || row.kind === "dir") {
      toggleRow(row);
      return;
    }
    if (row.kind === "create") {
      createBranch("HEAD", "");
      return;
    }
    if (row.kind === "branch") void selectBranch(row.branch);
  };

  /** ↑/↓ 在可激活的行之间移动；↓ 从头开始，↑ 退过首行则回到筛选框。 */
  const stepActive = (direction: 1 | -1) => {
    setActiveIndex((current) => {
      if (direction > 0) {
        return (
          activatable.find((index) => index > current) ??
          (current < 0 && activatable.length > 0 ? activatable[0] : current)
        );
      }
      for (let i = activatable.length - 1; i >= 0; i--) {
        if (activatable[i] < current) return activatable[i];
      }
      return -1;
    });
  };

  // Escape 不在这里处理：useMenuDismiss 的 document 级监听统一经
  // handleDismiss 决策（右键菜单 / 弹窗开着时浮层不关）。
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (busy || ctxMenu) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      stepActive(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      stepActive(-1);
    } else if (e.key === "Enter" && !isImeComposing(e.nativeEvent)) {
      e.preventDefault();
      if (rows.length === 0) return;
      // 未用方向键选择时落在第一条非当前分支上：当前分支排在最前，选中它
      // 只会关掉浮层（筛选后回车却什么也没切）；新建入口也排在最前，直接
      // 回车不应该打开它。没有其它分支时才落到当前分支。
      const target =
        activeIndex >= 0
          ? rows[activeIndex]
          : (rows.find((row) => row.kind === "branch" && !row.branch.isCurrent) ??
            rows.find((row) => row.kind === "branch") ??
            rows[0]);
      activate(target);
    }
  };

  const openContextMenu = (e: React.MouseEvent, branch: BranchInfo) => {
    // 不冒泡到 chip / 列表容器：右键分支行只开分支菜单。
    e.preventDefault();
    e.stopPropagation();
    setError(null);
    setCtxMenu({ x: e.clientX, y: e.clientY, branch });
  };

  const renderRow = (row: Row, index: number) => {
    const active = index === activeIndex;
    switch (row.kind) {
      case "create":
        return (
          <div
            key="create"
            data-row={index}
            role="option"
            aria-selected={active}
            className={`repo-branch-row create${active ? " active" : ""}`}
            onClick={() => activate(row)}
          >
            <span className="repo-branch-row-icon">
              <AddIcon />
            </span>
            <span className="repo-branch-row-name">{t("Create New Branch...")}</span>
          </div>
        );
      case "group":
        return (
          <div
            key={`group:${row.group}`}
            data-row={index}
            role="option"
            aria-selected={active}
            className={`repo-branch-group${active ? " active" : ""}`}
            onClick={() => activate(row)}
          >
            {row.collapsed ? <IconChevronRight /> : <IconChevronDown />}
            <span>{row.group === "local" ? t("Local") : t("Remote")}</span>
          </div>
        );
      case "hint":
        return (
          <div key={`hint:${index}`} className="repo-branch-hint">
            {row.text}
          </div>
        );
      case "dir":
        return (
          <div
            key={row.key}
            data-row={index}
            role="option"
            aria-selected={active}
            className={`repo-branch-dir${active ? " active" : ""}`}
            style={{ paddingLeft: 20 + row.depth * 12 }}
            onClick={() => activate(row)}
          >
            {row.collapsed ? <IconChevronRight /> : <IconChevronDown />}
            <IconFolder style={{ color: "var(--description-fg)" }} />
            <span className="repo-branch-dir-name">{row.name}</span>
          </div>
        );
      case "branch": {
        const b = row.branch;
        return (
          <div
            key={b.name}
            data-row={index}
            role="option"
            aria-selected={active}
            aria-disabled={busy}
            className={`repo-branch-row${active ? " active" : ""}${
              b.isCurrent ? " current" : ""
            }`}
            style={{ paddingLeft: 36 + row.depth * 12 }}
            title={b.name}
            onClick={() => activate(row)}
            onContextMenu={(e) => openContextMenu(e, b)}
          >
            <span className="repo-branch-row-icon">
              {b.isCurrent ? (
                <IconTag
                  style={{ color: "var(--vscode-list-warningForeground, #d4a017)" }}
                />
              ) : (
                <IconBranch style={{ color: "var(--description-fg)" }} />
              )}
            </span>
            <span className="repo-branch-row-name">{row.label}</span>
            {/* 上游提示只属于本地分支；远程分支没有上游，整段不渲染。 */}
            {b.isRemote ? null : (
              <span
                className={`repo-branch-upstream${b.upstream ? "" : " is-unset"}`}
                title={
                  b.upstream ? t("Tracks {0}", b.upstream) : t("No upstream")
                }
              >
                {b.upstream ? (
                  <>
                    <span className="repo-branch-upstream-arrow">→</span>
                    {b.upstream}
                  </>
                ) : (
                  t("No upstream")
                )}
              </span>
            )}
            {b.ahead > 0 || b.behind > 0 ? (
              <span className="repo-branch-row-badges">
                {b.behind > 0 ? (
                  <span className="behind">
                    ↙ {b.behind > 99 ? "99+" : b.behind}
                  </span>
                ) : null}
                {b.ahead > 0 ? (
                  <span className="ahead">↗ {b.ahead > 99 ? "99+" : b.ahead}</span>
                ) : null}
              </span>
            ) : null}
          </div>
        );
      }
    }
  };

  // 加载中 / 加载失败 / 仓库里一个分支都没有：整列替换成一条提示。
  let listContent: React.ReactNode;
  if (loadError) {
    listContent = (
      <div className="repo-branch-popover-hint error">{loadError}</div>
    );
  } else if (branches === null) {
    listContent = (
      <div className="repo-branch-popover-hint">
        <LoadingIcon className="repo-branch-popover-spin" />
        <span>{t("Loading...")}</span>
      </div>
    );
  } else if (branches.length === 0) {
    listContent = (
      <div className="repo-branch-popover-hint">{t("No branches found")}</div>
    );
  } else {
    listContent = rows.map(renderRow);
  }

  const currentBranch = branches?.find((b) => b.isCurrent)?.name ?? "";

  return (
    <>
      {createPortal(
        <div
          ref={ref}
          className={`repo-branch-popover${busy ? " busy" : ""}`}
          style={{ left: pos.x, top: pos.y, width, maxHeight }}
          role="dialog"
          aria-label={t("Switch Branch")}
          aria-busy={busy}
          onKeyDown={onKeyDown}
        >
          <div className="repo-branch-popover-head">
            {/* 标题 = 目标仓库名（非当前仓库的 chip 也能切分支，操作对象必须
                一眼可见）；完整路径走 title 提示。 */}
            <span className="repo-branch-popover-title" title={repo.path}>
              {repo.name}
            </span>
            {busy ? <LoadingIcon className="repo-branch-popover-spin" /> : null}
            {/* 关闭按钮不可聚焦（与筛选清除、列表行同一套键盘模型）：焦点始终
                留在筛选框，方向键 / 回车驱动列表，Escape 关闭浮层。 */}
            <div
              className="dialog-close"
              role="button"
              aria-label={t("Close")}
              title={t("Close")}
              onClick={onClose}
            >
              <CloseIcon />
            </div>
          </div>
          <div className="repo-branch-popover-search">
            <SearchIcon />
            <input
              ref={inputRef}
              type="text"
              className="dialog-input"
              value={query}
              placeholder={t("Filter branches...")}
              spellCheck={false}
              aria-label={t("Filter branches...")}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(-1);
              }}
            />
            {query ? (
              <div
                className="repo-branch-popover-search-clear"
                role="button"
                aria-label={t("Clear search")}
                // 不抢筛选框焦点：点「清除」后可以接着打字。
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setQuery("");
                  setActiveIndex(-1);
                  inputRef.current?.focus();
                }}
              >
                <CloseIcon />
              </div>
            ) : null}
          </div>
          <div
            ref={listRef}
            className="repo-branch-popover-list"
            role="listbox"
            aria-label={t("Switch Branch")}
            // 行本身不可聚焦：阻止 mousedown 抢走筛选框焦点，键盘操作才连贯。
            onMouseDown={(e) => e.preventDefault()}
            // 鼠标一动就让出键盘高亮：悬停高亮由 :hover 负责，两者不同时出现。
            onMouseMove={() => {
              if (activeIndex >= 0) setActiveIndex(-1);
            }}
            // 右键非分支行：收起已打开的分支菜单，也不弹浏览器默认菜单。
            onContextMenu={(e) => {
              e.preventDefault();
              setCtxMenu(null);
            }}
          >
            {listContent}
          </div>
          {error ? (
            <div className="repo-branch-popover-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>,
        document.body,
      )}

      {/* 分支右键菜单：与日志面板侧栏同一个组件。portal 到 body 并登记为
          浮层的「非外部」区域——点菜单项时浮层保持打开。 */}
      {ctxMenu &&
        createPortal(
          <BranchContextMenu
            x={ctxMenu.x}
            y={ctxMenu.y}
            branch={ctxMenu.branch}
            currentBranch={currentBranch}
            branches={branches ?? []}
            repoPath={repo.path}
            onClose={() => setCtxMenu(null)}
            onError={setError}
            onChanged={notifyChanged}
            onCreateBranch={createBranch}
            onPickUpstream={(mode, branch) => setUpstreamPicker({ mode, branch })}
            canPush={isActiveRepo}
            rootRef={registerMenuEl}
          />,
          document.body,
        )}

      {/* 上游选择弹窗（菜单的「设置上游 / 跟踪为上游」）：由浮层自己持有，
          两个面板里体验一致。 */}
      {upstreamPicker && (
        <UpstreamPickerDialog
          mode={upstreamPicker.mode}
          branch={upstreamPicker.branch}
          branches={branches ?? []}
          repoPath={repo.path}
          onClose={() => setUpstreamPicker(null)}
          onFetched={() => notifyChanged("other")}
          onConfirm={async (picked) => {
            const [branchName, remoteBranch] =
              upstreamPicker.mode === "remote"
                ? [upstreamPicker.branch.name, picked]
                : [picked, upstreamPicker.branch.name];
            try {
              await bridge.request(
                "setBranchUpstream",
                { branchName, remoteBranch, repoPath: repo.path },
                { timeout: 120_000 },
              );
              setUpstreamPicker(null);
              notifyChanged("other");
              return undefined;
            } catch (err) {
              return gitErrorMessage(err);
            }
          }}
        />
      )}
    </>
  );
}
