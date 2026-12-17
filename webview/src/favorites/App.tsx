import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../shared/i18n";
import { ContextMenu, type ContextMenuEntry } from "../shared/components/ContextMenu";
import { ProjectIcon } from "../shared/components/ProjectIcon";
import { SearchBox } from "../shared/components/SearchBox";
import { HighlightText } from "../shared/components/HighlightText";
import {
  collectVisibleFavoriteIds,
  collectVisibleFavoriteNodes,
  filterFavoritesTree,
  findFirstProjectInTree,
  useFavoritesStore,
  type TreeNodeDto,
  type FavoriteAction,
} from "../shared/store/favorites-store";
import { parseSearchQuery } from "../shared/utils/projectSearch";
import { useSearchAutoClear } from "../shared/hooks/useSearchAutoClear";
import {
  focusListRow,
  getPageTargetId,
  isAlternateOpenModifier,
  isImeComposing,
  isPrintableCharKey,
  typeCharIntoSearchInput,
} from "../shared/utils/keyboard";
import { FavoritesDialogs } from "./FavoritesDialogs";
import IconChevronDown from "~icons/codicon/chevron-down";
import IconChevronRight from "~icons/codicon/chevron-right";
import IconFolder from "~icons/codicon/folder";
import IconFolderOpened from "~icons/codicon/folder-opened";
import IconLinkExternal from "~icons/codicon/link-external";
import IconOpenInProduct from "~icons/codicon/open-in-product";
import IconClose from "~icons/codicon/close";
import IconCopy from "~icons/codicon/copy";
import IconEdit from "~icons/codicon/edit";
import IconNewFolder from "~icons/codicon/new-folder";
import IconTrash from "~icons/codicon/trash";
import "./favorites.css";

type IconComp = (props: {
  width?: number;
  height?: number;
  className?: string;
}) => React.JSX.Element;

interface ProjectMenuItem {
  action: FavoriteAction;
  label: string;
  Icon: IconComp;
  multi?: boolean;
}
interface GroupMenuItem {
  action: "addSubGroup" | "renameGroup" | "deleteGroup";
  label: string;
  Icon: IconComp;
  multi?: boolean;
}

const PROJECT_MENU: ProjectMenuItem[] = [
  { action: "openFavoriteInNewWindow", label: "Open in New Window", Icon: IconLinkExternal },
  { action: "openFavoriteInCurrentWindow", label: "Open in Current Window", Icon: IconOpenInProduct },
  { action: "revealFavoriteInExplorer", label: "Reveal in File Explorer", Icon: IconFolder },
  { action: "copyFavoritePath", label: "Copy Path", Icon: IconCopy },
  { action: "renameFavorite", label: "Rename", Icon: IconEdit },
  { action: "removeFavorite", label: "Remove from Favorites", Icon: IconClose, multi: true },
];
const GROUP_MENU: GroupMenuItem[] = [
  { action: "addSubGroup", label: "Create Sub-group", Icon: IconNewFolder },
  { action: "renameGroup", label: "Rename Group", Icon: IconEdit },
  { action: "deleteGroup", label: "Delete Group", Icon: IconTrash, multi: true },
];

interface MenuState {
  x: number;
  y: number;
  node: TreeNodeDto;
}
interface DropTarget {
  id: string;
  position: "before" | "after" | "inside";
}

