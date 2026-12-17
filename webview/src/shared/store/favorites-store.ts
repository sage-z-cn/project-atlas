import { create } from "zustand";
import { bridge } from "../bridge";
import { matchProjectName, parseSearchQuery } from "../utils/projectSearch";

/** 与 host TreeNodeDto 镜像。 */
export interface TreeNodeDto {
  id: string;
  type: "group" | "project";
  name: string;
  path?: string;
  isValid?: boolean;
  icon?: string;
  iconSource?: "codicon" | "devicon";
  children?: TreeNodeDto[];
}

/** host router 广播的事件名（与 src/commands/projectHandlers 一致）。 */
const EVENT_DATA_CHANGED = "projectDataChanged";
const EVENT_OPEN_MODE_CHANGED = "openModeChanged";
const EVENT_COLLAPSE_ALL = "favoritesCollapseAllRequested";
const EVENT_EXPAND_ALL = "favoritesExpandAllRequested";

/** Favorites 项目动作（host 命令名）。 */
export type FavoriteAction =
  | "openFavoriteInNewWindow"
  | "openFavoriteInCurrentWindow"
  | "revealFavoriteInExplorer"
  | "copyFavoritePath"
  | "renameFavorite"
  | "removeFavorite";

/**
 * webview 内弹窗状态（输入 / 确认，替代 host 原生 InputBox 与确认框）。
 * null = 无弹窗；文案在组件层按 kind 派生（store 只存纯数据）。
 */
export type FavoritesDialog =
  | { kind: "renameFavorite"; id: string; initialValue: string }
  | { kind: "addSubGroup"; id: string }
  | { kind: "renameGroup"; id: string; initialValue: string }
  | { kind: "removeFavorites"; ids: string[] }
  | { kind: "deleteGroups"; ids: string[] }
  | { kind: "deleteGroupStrategy"; id: string };

/** 深度查找树节点（弹窗初始值 / 消息里的名称用）。 */
export function findTreeNode(
  nodes: TreeNodeDto[],
  id: string,
): TreeNodeDto | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    if (n.children) {
      const found = findTreeNode(n.children, id);
      if (found) return found;
    }
  }
  return null;
}

export interface FavoritesFilterResult {
  tree: TreeNodeDto[];
  /** 项目节点 id → 匹配字符下标（供高亮）。 */
  matches: Map<string, number[]>;
}

interface FilteredEntry {
  node: TreeNodeDto;
  score: number;
  order: number;
}

function filterNodeList(
  nodes: TreeNodeDto[],
  tokens: string[],
  matches: Map<string, number[]>,
): FilteredEntry[] {
  const entries: FilteredEntry[] = [];
  nodes.forEach((node, order) => {
    if (node.type === "project") {
      const match = matchProjectName(node.name, tokens);
      if (!match) return;
      matches.set(node.id, match.indices);
      entries.push({ node, score: match.score, order });
      return;
    }
    const childEntries = filterNodeList(node.children ?? [], tokens, matches);
    if (childEntries.length === 0) return;
    const score = Math.max(...childEntries.map((child) => child.score));
    entries.push({
      node: { ...node, children: childEntries.map((child) => child.node) },
      score,
      order,
    });
  });
  entries.sort((a, b) => b.score - a.score || a.order - b.order);
  return entries;
}

/**
 * 按项目名过滤收藏树：保留命中项目的祖先分组，同级按匹配度降序排序。
 * 空查询返回原树（不排序、不复制）。
 */
export function filterFavoritesTree(
  tree: TreeNodeDto[],
  query: string,
): FavoritesFilterResult {
  const matches = new Map<string, number[]>();
  const tokens = parseSearchQuery(query);
  if (tokens.length === 0) return { tree, matches };
  const filtered = filterNodeList(tree, tokens, matches).map(
    (entry) => entry.node,
  );
  return { tree: filtered, matches };
}

