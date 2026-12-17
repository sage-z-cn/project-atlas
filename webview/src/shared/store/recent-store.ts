import { create } from "zustand";
import { bridge } from "../bridge";
import { parseSearchQuery, searchByName } from "../utils/projectSearch";

/** 与 host 端 RecentItemDto 镜像（host 构建 DTO，webview 只渲染）。 */
export interface RecentItemDto {
  id: string;
  name: string;
  path: string;
  isValid: boolean;
  timeLabel: string;
  icon: string;
  iconSource: "codicon" | "devicon";
}

/** host getSelectableGroups 返回的可选分组；path 为 " / " 连接的层级面包屑。 */
export interface SelectableGroupDto {
  id: string;
  name: string;
  path: string;
}

/**
 * host router 广播的事件名（与 src/commands/projectHandlers/recentHandlers.ts
 * 的 PROJECT_EVENTS 一致）。
 */
const EVENT_DATA_CHANGED = "projectDataChanged";
const EVENT_OPEN_MODE_CHANGED = "openModeChanged";

/** Recent 面板的右键 / hover 动作名（与 host handler 注册的命令名对应）。 */
export type RecentAction =
  | "openInNewWindow"
  | "openInCurrentWindow"
  | "revealInExplorer"
  | "copyPath"
  | "addFavorite"
  | "renameProject"
  | "removeProject";

interface RecentStore {
  items: RecentItemDto[];
  searchQuery: string;
  clickMode: "singleClick" | "doubleClick";
  loading: boolean;
  selectedIds: Set<string>;
  focusedId: string | null;
  lastClickedId: string | null;
  /** 每次成功打开项目递增，用于触发「打开后 15s 空闲清空搜索框」。 */
  openTick: number;
  /** 「添加到收藏」选组弹窗（无分组时不弹，直接落根）。 */
  addFavoritePrompt: {
    open: boolean;
    /** 待收藏的项目 id（多选时一次弹窗批量应用同一分组）。 */
    ids: string[];
    groups: SelectableGroupDto[];
  };

  // ── 生命周期 ──
  init: () => Promise<void>;
  refresh: () => Promise<void>;
  fetchOpenMode: () => Promise<void>;
  setClickMode: (mode: "singleClick" | "doubleClick") => void;
  /** 更新搜索词；按新结果裁剪不可见项的选择 / 焦点。 */
  setSearchQuery: (query: string) => void;

  // ── 选择 ──
  selectSingle: (id: string) => void;
  toggleSelect: (id: string) => void;
  rangeSelectTo: (id: string) => void;
  /** 框选：直接替换为给定 id 集合（无修饰键）。 */
  setSelectionFromRect: (ids: string[]) => void;
  /** 框选 + Ctrl/Cmd：切换给定 id 的选中态。 */
  toggleSelectionFromRect: (ids: string[]) => void;
  /** 框选 + Shift：追加选中给定 id。 */
  addSelectionFromRect: (ids: string[]) => void;
  clearSelection: () => void;

  // ── 动作 ──
  /** 打开项目；alternate=true 使用与默认方式相反的窗口方式（跳过 ask 询问）。 */
  open: (id: string, alternate?: boolean) => Promise<void>;
  executeAction: (action: RecentAction, ids: string[]) => Promise<void>;
  /** 拉取可选分组：非空 → 打开选组弹窗；空/失败 → 直接落根（旧行为）。 */
  promptAddFavorite: (ids: string[]) => Promise<void>;
  /** 弹窗确认：批量把 ids 加入同一分组（null = 根）。 */
  confirmAddFavorite: (groupId: string | null) => Promise<void>;
  /** 弹窗取消：整个动作中止。 */
  cancelAddFavorite: () => void;
}