export function FavoritesApp() {
  const tree = useFavoritesStore((s) => s.tree);
  const searchQuery = useFavoritesStore((s) => s.searchQuery);
  const loading = useFavoritesStore((s) => s.loading);
  const openTick = useFavoritesStore((s) => s.openTick);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const clearSearchAfterIdle = useCallback(() => {
    useFavoritesStore.getState().setSearchQuery("");
  }, []);
  useSearchAutoClear(openTick, clearSearchAfterIdle);

  const { tree: displayTree, matches } = useMemo(
    () => filterFavoritesTree(tree, searchQuery),
    [tree, searchQuery],
  );
  const searching = parseSearchQuery(searchQuery).length > 0;
  const firstMatchedProjectId = useMemo(
    () => (searching ? findFirstProjectInTree(displayTree) : null),
    [searching, displayTree],
  );

  useEffect(() => {
    void useFavoritesStore.getState().init();
    const onDocClick = (e: MouseEvent): void => {
      const target = e.target as Element;
      if (target.closest(".context-menu")) return;
      if (target.closest(".panel-search-bar")) {
        setMenu(null);
        return;
      }
      if (!target.closest(".fav-node")) useFavoritesStore.getState().clearSelection();
      setMenu(null);
    };
    // 空白处右键：阻止 webview 原生菜单
    const onDocContextmenu = (e: MouseEvent): void => {
      const target = e.target as Element;
      if (
        target.closest(".fav-node") ||
        target.closest(".context-menu") ||
        target.closest(".panel-search-bar")
      ) {
        return;
      }
      e.preventDefault();
    };
    const onBlur = (): void => {
      useFavoritesStore.getState().clearSelection();
      setMenu(null);
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("contextmenu", onDocContextmenu);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("contextmenu", onDocContextmenu);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // 搜索框 ArrowDown：从当前焦点项进入并前进到下一项；无焦点时落到首项。
  const enterListFromSearch = useCallback(() => {
    const store = useFavoritesStore.getState();
    const nodes = collectVisibleFavoriteNodes(
      store.tree,
      store.expanded,
      store.searchQuery,
    );
    if (nodes.length === 0) return;
    const currentIndex = store.focusedId
      ? nodes.findIndex((n) => n.id === store.focusedId)
      : -1;
    const nextIndex =
      currentIndex === -1
        ? 0
        : Math.min(nodes.length - 1, currentIndex + 1);
    const targetId = nodes[nextIndex].id;
    store.selectSingle(targetId);
    focusListRow(listRef.current, ".fav-node", targetId);
  }, []);

  // PageUp / PageDown：按列表可视高度滚动一页并移动焦点项。
  const moveListPage = useCallback((direction: "up" | "down") => {
    const store = useFavoritesStore.getState();
    const nodes = collectVisibleFavoriteNodes(
      store.tree,
      store.expanded,
      store.searchQuery,
    );
    if (nodes.length === 0) return;
    const targetId = getPageTargetId(
      listRef.current,
      ".fav-node",
      nodes.map((node) => node.id),
      store.focusedId,
      direction,
    );
    if (!targetId) return;
    store.selectSingle(targetId);
    focusListRow(listRef.current, ".fav-node", targetId);
  }, []);

  // 搜索框 Enter：直接打开当前聚焦项目（搜索时默认首个匹配项目，祖先分组不计）。
  const handleSearchEnter = useCallback(
    (alternate: boolean) => {
      if (!searching || matches.size === 0) return;
      const store = useFavoritesStore.getState();
      const focusedId = store.focusedId;
      const targetId =
        focusedId && matches.has(focusedId)
          ? focusedId
          : firstMatchedProjectId;
      if (!targetId) return;
      if (store.focusedId !== targetId) store.selectSingle(targetId);
      void store.open(targetId, alternate);
    },
    [searching, matches, firstMatchedProjectId],
  );

  // 列表方向键 / Enter：分组切换展开（非搜索态），项目按默认/备用方式打开；直接打字迁回搜索框。
  const handleListKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest("button")) return;
      if (isImeComposing(e)) {
        searchInputRef.current?.focus();
        return;
      }
      if (isPrintableCharKey(e)) {
        e.preventDefault();
        typeCharIntoSearchInput(searchInputRef.current, e.key);
        return;
      }
      const store = useFavoritesStore.getState();
      const nodes = collectVisibleFavoriteNodes(
        store.tree,
        store.expanded,
        store.searchQuery,
      );
      if (nodes.length === 0) return;
      const currentIndex = store.focusedId
        ? nodes.findIndex((n) => n.id === store.focusedId)
        : -1;
      const currentNode = currentIndex >= 0 ? nodes[currentIndex] : null;

      if (e.key === "PageDown" || e.key === "PageUp") {
        e.preventDefault();
        moveListPage(e.key === "PageDown" ? "down" : "up");
        return;
      }
      if (e.key === "Enter") {
        if (!currentNode) return;
        e.preventDefault();
        if (e.repeat) return;
        if (currentNode.type === "group") {
          if (parseSearchQuery(store.searchQuery).length === 0) {
            store.toggleExpand(currentNode.id);
          }
          return;
        }
        void store.open(currentNode.id, isAlternateOpenModifier(e));
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      if (e.key === "ArrowUp" && currentIndex <= 0) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      e.preventDefault();
      const nextIndex =
        e.key === "ArrowDown"
          ? currentIndex === -1
            ? 0
            : Math.min(nodes.length - 1, currentIndex + 1)
          : Math.max(0, currentIndex - 1);
      const nextId = nodes[nextIndex].id;
      store.selectSingle(nextId);
      focusListRow(listRef.current, ".fav-node", nextId);
    },
    [moveListPage],
  );

  if (loading && tree.length === 0) {
    return <div className="fav-empty">{t("Loading...")}</div>;
  }

  return (
    <>
      <div className="fav-root">
        <SearchBox
          value={searchQuery}
          onChange={(query) =>
            useFavoritesStore.getState().setSearchQuery(query)
          }
          placeholder={t("Search projects...")}
          inputRef={searchInputRef}
          onEnter={handleSearchEnter}
          onArrowDown={enterListFromSearch}
          onPageDown={() => moveListPage("down")}
          onPageUp={() => moveListPage("up")}
        />
        {tree.length === 0 ? (
          <div className="fav-empty">{t("No favorites yet")}</div>
        ) : displayTree.length === 0 ? (
          <div className="fav-empty">{t("No matching projects")}</div>
        ) : (
          <div className="fav-tree" ref={listRef} onKeyDown={handleListKeyDown}>
            {displayTree.map((node) => (
              <TreeNode
                key={node.id}
                node={node}
                depth={0}
                setMenu={setMenu}
                searching={searching}
                matches={matches}
              />
            ))}
          </div>
        )}
      </div>
      {menu && <FavoritesContextMenu menu={menu} onClose={() => setMenu(null)} />}
      <FavoritesDialogs />
    </>
  );
}

function TreeNode({
  node,
  depth,
  setMenu,
  searching,
  matches,
}: {
  node: TreeNodeDto;
  depth: number;
  setMenu: (m: MenuState | null) => void;
  searching: boolean;
  matches: ReadonlyMap<string, number[]>;
}) {
  const expanded = useFavoritesStore((s) => s.expanded);
  const selectedIds = useFavoritesStore((s) => s.selectedIds);
  const focusedId = useFavoritesStore((s) => s.focusedId);
  const clickMode = useFavoritesStore((s) => s.clickMode);

  const isGroup = node.type === "group";
  const isExpanded = searching || expanded.has(node.id);
  const isFocused = focusedId === node.id;
  const isSelected = selectedIds.has(node.id) && !isFocused;
  const invalid = !isGroup && node.isValid === false;

  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingClickRef = useRef<string | null>(null);

  // DnD：当前节点作为落点的视觉态
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  // 拖拽源存模块级 dragState（跨节点共享，见文件末）

  const indentWidth = isGroup ? depth * 16 : (depth + 1) * 16;

  const onClick = (e: React.MouseEvent): void => {
    const store = useFavoritesStore.getState();
    if (e.ctrlKey || e.metaKey) {
      store.toggleSelect(node.id);
      return;
    }
    if (e.shiftKey) {
      const visibleIds = collectVisibleFavoriteIds(
        store.tree,
        store.expanded,
        store.searchQuery,
      );
      store.rangeSelectTo(node.id, visibleIds);
      return;
    }
    store.selectSingle(node.id);
    if (isGroup) {
      if (!searching) store.toggleExpand(node.id);
      return;
    }
    // project
    if (clickMode === "singleClick") {
      void store.open(node.id);
    } else {
      if (clickTimerRef.current) {
        clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      if (pendingClickRef.current === node.id) {
        pendingClickRef.current = null;
        void store.open(node.id);
      } else {
        pendingClickRef.current = node.id;
        clickTimerRef.current = setTimeout(() => {
          pendingClickRef.current = null;
          clickTimerRef.current = null;
        }, 400);
      }
    }
  };

  const onContextMenu = (e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    const store = useFavoritesStore.getState();
    if (!store.selectedIds.has(node.id)) store.selectSingle(node.id);
    // 视口边缘吸附交给 useClampedPosition
    setMenu({ x: e.clientX, y: e.clientY, node });
  };

  // ── DnD handlers ──
  const onDragStart = (e: React.DragEvent): void => {
    if (searching) return;
    dragState.drag = { id: node.id, type: node.type };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", node.id);
    (e.currentTarget as HTMLElement).style.opacity = "0.5";
  };
  const onDragEnd = (e: React.DragEvent): void => {
    (e.currentTarget as HTMLElement).style.opacity = "";
    setDropTarget(null);
    dragState.drag = null;
  };
  const onDragOver = (e: React.DragEvent): void => {
    if (searching || !dragState.drag) return;
    if (dragState.drag.id === node.id) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const h = rect.height;
    let position: DropTarget["position"];
    if (isGroup) {
      if (y < h * 0.25) position = "before";
      else if (y > h * 0.75) position = "after";
      else position = "inside";
    } else {
      position = y < h / 2 ? "before" : "after";
    }
    // 防嵌套：group/project 不能 inside project（project 无 inside 语义已保证）
    setDropTarget({ id: node.id, position });
  };
  const onDragLeave = (): void => {
    setDropTarget((cur) => (cur?.id === node.id ? null : cur));
  };
  const onDrop = (e: React.DragEvent): void => {
    if (searching) return;
    e.preventDefault();
    e.stopPropagation();
    if (!dragState.drag || !dropTarget) {
      setDropTarget(null);
      return;
    }
    void useFavoritesStore.getState().dropNode(dragState.drag, { id: node.id, type: node.type }, dropTarget.position);
    setDropTarget(null);
    dragState.drag = null;
  };

  const className = [
    "fav-node",
    isGroup ? "" : "is-project",
    invalid ? "invalid" : "",
    isFocused ? "focused" : "",
    isSelected ? "selected" : "",
    dropTarget?.position === "inside" ? "drag-over-inside" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const showBeforeIndicator = dropTarget?.id === node.id && dropTarget.position === "before";
  const showAfterIndicator = dropTarget?.id === node.id && dropTarget.position === "after";

  return (
    <>
      <div
        className={className}
        data-id={node.id}
        data-type={node.type}
        tabIndex={-1}
        draggable={!searching}
        onClick={onClick}
        onContextMenu={onContextMenu}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        title={isGroup ? node.name : node.path ?? node.name}
      >
        {showBeforeIndicator && <div className="fav-drop-indicator before" />}
        {indentWidth > 0 && (
          <div className="fav-indent" style={{ width: indentWidth }}>
            {Array.from({ length: depth }, (_, i) => (
              <div key={i} className="fav-indent-guide" style={{ left: i * 16 + 8 }} />
            ))}
          </div>
        )}
        {isGroup && (
          <span className="fav-chevron">
            {isExpanded ? <IconChevronDown width={16} height={16} /> : <IconChevronRight width={16} height={16} />}
          </span>
        )}
        <span className="fav-icon">
          {isGroup ? (
            isExpanded ? <IconFolderOpened width={20} height={20} /> : <IconFolder width={20} height={20} />
          ) : (
            <ProjectIcon icon={node.icon ?? "vscode"} iconSource={node.iconSource ?? "codicon"} size={20} />
          )}
        </span>
        <div className="fav-content">
          <span className="fav-label">
            <HighlightText text={node.name} indices={matches.get(node.id)} />
          </span>
          {!isGroup && node.path && (
            <div className="fav-path-row">
              <span className="fav-path">{node.path}</span>
              <div className="fav-hover-actions">
                <HoverBtn title="Open in New Window" Icon={IconLinkExternal} action="openFavoriteInNewWindow" id={node.id} />
                <HoverBtn title="Open in Current Window" Icon={IconOpenInProduct} action="openFavoriteInCurrentWindow" id={node.id} />
                <HoverBtn title="Remove from Favorites" Icon={IconClose} action="removeFavorite" id={node.id} />
              </div>
            </div>
          )}
        </div>
        {showAfterIndicator && <div className="fav-drop-indicator after" />}
      </div>
      {isGroup && isExpanded && node.children && node.children.length > 0 && (
        <div>
          {node.children.map((child) => (
            <TreeNode
              key={child.id}
              node={child}
              depth={depth + 1}
              setMenu={setMenu}
              searching={searching}
              matches={matches}
            />
          ))}
        </div>
      )}
      {isGroup && isExpanded && (node.children?.length ?? 0) === 0 && (
        <div
          className="fav-empty fav-empty-group"
          style={{ marginLeft: (depth + 1) * 16 }}
        >
          {t("Empty folder")}
        </div>
      )}
    </>
  );
}

// 模块级 DnD 拖拽源（跨节点共享，dragstart 设置，drop/dragend 清空）
const dragState: { drag: { id: string; type: string } | null } = { drag: null };

function HoverBtn({
  title,
  Icon,
  action,
  id,
}: {
  title: string;
  Icon: IconComp;
  action: FavoriteAction;
  id: string;
}) {
  return (
    <button
      type="button"
      className="fav-hover-btn"
      title={t(title)}
      onClick={(e) => {
        e.stopPropagation();
        const ids = [id];
        void useFavoritesStore.getState().executeProjectAction(action, ids);
      }}
    >
      <Icon width={13} height={13} />
    </button>
  );
}

function FavoritesContextMenu({
  menu,
  onClose,
}: {
  menu: MenuState;
  onClose: () => void;
}) {
  const { node } = menu;
  const selectedIds = useFavoritesStore.getState().selectedIds;
  const multiSelect = selectedIds.size > 1;

  const menuDef = node.type === "group" ? GROUP_MENU : PROJECT_MENU;
  const ids = selectedIds.size > 0 ? [...selectedIds] : [node.id];

  const items: ContextMenuEntry[] = menuDef.map((mi) => ({
    key: mi.action,
    label: t(mi.label),
    icon: mi.Icon,
    disabled: multiSelect && !mi.multi,
    onSelect: () => {
      if (node.type === "group") {
        // 输入 / 确认均在 webview 内弹窗完成（store 分流），不再直发 host。
        const store = useFavoritesStore.getState();
        if (mi.action === "addSubGroup") store.promptAddSubGroup(node.id);
        else if (mi.action === "renameGroup") store.promptRenameGroup(node.id);
        else void store.requestDeleteGroups(ids);
      } else {
        void useFavoritesStore
          .getState()
          .executeProjectAction(mi.action as FavoriteAction, ids);
      }
    },
  }));

  return <ContextMenu x={menu.x} y={menu.y} items={items} onClose={onClose} />;
}