/** 过滤树按显示顺序（深度优先）的第一个项目节点 id。 */
export function findFirstProjectInTree(nodes: TreeNodeDto[]): string | null {
  for (const node of nodes) {
    if (node.type === "project") return node.id;
    if (node.children) {
      const found = findFirstProjectInTree(node.children);
      if (found) return found;
    }
  }
  return null;
}

export interface VisibleFavoriteNode {
  id: string;
  type: "group" | "project";
}

/**
 * 当前可见节点（按显示顺序，含类型）：搜索时按过滤树全展开；否则按持久化展开态。
 * 用于键盘导航与 Shift 范围选择。
 */
export function collectVisibleFavoriteNodes(
  tree: TreeNodeDto[],
  expanded: Set<string>,
  query: string,
): VisibleFavoriteNode[] {
  const result: VisibleFavoriteNode[] = [];
  if (parseSearchQuery(query).length > 0) {
    const collectAll = (nodes: TreeNodeDto[]): void => {
      for (const node of nodes) {
        result.push({ id: node.id, type: node.type });
        if (node.children) collectAll(node.children);
      }
    };
    collectAll(filterFavoritesTree(tree, query).tree);
    return result;
  }
  const collectExpanded = (nodes: TreeNodeDto[]): void => {
    for (const node of nodes) {
      result.push({ id: node.id, type: node.type });
      if (node.type === "group" && expanded.has(node.id) && node.children) {
        collectExpanded(node.children);
      }
    }
  };
  collectExpanded(tree);
  return result;
}

/** 当前可见节点 id（按显示顺序），供 Shift 范围选择使用。 */
export function collectVisibleFavoriteIds(
  tree: TreeNodeDto[],
  expanded: Set<string>,
  query: string,
): string[] {
  return collectVisibleFavoriteNodes(tree, expanded, query).map(
    (node) => node.id,
  );
}

/**
 * 读取删除确认偏好：confirmDelete === "never" 时调用方跳过弹窗直接执行。
 * 拉取失败保守起见返回 true（仍确认）。
 */
async function shouldConfirmDelete(): Promise<boolean> {
  try {
    const result = (await bridge.request("getConfirmPrefs")) as {
      confirmDelete?: string;
    };
    return result?.confirmDelete !== "never";
  } catch (err) {
    console.error("getConfirmPrefs failed:", err);
    return true;
  }
}

/** 持久化「不再询问」（勾选复选框确认时先落配置再执行动作）。 */
async function persistConfirmDeleteNever(): Promise<void> {
  try {
    await bridge.request("setConfirmDeleteNever");
  } catch (err) {
    console.error("setConfirmDeleteNever failed:", err);
  }
}

interface FavoritesStore {
  tree: TreeNodeDto[];
  searchQuery: string;
  clickMode: "singleClick" | "doubleClick";
  loading: boolean;
  selectedIds: Set<string>;
  focusedId: string | null;
  lastClickedId: string | null;
  /** 每次成功打开项目递增，用于触发「打开后 15s 空闲清空搜索框」。 */
  openTick: number;
  expanded: Set<string>;

  init: () => Promise<void>;
  refresh: () => Promise<void>;
  fetchOpenMode: () => Promise<void>;
  setClickMode: (m: "singleClick" | "doubleClick") => void;
  /** 更新搜索词；按过滤后可见节点裁剪选择 / 焦点。 */
  setSearchQuery: (query: string) => void;

  selectSingle: (id: string) => void;
  toggleSelect: (id: string) => void;
  rangeSelectTo: (id: string, visibleIds: string[]) => void;
  clearSelection: () => void;

  toggleExpand: (id: string) => void;
  expandAll: () => void;
  collapseAll: () => void;

  /** 打开项目；alternate=true 使用与默认方式相反的窗口方式（跳过 ask 询问）。 */
  open: (id: string, alternate?: boolean) => Promise<void>;
  executeProjectAction: (action: FavoriteAction, ids: string[]) => Promise<void>;
  dropNode: (
    drag: { id: string; type: string },
    target: { id: string; type: string },
    position: string,
  ) => Promise<void>;