export const useRecentStore = create<RecentStore>((set, get) => ({
  items: [],
  searchQuery: "",
  clickMode: "doubleClick",
  loading: true,
  selectedIds: new Set(),
  focusedId: null,
  lastClickedId: null,
  openTick: 0,
  addFavoritePrompt: { open: false, ids: [], groups: [] },

  init: async () => {
    await Promise.all([get().refresh(), get().fetchOpenMode()]);
  },

  refresh: async () => {
    try {
      const items = (await bridge.request("getRecentProjects")) as RecentItemDto[];
      // 重拉后将选择收敛到仍存在的项（被删除的项自动移出选择集）；
      // 搜索激活时只保留当前可见的匹配项。
      const present = new Set(
        searchByName(items, (item) => item.name, get().searchQuery).map(
          (result) => result.item.id,
        ),
      );
      const selectedIds = new Set(
        [...get().selectedIds].filter((id) => present.has(id)),
      );
      const prevFocused = get().focusedId;
      set({
        items,
        loading: false,
        selectedIds,
        focusedId: prevFocused && present.has(prevFocused) ? prevFocused : null,
      });
    } catch (err) {
      console.error("getRecentProjects failed:", err);
      set({ loading: false });
    }
  },

  fetchOpenMode: async () => {
    try {
      const result = (await bridge.request("getOpenMode")) as {
        mode?: "singleClick" | "doubleClick";
      };
      if (result?.mode) set({ clickMode: result.mode });
    } catch (err) {
      console.error("getOpenMode failed:", err);
    }
  },

  setClickMode: (mode) => set({ clickMode: mode }),

  setSearchQuery: (query) => {
    const matched = searchByName(get().items, (item) => item.name, query);
    if (parseSearchQuery(query).length > 0) {
      // 搜索状态下焦点默认落在第一项，Enter 可直接打开。
      const firstId = matched[0]?.item.id ?? null;
      set({
        searchQuery: query,
        selectedIds: firstId ? new Set([firstId]) : new Set<string>(),
        focusedId: firstId,
        lastClickedId: firstId,
      });
      return;
    }
    const visibleIds = new Set(matched.map((result) => result.item.id));
    const { selectedIds, focusedId, lastClickedId } = get();
    set({
      searchQuery: query,
      selectedIds: new Set([...selectedIds].filter((id) => visibleIds.has(id))),
      focusedId: focusedId && visibleIds.has(focusedId) ? focusedId : null,
      lastClickedId:
        lastClickedId && visibleIds.has(lastClickedId) ? lastClickedId : null,
    });
  },

  selectSingle: (id) =>
    set({ selectedIds: new Set([id]), focusedId: id, lastClickedId: id }),

  toggleSelect: (id) => {
    const next = new Set(get().selectedIds);
    const wasSelected = next.has(id);
    if (wasSelected) next.delete(id);
    else next.add(id);
    // 对齐 legacy：toggle off 时焦点回退到上一个 anchor，而非停留在被取消的 id。
    set({
      selectedIds: next,
      focusedId: wasSelected ? get().lastClickedId : id,
      lastClickedId: id,
    });
  },

  rangeSelectTo: (id) => {
    const { items, lastClickedId, searchQuery } = get();
    if (!lastClickedId) {
      get().selectSingle(id);
      return;
    }
    // Shift 范围选择基于当前可见（过滤+排序后）列表顺序。
    const allIds = searchByName(items, (item) => item.name, searchQuery).map(
      (result) => result.item.id,
    );
    const start = allIds.indexOf(lastClickedId);
    const end = allIds.indexOf(id);
    if (start === -1 || end === -1) {
      get().selectSingle(id);
      return;
    }
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    const next = new Set(get().selectedIds);
    for (let i = lo; i <= hi; i++) next.add(allIds[i]);
    set({ selectedIds: next, focusedId: id });
  },

  setSelectionFromRect: (ids) => {
    const next = new Set(ids);
    const last = ids.length ? ids[ids.length - 1] : null;
    set({ selectedIds: next, focusedId: last, lastClickedId: last });
  },

  toggleSelectionFromRect: (ids) => {
    const next = new Set(get().selectedIds);
    for (const id of ids) {
      if (next.has(id)) next.delete(id);
      else next.add(id);
    }
    const last = ids.length ? ids[ids.length - 1] : null;
    set({ selectedIds: next, lastClickedId: last });
  },

  addSelectionFromRect: (ids) => {
    const next = new Set(get().selectedIds);
    for (const id of ids) next.add(id);
    const last = ids.length ? ids[ids.length - 1] : get().lastClickedId;
    set({ selectedIds: next, lastClickedId: last });
  },

  clearSelection: () =>
    set({ selectedIds: new Set(), focusedId: null, lastClickedId: null }),

  open: async (id, alternate = false) => {
    try {
      await bridge.request("openProject", { id, alternate });
      set({ openTick: get().openTick + 1 });
    } catch (err) {
      console.error("openProject failed:", err);
    }
  },

  executeAction: async (action, ids) => {
    if (ids.length === 0) return;
    try {
      switch (action) {
        case "addFavorite":
          // 目标分组在 webview 内选择（替代 host 端原生 QuickPick）。
          await get().promptAddFavorite(ids);
          break;
        case "openInNewWindow":
        case "openInCurrentWindow":
        case "revealInExplorer":
        case "copyPath":
        case "renameProject":
          // 这些命令 host 端按单 id 处理；逐个发送（与 legacy contextAction 循环一致）。
          for (const id of ids) {
            await bridge.request(action, { id });
          }
          if (
            action === "openInNewWindow" ||
            action === "openInCurrentWindow"
          ) {
            set({ openTick: get().openTick + 1 });
          }
          break;
        case "removeProject":
          // 批量：host 端统一确认一次。
          await bridge.request("removeProject", { ids });
          break;
      }
      // 删除类动作后清理选择（host 的 projectDataChanged 也会触发 refresh，
      // 但显式清选择让 UI 即时响应）。
      if (action === "removeProject") {
        get().clearSelection();
      }
    } catch (err) {
      console.error(`${action} failed:`, err);
    }
  },

  promptAddFavorite: async (ids) => {
    if (ids.length === 0) return;
    let groups: SelectableGroupDto[] = [];
    try {
      const result = (await bridge.request("getSelectableGroups")) as {
        groups?: SelectableGroupDto[];
      };
      groups = result?.groups ?? [];
    } catch (err) {
      // 拉取失败（含 bridge 超时）按无分组处理：直接落根，动作不至于中断。
      console.error("getSelectableGroups failed:", err);
    }
    if (groups.length === 0) {
      for (const id of ids) {
        try {
          await bridge.request("addFavorite", { id, groupId: null });
        } catch (err) {
          console.error("addFavorite failed:", err);
        }
      }
      return;
    }
    set({ addFavoritePrompt: { open: true, ids, groups } });
  },

  confirmAddFavorite: async (groupId) => {
    const ids = get().addFavoritePrompt.ids;
    set({ addFavoritePrompt: { open: false, ids: [], groups: [] } });
    for (const id of ids) {
      try {
        await bridge.request("addFavorite", { id, groupId });
      } catch (err) {
        console.error("addFavorite failed:", err);
      }
    }
  },

  cancelAddFavorite: () =>
    set({ addFavoritePrompt: { open: false, ids: [], groups: [] } }),
}));

// ── 事件订阅（模块级，import 时注册，对齐 commit-store 模式）──
bridge.onEvent((event, data) => {
  if (event === EVENT_DATA_CHANGED) {
    void useRecentStore.getState().refresh();
  } else if (event === EVENT_OPEN_MODE_CHANGED) {
    const mode = (data as { mode?: "singleClick" | "doubleClick" } | null)?.mode;
    if (mode) useRecentStore.getState().setClickMode(mode);
  }
});