  // ── webview 内弹窗（输入 / 确认） ──
  dialog: FavoritesDialog | null;
  /** 重命名收藏：初始值取树节点名称。 */
  promptRenameFavorite: (id: string) => void;
  promptAddSubGroup: (id: string) => void;
  /** 重命名分组：初始值取树节点名称。 */
  promptRenameGroup: (id: string) => void;
  /** 移除收藏（单/批）：按确认偏好决定弹窗或直接执行。 */
  requestRemoveFavorites: (ids: string[]) => Promise<void>;
  /** 删除分组：单条非空 → 二选一弹窗；其余按确认偏好。 */
  requestDeleteGroups: (ids: string[]) => Promise<void>;
  /** 输入弹窗确认：按 kind 带 newName / name 发请求。 */
  resolveFavoritesInput: (name: string) => Promise<void>;
  /** 确认弹窗确认：dontAsk 时先落 setConfirmDeleteNever。 */
  confirmFavoritesDialog: (dontAsk: boolean) => Promise<void>;
  /** 非空组二选一：带 strategy + confirmed 执行。 */
  chooseDeleteGroupStrategy: (
    strategy: "moveToParent" | "removeAll",
  ) => Promise<void>;
  cancelFavoritesDialog: () => void;
  /** 移除收藏执行（confirmed 直发 + 清选择）。 */
  applyRemoveFavorites: (ids: string[]) => Promise<void>;
  /** 删除分组执行；strategy 仅单条非空组携带。 */
  applyDeleteGroups: (
    ids: string[],
    strategy?: "moveToParent" | "removeAll",
  ) => Promise<void>;
}

function collectGroupIds(nodes: TreeNodeDto[], acc: Set<string>): void {
  for (const n of nodes) {
    if (n.type === "group") {
      acc.add(n.id);
      if (n.children) collectGroupIds(n.children, acc);
    }
  }
}

export const useFavoritesStore = create<FavoritesStore>((set, get) => ({
  tree: [],
  searchQuery: "",
  clickMode: "doubleClick",
  loading: true,
  selectedIds: new Set(),
  focusedId: null,
  lastClickedId: null,
  openTick: 0,
  expanded: new Set(),
  dialog: null,

  init: async () => {
    // 恢复展开状态
    const persisted = bridge.getState() as { expanded?: string[] } | null;
    if (persisted?.expanded) set({ expanded: new Set(persisted.expanded) });
    await Promise.all([get().refresh(), get().fetchOpenMode()]);
  },
  refresh: async () => {
    try {
      const tree = (await bridge.request("getFavoritesTree")) as TreeNodeDto[];
      const existing = new Set<string>();
      const walk = (nodes: TreeNodeDto[]): void => {
        for (const n of nodes) {
          existing.add(n.id);
          if (n.children) walk(n.children);
        }
      };
      walk(tree);
      const query = get().searchQuery;
      let selectable = existing;
      if (parseSearchQuery(query).length > 0) {
        selectable = new Set<string>();
        const filtered = filterFavoritesTree(tree, query).tree;
        const walkFiltered = (nodes: TreeNodeDto[]): void => {
          for (const n of nodes) {
            selectable.add(n.id);
            if (n.children) walkFiltered(n.children);
          }
        };
        walkFiltered(filtered);
      }
      set({
        tree,
        loading: false,
        selectedIds: new Set(
          [...get().selectedIds].filter((id) => selectable.has(id)),
        ),
        focusedId:
          get().focusedId && selectable.has(get().focusedId as string)
            ? get().focusedId
            : null,
        expanded: new Set(
          [...get().expanded].filter((id) => existing.has(id)),
        ),
      });
    } catch (err) {
      console.error("getFavoritesTree failed:", err);
      set({ loading: false });
    }
  },
  fetchOpenMode: async () => {
    try {
      const r = (await bridge.request("getOpenMode")) as { mode?: "singleClick" | "doubleClick" };
      if (r?.mode) set({ clickMode: r.mode });
    } catch (err) {
      console.error("getOpenMode failed:", err);
    }
  },
  setClickMode: (m) => set({ clickMode: m }),

  setSearchQuery: (query) => {
    const state = get();
    if (parseSearchQuery(query).length === 0) {
      set({ searchQuery: query });
      return;
    }
    // 搜索状态下焦点默认落在首个匹配项目上（祖先分组不算结果），Enter 可直接打开。
    const filteredTree = filterFavoritesTree(state.tree, query).tree;
    const firstProjectId = findFirstProjectInTree(filteredTree);
    set({
      searchQuery: query,
      selectedIds: firstProjectId
        ? new Set([firstProjectId])
        : new Set<string>(),
      focusedId: firstProjectId,
      lastClickedId: firstProjectId,
    });
  },

  selectSingle: (id) => set({ selectedIds: new Set([id]), focusedId: id, lastClickedId: id }),
  toggleSelect: (id) => {
    const next = new Set(get().selectedIds);
    const was = next.has(id);
    if (was) next.delete(id);
    else next.add(id);
    set({ selectedIds: next, focusedId: was ? get().lastClickedId : id, lastClickedId: id });
  },
  rangeSelectTo: (id, visibleIds) => {
    const { lastClickedId } = get();
    if (!lastClickedId) {
      get().selectSingle(id);
      return;
    }
    const start = visibleIds.indexOf(lastClickedId);
    const end = visibleIds.indexOf(id);
    if (start === -1 || end === -1) {
      get().selectSingle(id);
      return;
    }
    const next = new Set(get().selectedIds);
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    for (let i = lo; i <= hi; i++) if (visibleIds[i]) next.add(visibleIds[i]);
    set({ selectedIds: next, focusedId: id });
  },
  clearSelection: () => set({ selectedIds: new Set(), focusedId: null, lastClickedId: null }),

  toggleExpand: (id) => {
    const next = new Set(get().expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    set({ expanded: next });
    bridge.setState({ expanded: [...next] });
  },
  expandAll: () => {
    const next = new Set<string>();
    collectGroupIds(get().tree, next);
    set({ expanded: next });
    bridge.setState({ expanded: [...next] });
  },
  collapseAll: () => {
    set({ expanded: new Set() });
    bridge.setState({ expanded: [] });
  },

  open: async (id, alternate = false) => {
    try {
      await bridge.request("openFavorite", { id, alternate });
      set({ openTick: get().openTick + 1 });
    } catch (err) {
      console.error("openFavorite failed:", err);
    }
  },
  executeProjectAction: async (action, ids) => {
    if (ids.length === 0) return;
    // 需要弹窗交互的动作在此分流；其余保持单 id 直发。
    if (action === "removeFavorite") {
      await get().requestRemoveFavorites(ids);
      return;
    }
    if (action === "renameFavorite") {
      get().promptRenameFavorite(ids[0]);
      return;
    }
    try {
      for (const id of ids) await bridge.request(action, { id });
      if (
        action === "openFavoriteInNewWindow" ||
        action === "openFavoriteInCurrentWindow"
      ) {
        set({ openTick: get().openTick + 1 });
      }
    } catch (err) {
      console.error(`${action} failed:`, err);
    }
  },
  dropNode: async (drag, target, position) => {
    try {
      await bridge.request("dropNode", { drag, target, position });
    } catch (err) {
      console.error("dropNode failed:", err);
    }
  },

  // ── webview 内弹窗动作 ──
  promptRenameFavorite: (id) => {
    const node = findTreeNode(get().tree, id);
    set({ dialog: { kind: "renameFavorite", id, initialValue: node?.name ?? "" } });
  },

  promptAddSubGroup: (id) => {
    set({ dialog: { kind: "addSubGroup", id } });
  },

  promptRenameGroup: (id) => {
    const node = findTreeNode(get().tree, id);
    set({ dialog: { kind: "renameGroup", id, initialValue: node?.name ?? "" } });
  },

  requestRemoveFavorites: async (ids) => {
    if (ids.length === 0) return;
    if (await shouldConfirmDelete()) {
      set({ dialog: { kind: "removeFavorites", ids } });
      return;
    }
    await get().applyRemoveFavorites(ids);
  },

  requestDeleteGroups: async (ids) => {
    if (ids.length === 0) return;
    if (ids.length === 1) {
      const node = findTreeNode(get().tree, ids[0]);
      if (node && (node.children?.length ?? 0) > 0) {
        // 非空组必须二选一（host 需要知道处理策略），不受"不再询问"影响。
        set({ dialog: { kind: "deleteGroupStrategy", id: ids[0] } });
        return;
      }
    }
    if (await shouldConfirmDelete()) {
      set({ dialog: { kind: "deleteGroups", ids } });
      return;
    }
    await get().applyDeleteGroups(ids);
  },

  resolveFavoritesInput: async (name) => {
    const dialog = get().dialog;
    if (
      !dialog ||
      dialog.kind === "removeFavorites" ||
      dialog.kind === "deleteGroups" ||
      dialog.kind === "deleteGroupStrategy"
    ) {
      return;
    }
    set({ dialog: null });
    try {
      if (dialog.kind === "renameFavorite") {
        await bridge.request("renameFavorite", { id: dialog.id, newName: name });
      } else if (dialog.kind === "renameGroup") {
        await bridge.request("renameGroup", { id: dialog.id, newName: name });
      } else {
        await bridge.request("addSubGroup", { id: dialog.id, name });
      }
    } catch (err) {
      console.error(`${dialog.kind} failed:`, err);
    }
  },

  confirmFavoritesDialog: async (dontAsk) => {
    const dialog = get().dialog;
    if (dialog?.kind === "removeFavorites") {
      set({ dialog: null });
      if (dontAsk) await persistConfirmDeleteNever();
      await get().applyRemoveFavorites(dialog.ids);
    } else if (dialog?.kind === "deleteGroups") {
      set({ dialog: null });
      if (dontAsk) await persistConfirmDeleteNever();
      await get().applyDeleteGroups(dialog.ids);
    }
  },

  chooseDeleteGroupStrategy: async (strategy) => {
    const dialog = get().dialog;
    if (dialog?.kind !== "deleteGroupStrategy") return;
    set({ dialog: null });
    await get().applyDeleteGroups([dialog.id], strategy);
  },

  cancelFavoritesDialog: () => set({ dialog: null }),

  /** 移除收藏执行（confirmed 直发 + 清选择）。 */
  applyRemoveFavorites: async (ids) => {
    try {
      await bridge.request("removeFavorite", { ids, confirmed: true });
    } catch (err) {
      console.error("removeFavorite failed:", err);
    }
    get().clearSelection();
  },

  /** 删除分组执行；strategy 仅单条非空组携带。 */
  applyDeleteGroups: async (ids, strategy) => {
    try {
      await bridge.request(
        "deleteGroup",
        strategy ? { ids, confirmed: true, strategy } : { ids, confirmed: true },
      );
    } catch (err) {
      console.error("deleteGroup failed:", err);
    }
    get().clearSelection();
  },
}));

// ── 事件订阅 ──
bridge.onEvent((event, data) => {
  if (event === EVENT_DATA_CHANGED) {
    void useFavoritesStore.getState().refresh();
  } else if (event === EVENT_OPEN_MODE_CHANGED) {
    const mode = (data as { mode?: "singleClick" | "doubleClick" } | null)?.mode;
    if (mode) useFavoritesStore.getState().setClickMode(mode);
  } else if (event === EVENT_COLLAPSE_ALL) {
    useFavoritesStore.getState().collapseAll();
  } else if (event === EVENT_EXPAND_ALL) {
    useFavoritesStore.getState().expandAll();
  }
});
