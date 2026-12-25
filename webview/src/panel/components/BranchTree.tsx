import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bridge, bridgeWithProgress } from "../../shared/bridge";
import { Tooltip } from "../../shared/components/Tooltip";
import { useModifierClickSelection } from "../../shared/hooks/useModifierClickSelection";
import { usePreventSelect } from "../../shared/hooks/usePreventSelect";
import { t } from "../../shared/i18n";
import { requestConfirm } from "../../shared/store/confirm-store";
import { usePanelStore } from "../../shared/store/panel-store";
import type { BranchInfo, TagInfo, Commit } from "../../shared/types/git";
import { RepoSelector } from "../../shared/components/RepoSelector";
import { BranchSidebar as BranchSidebarComponent } from "./BranchSidebar";
import { CreateBranchDialog } from "./CreateBranchDialog";
import { CreateTagDialog } from "./CreateTagDialog";
import { ManageRemotesDialog } from "./ManageRemotesDialog";
import IconStarFilled from "~icons/codicon/star-full";

// ---------------------------------------------------------------------------
// Inline SVG Icons (stroke-based, IDEA style)
// ---------------------------------------------------------------------------

function IconChevronDown({ style }: { style?: React.CSSProperties }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      style={{ verticalAlign: "middle", ...style }}
    >
      <polyline points="4,6 8,10 12,6" />
    </svg>
  );
}

function IconChevronRight({ style }: { style?: React.CSSProperties }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      style={{ verticalAlign: "middle", ...style }}
    >
      <polyline points="6,4 10,8 6,12" />
    </svg>
  );
}

function IconFolder({ style }: { style?: React.CSSProperties }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ verticalAlign: "middle", ...style }}
    >
      <path
        d="M8.10584 4.34613L8.25344 4.5H8.46667H13C13.8284 4.5 14.5 5.17157 14.5 6V12.1333C14.5 12.9529 13.932 13.5 13.3667 13.5H2.63333C2.06804 13.5 1.5 12.9529 1.5 12.1333V3.86667C1.5 3.04707 2.06804 2.5 2.63333 2.5H6.1217C6.25792 2.5 6.38824 2.55557 6.48253 2.65387L8.10584 4.34613Z"
        fill="currentColor"
        fillOpacity={0.15}
        stroke="currentColor"
      />
    </svg>
  );
}

function IconBranch({ style }: { style?: React.CSSProperties }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ verticalAlign: "middle", ...style }}
    >
      <circle cx="4.5" cy="4" r="2" stroke="currentColor" />
      <path
        d="M4.5 11.5H8.5C9.60457 11.5 10.5 10.6046 10.5 9.5V9.5V8"
        stroke="currentColor"
      />
      <path
        d="M4.5 6.5L4.5 14.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="10.5" cy="6" r="2" stroke="currentColor" />
    </svg>
  );
}

function IconTag({ style }: { style?: React.CSSProperties }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ verticalAlign: "middle", ...style }}
    >
      <path d="M3 2.5h4.5l6 6-4.5 4.5-6-6V2.5z" stroke="currentColor" />
      <circle cx="5.5" cy="5" r="1" fill="currentColor" />
    </svg>
  );
}

function IconTagOutline({ style }: { style?: React.CSSProperties }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ verticalAlign: "middle", ...style }}
    >
      <path
        d="M3 2.5h4.5l6 6-4.5 4.5-6-6V2.5z"
        stroke="currentColor"
        strokeDasharray="2 1.5"
      />
      <circle cx="5.5" cy="5" r="1" fill="currentColor" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Tree data structure
// ---------------------------------------------------------------------------

interface TreeNode {
  name: string; // segment name, e.g. "feature"
  fullPath: string; // full joined path, e.g. "feature/auth"
  children: TreeNode[];
  branch?: BranchInfo; // only on leaf nodes
  tag?: TagInfo; // only on leaf nodes (for tag trees)
  isLeaf: boolean;
}

function buildTree(
  items: { segments: string[]; branch?: BranchInfo; tag?: TagInfo }[],
): TreeNode[] {
  const roots: TreeNode[] = [];

  for (const item of items) {
    const { segments } = item;
    let siblings = roots;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const isLast = i === segments.length - 1;
      const fullPath = segments.slice(0, i + 1).join("/");

      let existing = siblings.find(
        (n) => n.name === seg && n.isLeaf === isLast,
      );
      // For intermediate nodes, match any non-leaf with the same name
      if (!existing && !isLast) {
        existing = siblings.find((n) => n.name === seg && !n.isLeaf);
      }

      if (existing) {
        siblings = existing.children;
      } else {
        const node: TreeNode = {
          name: seg,
          fullPath,
          children: [],
          isLeaf: isLast,
          branch: isLast ? item.branch : undefined,
          tag: isLast ? item.tag : undefined,
        };
        siblings.push(node);
        siblings = node.children;
      }
    }
  }

  sortTreeNodes(roots);
  return roots;
}

function containsCurrentBranch(node: TreeNode): boolean {
  if (node.isLeaf) {
    return !!node.branch?.isCurrent;
  }
  return node.children.some(containsCurrentBranch);
}

function sortTreeNodes(nodes: TreeNode[]): void {
  nodes.sort((a, b) => {
    // Current branch (or folder containing it) always comes first.
    const aCurrent = a.isLeaf
      ? !!a.branch?.isCurrent
      : containsCurrentBranch(a);
    const bCurrent = b.isLeaf
      ? !!b.branch?.isCurrent
      : containsCurrentBranch(b);
    if (aCurrent !== bCurrent) {
      return aCurrent ? -1 : 1;
    }
    // Folders first, leaves after.
    if (a.isLeaf !== b.isLeaf) {
      return a.isLeaf ? 1 : -1;
    }
    // Tags sorted by creator date, newest first; other leaves by name.
    if (a.isLeaf && b.isLeaf && a.tag && b.tag) {
      const aDate = Number(a.tag.date ?? 0);
      const bDate = Number(b.tag.date ?? 0);
      return bDate - aDate;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  for (const node of nodes) {
    if (!node.isLeaf && node.children.length > 0) {
      sortTreeNodes(node.children);
    }
  }
}

function branchesToTree(branches: BranchInfo[]): TreeNode[] {
  return buildTree(
    branches.map((b) => ({
      segments: b.name.split("/"),
      branch: b,
    })),
  );
}

function branchesToFlatTree(branches: BranchInfo[]): TreeNode[] {
  const nodes: TreeNode[] = branches.map((b) => ({
    name: b.name,
    fullPath: b.name,
    children: [],
    branch: b,
    isLeaf: true,
  }));
  // Sort: current branch first, then alphabetical
  nodes.sort((a, b) => {
    const aCurrent = !!a.branch?.isCurrent;
    const bCurrent = !!b.branch?.isCurrent;
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return nodes;
}

function tagsToTree(tags: TagInfo[]): TreeNode[] {
  return buildTree(
    tags.map((t) => ({
      segments: t.name.split("/"),
      tag: t,
    })),
  );
}

function tagsToFlatTree(tags: TagInfo[]): TreeNode[] {
  return tags.map((t) => ({
    name: t.name,
    fullPath: t.name,
    children: [],
    tag: t,
    isLeaf: true,
  }));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Tags listed before the unfiltered list folds the rest behind "View More".
 * Tags arrive newest-first, so the listed page is the most recent ones.
 */
const TAG_LIST_LIMIT = 20;

function collectVisibleLeaves(
  nodes: TreeNode[],
  collapsed: Record<string, boolean>,
  groupPrefix: string,
): string[] {
  const result: string[] = [];
  for (const node of nodes) {
    if (node.isLeaf && node.branch) {
      result.push(node.branch.name);
    } else {
      const collapseKey = `${groupPrefix}:${node.fullPath}`;
      if (!collapsed[collapseKey]) {
        result.push(
          ...collectVisibleLeaves(node.children, collapsed, groupPrefix),
        );
      }
    }
  }
  return result;
}

// --- Create-tag dialog title ---------------------------------------------

// Sentinel passed as {1} — the title template is split on it so the subject
// segment can be wrapped in <em> (t() only returns plain strings).
const SUBJECT_SENTINEL = "\u0000";

// First line of the commit subject, truncated with an ellipsis.
function truncateSubject(subject: string, max = 30): string {
  const firstLine = subject.split("\n")[0].trim();
  return firstLine.length > max ? `${firstLine.slice(0, max)}...` : firstLine;
}

function buildCreateTagContext(
  headCommit: Commit,
  headBranch: BranchInfo | undefined,
): {
  hash: string;
  branch: string;
  subject: string;
} {
  return {
    hash: headCommit.hash,
    // Detached HEAD has no current branch — fall back to the short hash.
    branch: headBranch?.name ?? headCommit.shortHash,
    subject: truncateSubject(headCommit.subject),
  };
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

export function BranchTree({
  onTogglePanel,
  panelVisible = true,
}: {
  headerAction?: React.ReactNode;
  onTogglePanel?: () => void;
  /** False = collapse to the sidebar toolbar only (content area hidden). */
  panelVisible?: boolean;
} = {}) {
  const branches = usePanelStore((s) => s.branches);
  const tags = usePanelStore((s) => s.tags);
  const currentRepoPath = usePanelStore((s) => s.currentRepoPath);
  const commits = usePanelStore((s) => s.commits);
  const currentBranch = usePanelStore((s) => s.currentBranch);
  const remoteUrls = usePanelStore((s) => s.remoteUrls);
  const filter = usePanelStore((s) => s.filter);
  const setFilter = usePanelStore((s) => s.setFilter);
  const selectedBranches = usePanelStore((s) => s.selectedBranches);
  const selectBranch = usePanelStore((s) => s.selectBranch);
  const branchGroupByDirectory = usePanelStore((s) => s.branchGroupByDirectory);
  const showTags = usePanelStore((s) => s.showTags);
  const favoriteBranches = usePanelStore((s) => s.favoriteBranches);

  const containerRef = usePreventSelect();

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [currentBranchRowSelected, setCurrentBranchRowSelected] =
    useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  // Repo whose tag list was expanded via "View More". Keyed by repo so
  // switching repositories starts from the folded list again.
  const [expandedTagRepo, setExpandedTagRepo] = useState<string | null>(null);
  const showAllTags =
    currentRepoPath !== null && expandedTagRepo === currentRepoPath;

  // Context menu state
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    branch: BranchInfo;
  } | null>(null);

  // Create branch dialog state
  const [createBranchDialog, setCreateBranchDialog] = useState<{
    startPoint: string;
    defaultName: string;
  } | null>(null);

  // Create tag dialog state — target commit defaults to HEAD
  const [createTagDialog, setCreateTagDialog] = useState<{
    hash: string;
    branch: string;
    subject: string;
  } | null>(null);

  // Manage remotes dialog state
  const [showManageRemotes, setShowManageRemotes] = useState(false);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent, branch: BranchInfo) => {
      e.preventDefault();
      e.stopPropagation();
      setContextMenu({ x: e.clientX, y: e.clientY, branch });
    },
    [],
  );

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const [directoryContextMenu, setDirectoryContextMenu] = useState<{
    x: number;
    y: number;
    remoteName: string;
  } | null>(null);
  const handleDirectoryContextMenu = useCallback(
    (e: React.MouseEvent, remoteName: string) => {
      e.preventDefault();
      setDirectoryContextMenu({
        x: e.clientX,
        y: e.clientY,
        remoteName,
      });
    },
    [],
  );
  const closeDirectoryContextMenu = useCallback(() => {
    setDirectoryContextMenu(null);
  }, []);

  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [tagContextMenu, setTagContextMenu] = useState<{
    x: number;
    y: number;
    tag: TagInfo;
  } | null>(null);
  const selectCommit = usePanelStore((s) => s.selectCommit);
  const handleTagClick = useCallback((_e: React.MouseEvent, tag: TagInfo) => {
    setSelectedTag(tag.name);
  }, []);
  const handleTagDoubleClick = useCallback(
    (tag: TagInfo) => {
      setSelectedTag(tag.name);
      const state = usePanelStore.getState();
      // Match by full hash or prefix (tag.hash may be a short hash).
      const matched = state.visibleCommits.find(
        (c) =>
          c.hash === tag.hash ||
          c.hash.startsWith(tag.hash) ||
          tag.hash.startsWith(c.hash),
      );
      if (matched) {
        // Commit is in the loaded log — select + scroll using the FULL hash.
        // selectCommit compares by strict equality, so the short tag.hash
        // would fail to highlight the row (and break keyboard navigation).
        void selectCommit(matched.hash);
        usePanelStore.setState({ scrollTargetHash: matched.hash });
      } else {
        // Commit not in the loaded log — load the tag's history (tag becomes
        // the branch filter; fetchInitialData auto-selects the first visible
        // commit, which is the tag itself).
        state.setFilter({ branch: tag.name });
        usePanelStore.setState({ scrollTargetHash: tag.hash });
      }
    },
    [selectCommit],
  );
  const handleTagContextMenu = useCallback(
    (e: React.MouseEvent, tag: TagInfo) => {
      e.preventDefault();
      setTagContextMenu({ x: e.clientX, y: e.clientY, tag });
    },
    [],
  );
  const closeTagContextMenu = useCallback(() => {
    setTagContextMenu(null);
  }, []);

  // Listen for expand-all / collapse-all events from sidebar
  useEffect(() => {
    const handleExpandAll = () => {
      setCollapsed({});
    };
    const handleCollapseAll = () => {
      setCollapsed((prev) => ({
        ...prev,
        local: true,
        remote: true,
        tags: true,
      }));
    };
    window.addEventListener("branch-tree-expand-all", handleExpandAll);
    window.addEventListener("branch-tree-collapse-all", handleCollapseAll);
    return () => {
      window.removeEventListener("branch-tree-expand-all", handleExpandAll);
      window.removeEventListener("branch-tree-collapse-all", handleCollapseAll);
    };
  }, []);

  const toggle = (key: string) => {
    setCurrentBranchRowSelected(false);
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const localBranches = branches.filter(
    (b) =>
      !b.isRemote &&
      (!searchQuery ||
        b.name.toLowerCase().includes(searchQuery.toLowerCase())),
  );
  const remoteBranches = branches.filter(
    (b) =>
      b.isRemote &&
      (!searchQuery ||
        b.name.toLowerCase().includes(searchQuery.toLowerCase())),
  );

  const headBranch = localBranches.find((b) => b.isCurrent);
  const headCommit = commits.find((c) => c.refs.some((r) => r.type === "HEAD"));

  const localTreeRaw = branchGroupByDirectory
    ? branchesToTree(localBranches)
    : branchesToFlatTree(localBranches);
  // Move the current branch (or folder containing it) to the top
  const localTree = (() => {
    const idx = localTreeRaw.findIndex((node) =>
      node.isLeaf ? node.branch?.isCurrent : containsCurrentBranch(node),
    );
    if (idx > 0) {
      const [current] = localTreeRaw.splice(idx, 1);
      localTreeRaw.unshift(current);
    }
    return localTreeRaw;
  })();
  const remoteTree = branchGroupByDirectory
    ? branchesToTree(remoteBranches)
    : branchesToFlatTree(remoteBranches);
  const filteredTags = tags.filter(
    (t) =>
      !searchQuery || t.name.toLowerCase().includes(searchQuery.toLowerCase()),
  );
  // The limit only folds the unfiltered list. A search always lists every
  // match, so tags beyond the first page stay reachable by name.
  const foldTags =
    !searchQuery && !showAllTags && filteredTags.length > TAG_LIST_LIMIT;
  const listedTags = foldTags
    ? filteredTags.slice(0, TAG_LIST_LIMIT)
    : filteredTags;
  const hiddenTagCount = filteredTags.length - listedTags.length;
  const tagTree = branchGroupByDirectory
    ? tagsToTree(listedTags)
    : tagsToFlatTree(listedTags);

  const allVisibleBranches: string[] = [
    ...(!collapsed.local
      ? collectVisibleLeaves(localTree, collapsed, "local")
      : []),
    ...(!collapsed.remote
      ? collectVisibleLeaves(remoteTree, collapsed, "remote")
      : []),
  ];

  const handleClick = useModifierClickSelection<string>(
    (branchName, mode) => {
      selectBranch(branchName, mode, allVisibleBranches);
      // Plain single-click also performs the configured action (toggle/range
      // modifier-clicks only select). Read via getState() so the handler always
      // uses the freshest preference without a stale closure.
      if (mode === "single") {
        const action = usePanelStore.getState().singleClickAction;
        if (action === "navigateToHead") {
          bridge.request("navigateToHead", { branchName });
        } else {
          setFilter({ branch: branchName });
        }
      }
    },
    () => setCurrentBranchRowSelected(false),
  );

  const handleBranchDoubleClick = (name: string) => {
    setCurrentBranchRowSelected(false);
    if (filter.branch === name) {
      setFilter({ branch: "" });
    } else {
      setFilter({ branch: name });
    }
  };

  return (
    <div
      style={{
        height: "100%",
        display: "flex",
      }}
    >
      <BranchSidebarComponent
        onTogglePanel={onTogglePanel}
        panelVisible={panelVisible}
        onNewBranch={() =>
          setCreateBranchDialog({ startPoint: "HEAD", defaultName: "" })
        }
        onNewTag={() => {
          if (!headCommit) {
            usePanelStore
              .getState()
              .setPanelError(t("No commit found to tag. Clear filters and retry."));
            return;
          }
          setCreateTagDialog(buildCreateTagContext(headCommit, headBranch));
        }}
        onManageRemotes={() => setShowManageRemotes(true)}
      />
      {/* Outer column: repo list, search and current branch pinned at top;
          only the branch/tag trees scroll. */}
      <div
        ref={containerRef}
        style={{
          flex: 1,
          height: "100%",
          minWidth: 0,
          display: panelVisible ? "flex" : "none",
          flexDirection: "column",
          overflow: "hidden",
          // Collapsed: keep the subtree mounted so React state (selection,
          // folder collapse flags, search query) survives, but out of layout.
          // Scroll position is NOT preserved — Blink resets scrollTop to 0
          // on display:none. Dialogs/context menus portal to document.body,
          // unaffected.
        }}
      >
        {/* Repo selector — vertical chips, fixed above the scrollable area. */}
        <RepoSelector store="panel" />

        <div
          style={{
            height: 1,
            background: "var(--border)",
            margin: "2px 0 0",
            flexShrink: 0,
          }}
        />

        {/* Pinned header: search + current branch stay put while the
            branch/tag trees below scroll. */}
        <div style={{ flexShrink: 0 }}>
        <div
          style={{
            padding: "4px 8px",
            display: "flex",
            alignItems: "center",
            gap: 4,
          }}
        >
          <div
            style={{
              position: "relative",
              display: "flex",
              alignItems: "center",
              flex: 1,
            }}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
              style={{
                position: "absolute",
                left: 7,
                opacity: 0.5,
                pointerEvents: "none",
              }}
            >
              <circle cx="7" cy="7" r="4.5" />
              <line x1="10.5" y1="10.5" x2="14" y2="14" />
            </svg>
            <input
              type="text"
              placeholder={t("Branch or tag")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{
                width: "100%",
                padding: "4px 24px",
                fontSize: "12px",
                border: "1px solid var(--vscode-input-border, #c4c4c4)",
                background: "var(--vscode-input-background, #1e1e1e)",
                color: "var(--vscode-input-foreground, #ccc)",
                borderRadius: 3,
                outline: "none",
                boxSizing: "border-box",
              }}
              onFocus={(e) => {
                (e.target as HTMLElement).style.borderColor =
                  "var(--vscode-focusBorder, #3574f0)";
              }}
              onBlur={(e) => {
                (e.target as HTMLElement).style.borderColor =
                  "var(--vscode-input-border, #3c3c3c)";
              }}
              onMouseEnter={(e) => {
                (e.target as HTMLElement).style.borderColor =
                  "var(--vscode-focusBorder, #3574f0)";
              }}
              onMouseLeave={(e) => {
                if (document.activeElement !== e.target) {
                  (e.target as HTMLElement).style.borderColor =
                    "var(--vscode-input-border, #3c3c3c)";
                }
              }}
            />
            {searchQuery && (
              <div
                onClick={() => setSearchQuery("")}
                style={{
                  position: "absolute",
                  right: 4,
                  cursor: "pointer",
                  opacity: 0.6,
                  display: "flex",
                  alignItems: "center",
                  padding: 2,
                  borderRadius: 3,
                }}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLElement).style.opacity = "1";
                }}
                onMouseLeave={(e) => {
                  (e.currentTarget as HTMLElement).style.opacity = "0.6";
                }}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="currentColor"
                >
                  <path d="M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z" />
                </svg>
              </div>
            )}
          </div>
        </div>

        {/* HEAD – unified "Current Branch" entry */}
        {(headBranch || headCommit) && (
          <div
            onClick={() => {
              setCurrentBranchRowSelected(true);
            }}
            onDoubleClick={() => {
              if (headBranch) {
                handleBranchDoubleClick(headBranch.name);
              }
            }}
            style={{
              padding: "4px 8px 4px 20px",
              cursor: "pointer",
              fontWeight: 600,
              background: currentBranchRowSelected
                ? "var(--selected-bg)"
                : "transparent",
              color: currentBranchRowSelected
                ? "var(--selected-fg)"
                : "var(--description-fg)",
            }}
          >
            {t("Current Branch: {0}", headBranch?.name ?? t("detached"))}
          </div>
        )}

        <div
          style={{
            height: 1,
            background: "var(--border)",
            flexShrink: 0,
          }}
        />
        </div>

        {/* Scrollable lower half: branch/tag trees only — search + current
            branch are pinned above. Plain block (not flex) so children keep
            natural height and the container scrolls instead of squashing
            flex items. */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
          }}
        >
        {/* Local */}
        <GroupSection
          title={t("Local")}
          collapsed={collapsed.local}
          onToggle={() => toggle("local")}
        >
          {localTree.length === 0 && <EmptyHint text={t("No local branches")} />}
          {localTree.map((node) => (
            <TreeNodeView
              key={node.fullPath}
              node={node}
              depth={0}
              groupPrefix="local"
              currentBranch={currentBranch}
              selectedBranches={selectedBranches}
              favoriteBranches={favoriteBranches}
              filteredBranch={filter.branch}
              onBranchClick={handleClick}
              onBranchDoubleClick={handleBranchDoubleClick}
              onBranchContextMenu={handleContextMenu}
              collapsed={collapsed}
              onToggle={toggle}
            />
          ))}
        </GroupSection>

        {/* Remote */}
        <GroupSection
          title={t("Remote")}
          collapsed={collapsed.remote}
          onToggle={() => toggle("remote")}
        >
          {remoteTree.length === 0 && (
            <EmptyHint
              text={
                !searchQuery && Object.keys(remoteUrls).length > 0
                  ? t("No remote branches fetched yet. Refresh to fetch them.")
                  : t("No remote branches")
              }
            />
          )}
          {remoteTree.map((node) => (
            <TreeNodeView
              key={node.fullPath}
              node={node}
              depth={0}
              groupPrefix="remote"
              currentBranch={currentBranch}
              selectedBranches={selectedBranches}
              favoriteBranches={favoriteBranches}
              filteredBranch={filter.branch}
              onBranchClick={handleClick}
              onBranchDoubleClick={handleBranchDoubleClick}
              onBranchContextMenu={handleContextMenu}
              onDirectoryContextMenu={handleDirectoryContextMenu}
              collapsed={collapsed}
              onToggle={toggle}
            />
          ))}
        </GroupSection>

        {/* Tags */}
        {showTags && (
          <GroupSection
            title={t("Tags")}
            collapsed={collapsed.tags}
            onToggle={() => toggle("tags")}
          >
            {tagTree.length === 0 && <EmptyHint text={t("No tags")} />}
            {tagTree.map((node) => (
              <TagTreeNodeView
                key={node.fullPath}
                node={node}
                depth={0}
                groupPrefix="tags"
                collapsed={collapsed}
                onToggle={toggle}
                selectedTag={selectedTag}
                onTagClick={handleTagClick}
                onTagDoubleClick={handleTagDoubleClick}
                onTagContextMenu={handleTagContextMenu}
              />
            ))}
            {foldTags && (
              <button
                type="button"
                className="tag-view-more"
                onClick={() => setExpandedTagRepo(currentRepoPath)}
              >
                {t("View More")}
                <span className="tag-view-more-count">+{hiddenTagCount}</span>
              </button>
            )}
            </GroupSection>
          )}
        </div>

        {/* Context Menu */}
        {contextMenu &&
          createPortal(
            <BranchContextMenu
              x={contextMenu.x}
              y={contextMenu.y}
              branch={contextMenu.branch}
              currentBranch={currentBranch}
              onClose={closeContextMenu}
              onCreateBranch={(startPoint, defaultName) => {
                closeContextMenu();
                setCreateBranchDialog({ startPoint, defaultName });
              }}
            />,
            document.body,
          )}

        {/* Directory Context Menu (remote folders) */}
        {directoryContextMenu &&
          createPortal(
            <RemoteDirContextMenu
              x={directoryContextMenu.x}
              y={directoryContextMenu.y}
              remoteName={directoryContextMenu.remoteName}
              onClose={closeDirectoryContextMenu}
            />,
            document.body,
          )}

        {/* Tag Context Menu */}
        {tagContextMenu &&
          createPortal(
            <TagContextMenu
              x={tagContextMenu.x}
              y={tagContextMenu.y}
              tag={tagContextMenu.tag}
              onClose={closeTagContextMenu}
              onCreateBranch={(startPoint, defaultName) => {
                closeTagContextMenu();
                setCreateBranchDialog({ startPoint, defaultName });
              }}
            />,
            document.body,
          )}

        {/* Create Branch Dialog */}
        {createBranchDialog &&
          createPortal(
            <CreateBranchDialog
              title={t("Create Branch from '{0}'", createBranchDialog.startPoint)}
              defaultName={createBranchDialog.defaultName}
              placeholder="branch-name"
              onClose={() => setCreateBranchDialog(null)}
              onConfirm={async ({ branchName, checkout, force }) => {
                try {
                  await bridge.request("createBranch", {
                    newBranchName: branchName,
                    startPoint: createBranchDialog.startPoint,
                    checkout,
                    force,
                  });
                  setCreateBranchDialog(null);
                  return undefined;
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  // Extract the useful part from git error
                  const match = msg.match(/fatal:\s*(.+)/);
                  return match
                    ? match[1]
                    : t("Branch '{0}' already exists.\nChange the name or overwrite existing branch.", branchName);
                }
              }}
            />,
            document.body,
          )}

        {/* Create Tag Dialog */}
        {createTagDialog &&
          createPortal(
            <CreateTagDialog
              title={
                (() => {
                  // {1} marks the subject segment; t() returns a plain
                  // string, so pass a sentinel and split to render that
                  // segment in italics.
                  const parts = t(
                    "Create tag at '{0} {1}'",
                    createTagDialog.branch,
                    SUBJECT_SENTINEL,
                  ).split(SUBJECT_SENTINEL);
                  return (
                    <>
                      {parts[0]}
                      <em>{createTagDialog.subject}</em>
                      {parts[1]}
                    </>
                  );
                })()
              }
              placeholder="tag-name"
              onClose={() => setCreateTagDialog(null)}
              onConfirm={async ({ tagName, message }) => {
                try {
                  await bridgeWithProgress("createTag", {
                    tagName,
                    hash: createTagDialog.hash,
                    ...(message ? { message } : {}),
                  });
                  setCreateTagDialog(null);
                  void bridge.request("showInfoNotification", {
                    message: t("Created tag '{0}'", tagName),
                  });
                  return undefined;
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  // Extract the useful part from git error; otherwise surface
                  // the raw message (non-git failures must not be masked).
                  const match = msg.match(/fatal:\s*(.+)/);
                  return match ? match[1] : msg;
                }
              }}
            />,
            document.body,
          )}

        {/* Manage Remotes Dialog — portaled to document.body by the component */}
        {showManageRemotes && (
          <ManageRemotesDialog onClose={() => setShowManageRemotes(false)} />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// TreeNodeView – recursive renderer for branch nodes
// ---------------------------------------------------------------------------

function TreeNodeView({
  node,
  depth,
  groupPrefix,
  currentBranch,
  selectedBranches,
  favoriteBranches,
  filteredBranch,
  onBranchClick,
  onBranchDoubleClick,
  onBranchContextMenu,
  onDirectoryContextMenu,
  collapsed,
  onToggle,
}: {
  node: TreeNode;
  depth: number;
  groupPrefix: string;
  currentBranch: string;
  selectedBranches: string[];
  favoriteBranches: string[];
  filteredBranch: string;
  onBranchClick: (e: React.MouseEvent, name: string) => void;
  onBranchDoubleClick: (name: string) => void;
  onBranchContextMenu: (e: React.MouseEvent, branch: BranchInfo) => void;
  onDirectoryContextMenu?: (e: React.MouseEvent, remoteName: string) => void;
  collapsed: Record<string, boolean>;
  onToggle: (key: string) => void;
}) {
  const collapseKey = `${groupPrefix}:${node.fullPath}`;
  const remoteUrls = usePanelStore((s) => s.remoteUrls);

  const branch = node.branch;
  if (node.isLeaf && branch) {
    const isCurrent = branch.name === currentBranch;
    // Remote leaves keep their URL tooltip; local leaves show upstream inline
    // on hover instead (see BranchItem), so the tooltip only carries the name.
    const tooltipText = branch.isRemote
      ? remoteUrls[branch.name.substring(0, branch.name.indexOf("/"))] ||
        branch.name
      : branch.name;
    return (
      <BranchItem
        icon={
          isCurrent ? (
            <IconTag style={{ color: "var(--vscode-list-warningForeground, #d4a017)" }} />
          ) : (
            <IconBranch
              style={{
                color: "var(--description-fg)",
              }}
            />
          )
        }
        name={node.name}
        isCurrent={isCurrent}
        isSelected={selectedBranches.includes(branch.name)}
        isFiltered={filteredBranch === branch.name}
        isFavorite={favoriteBranches.includes(branch.name)}
        onClick={(e) => onBranchClick(e, branch.name)}
        onDoubleClick={() => onBranchDoubleClick(branch.name)}
        onContextMenu={(e) => onBranchContextMenu(e, branch)}
        depth={depth}
        ahead={branch.ahead}
        behind={branch.behind}
        upstream={branch.isRemote ? null : branch.upstream}
        tooltipText={tooltipText}
      />
    );
  }

  // Directory node
  const isCollapsed = collapsed[collapseKey] ?? false;

  return (
    <div>
      <div
        onClick={() => onToggle(collapseKey)}
        onContextMenu={
          groupPrefix === "remote" && onDirectoryContextMenu
            ? (e) => onDirectoryContextMenu(e, node.fullPath.split("/")[0])
            : undefined
        }
        style={{
          padding: `4px 8px 4px ${20 + depth * 12}px`,
          cursor: "pointer",
          userSelect: "none",
          opacity: 0.8,
          display: "flex",
          alignItems: "center",
          gap: 2,
        }}
      >
        {isCollapsed ? <IconChevronRight /> : <IconChevronDown />}
        <IconFolder style={{ color: "var(--description-fg)" }} />
        <span style={{ marginLeft: 2 }}>{node.name}</span>
      </div>
      {!isCollapsed &&
        node.children.map((child) => (
          <TreeNodeView
            key={child.fullPath}
            node={child}
            depth={depth + 1}
            groupPrefix={groupPrefix}
            currentBranch={currentBranch}
            selectedBranches={selectedBranches}
            favoriteBranches={favoriteBranches}
            filteredBranch={filteredBranch}
            onBranchClick={onBranchClick}
            onBranchDoubleClick={onBranchDoubleClick}
            onBranchContextMenu={onBranchContextMenu}
            onDirectoryContextMenu={onDirectoryContextMenu}
            collapsed={collapsed}
            onToggle={onToggle}
          />
        ))}
    </div>
  );
}

/** Format a tag's unix-second creator date as yyyy-mm-dd. */
function formatTagDate(unixSec: string | undefined): string {
  if (!unixSec) return "";
  const d = new Date(Number(unixSec) * 1000);
  if (Number.isNaN(d.getTime())) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// ---------------------------------------------------------------------------
// TagTreeNodeView – recursive renderer for tag nodes
// ---------------------------------------------------------------------------

function TagTreeNodeView({
  node,
  depth,
  groupPrefix,
  collapsed,
  onToggle,
  selectedTag,
  onTagClick,
  onTagDoubleClick,
  onTagContextMenu,
}: {
  node: TreeNode;
  depth: number;
  groupPrefix: string;
  collapsed: Record<string, boolean>;
  onToggle: (key: string) => void;
  selectedTag: string | null;
  onTagClick: (e: React.MouseEvent, tag: TagInfo) => void;
  onTagDoubleClick: (tag: TagInfo) => void;
  onTagContextMenu: (e: React.MouseEvent, tag: TagInfo) => void;
}) {
  const collapseKey = `${groupPrefix}:${node.fullPath}`;

  if (node.isLeaf && node.tag) {
    const isSelected = node.tag.name === selectedTag;
    return (
      <div
        onClick={(e) => onTagClick(e, node.tag!)}
        onDoubleClick={() => onTagDoubleClick(node.tag!)}
        onContextMenu={(e) => onTagContextMenu(e, node.tag!)}
        style={{
          padding: `4px 8px 4px ${20 + depth * 12 + 16}px`,
          cursor: "pointer",
          color: isSelected ? "var(--selected-fg)" : "inherit",
          background: isSelected
            ? "var(--vscode-list-activeSelectionBackground, #094771)"
            : "transparent",
          display: "flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        <IconTagOutline style={{ color: "var(--description-fg)" }} />
        {node.name}
        {node.tag.date && (
          <span
            style={{ fontSize: "0.85em", opacity: 0.6, marginLeft: 6 }}
          >
            {formatTagDate(node.tag.date)}
          </span>
        )}
      </div>
    );
  }

  const isCollapsed = collapsed[collapseKey] ?? false;

  return (
    <div>
      <div
        onClick={() => onToggle(collapseKey)}
        style={{
          padding: `4px 8px 4px ${20 + depth * 12}px`,
          cursor: "pointer",
          userSelect: "none",
          opacity: 0.8,
          display: "flex",
          alignItems: "center",
          gap: 2,
        }}
      >
        {isCollapsed ? <IconChevronRight /> : <IconChevronDown />}
        <IconFolder style={{ color: "var(--description-fg)" }} />
        <span style={{ marginLeft: 2 }}>{node.name}</span>
      </div>
      {!isCollapsed &&
        node.children.map((child) => (
          <TagTreeNodeView
            key={child.fullPath}
            node={child}
            depth={depth + 1}
            groupPrefix={groupPrefix}
            collapsed={collapsed}
            onToggle={onToggle}
            selectedTag={selectedTag}
            onTagClick={onTagClick}
            onTagDoubleClick={onTagDoubleClick}
            onTagContextMenu={onTagContextMenu}
          />
        ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared sub-components
// ---------------------------------------------------------------------------

/** Muted hint shown inside an expanded, empty group section. */
function EmptyHint({ text }: { text: string }) {
  return (
    <div
      style={{
        padding: "4px 8px 4px 20px",
        color: "var(--description-fg)",
      }}
    >
      {text}
    </div>
  );
}

function GroupSection({
  title,
  collapsed,
  onToggle,
  children,
}: {
  title: string;
  collapsed?: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div
        onClick={onToggle}
        style={{
          padding: "4px 8px",
          cursor: "pointer",
          userSelect: "none",
          opacity: 0.8,
          fontWeight: 500,
          display: "flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        {collapsed ? <IconChevronRight /> : <IconChevronDown />} {title}
      </div>
      {!collapsed && children}
    </div>
  );
}

function BranchItem({
  icon,
  name,
  isCurrent,
  isSelected,
  isFiltered,
  isFavorite,
  onClick,
  onDoubleClick,
  onContextMenu,
  depth,
  ahead = 0,
  behind = 0,
  upstream,
  tooltipText,
}: {
  icon: React.ReactNode;
  name: string;
  isCurrent: boolean;
  isSelected: boolean;
  isFiltered: boolean;
  isFavorite: boolean;
  onClick: (e: React.MouseEvent) => void;
  onDoubleClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  depth: number;
  ahead?: number;
  behind?: number;
  /**
   * Configured upstream tracking branch shown inline while the row is hovered
   * (e.g. `origin/cc-xc`). `null` for remote branches — they have no upstream
   * and the hint is hidden entirely. `undefined` is a local branch without a
   * configured upstream and renders the localized "No upstream" hint.
   */
  upstream?: string | null;
  /** Hover tooltip; defaults to the branch name. */
  tooltipText?: string;
}) {
  // 悬停时在分支名之后追加内联的上游分支。分支名始终可见：上游单元格
  // flex-shrink 且可省略，名字单元格再窄也保留一小段，不会被上游挤没。
  const [hovered, setHovered] = useState(false);
  const showUpstream = hovered;

  return (
    <div
      className={`selectable-row${isSelected ? " selected" : ""}`}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        padding: `4px 8px 4px ${20 + depth * 12 + 16}px`,
        fontWeight: isCurrent || isFiltered ? 600 : 400,
        background:
          isCurrent && !isSelected
            ? "var(--list-hoverBackground, rgba(0,0,0,0.04))"
            : undefined,
        color: isSelected ? "var(--selected-fg)" : "inherit",
        outline: isFiltered ? "1px solid var(--vscode-focusBorder, #3574f0)" : "none",
        display: "flex",
        alignItems: "center",
        gap: 4,
      }}
    >
      <span style={{ flexShrink: 0 }}>{icon}</span>
      <Tooltip text={tooltipText || name}>
        <span
          style={{
            flex: 1,
            minWidth: "3ch",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {name}
        </span>
      </Tooltip>
      {showUpstream && upstream !== null && (
        <span
          className={`branch-upstream${upstream ? "" : " is-unset"}`}
          title={upstream ? t("Tracks {0}", upstream) : t("No upstream")}
        >
          {upstream ? (
            <>
              <span className="branch-upstream-arrow">→</span>
              {upstream}
            </>
          ) : (
            t("No upstream")
          )}
        </span>
      )}
      {isFavorite && (
        <IconStarFilled
          style={{
            flexShrink: 0,
            color: "var(--vscode-list-warningForeground, #d4a017)",
          }}
        />
      )}
      {(ahead > 0 || behind > 0) && (
        <span
          style={{
            marginLeft: 4,
            flexShrink: 0,
            whiteSpace: "nowrap",
            fontSize: "0.85em",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {behind > 0 && (
            <span style={{ color: "var(--vscode-textLink-foreground, #3574f0)" }}>
              ↙ {behind > 99 ? "99+" : behind}
            </span>
          )}
          {ahead > 0 && (
            <span style={{ color: "var(--vscode-gitDecoration-addedForeground, #499c54)" }}>
              ↗ {ahead > 99 ? "99+" : ahead}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// copyRemoteUrl – shared by branch + directory context menus
// ---------------------------------------------------------------------------

async function copyRemoteUrl(remoteName: string): Promise<void> {
  try {
    const res = (await bridge.request("getRemoteUrl", {
      remote: remoteName,
    })) as { url?: string };
    const url = res?.url;
    if (url) {
      await bridge.request("copyToClipboard", { text: url });
      void bridge.request("showInfoNotification", {
        message: t("Copied remote URL of {0}", remoteName),
      });
    } else {
      usePanelStore.getState().setPanelError(t("No remote URL configured for {0}", remoteName));
    }
  } catch (err) {
    usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// BranchContextMenu – right-click context menu for branches
// ---------------------------------------------------------------------------

function BranchContextMenu({
  x,
  y,
  branch,
  currentBranch,
  onClose,
  onCreateBranch,
}: {
  x: number;
  y: number;
  branch: BranchInfo;
  currentBranch: string;
  onClose: () => void;
  onCreateBranch: (startPoint: string, defaultName: string) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);

  // Adjust position after first render to keep menu within viewport
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;

    // Use requestAnimationFrame to ensure the menu is rendered and measurable
    requestAnimationFrame(() => {
      const rect = menu.getBoundingClientRect();
      const viewportH = window.innerHeight;
      const viewportW = window.innerWidth;

      let top = y;
      let left = x;

      // If menu overflows bottom, show above cursor or clamp to bottom
      if (top + rect.height > viewportH) {
        // Try showing above the click point
        const above = y - rect.height;
        if (above >= 4) {
          top = above;
        } else {
          top = Math.max(4, viewportH - rect.height - 4);
        }
      }
      // If menu overflows right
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
    const handleBlur = () => {
      onClose();
    };
    const handleScroll = (e: Event) => {
      // Only close if scroll happens outside the menu itself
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
    // Use capture phase to intercept clicks before any other handler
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

  const isCurrent = branch.name === currentBranch;

  const handleCheckout = async () => {
    onClose();
    try {
      if (branch.isRemote) {
        // For remote branches like "origin/dev", strip the remote prefix.
        // If a local branch of that name already exists, just switch to it —
        // creating it again fails with "a branch named 'dev' already exists".
        // When the local branch tracks a *different* remote (e.g. local master
        // tracks origin/master but the user clicked upstream/master), ask for
        // a new local name and create it from the selected remote.
        const slashIdx = branch.name.indexOf("/");
        const remoteName = branch.name.substring(0, slashIdx);
        const localName = branch.name.substring(slashIdx + 1);
        const local = usePanelStore
          .getState()
          .branches.find((b) => !b.isRemote && b.name === localName);
        if (local) {
          const localRemote = local.upstream?.includes("/")
            ? local.upstream.substring(0, local.upstream.indexOf("/"))
            : undefined;
          if (localRemote && localRemote !== remoteName) {
            const defaultNewName = `${remoteName}-${localName}`;
            const result = (await bridge.request("showInputBox", {
              prompt: t(
                "Local branch '{0}' tracks '{1}', not '{2}'. Enter a new local branch name to check out '{2}':",
                localName,
                local.upstream!,
                branch.name,
              ),
              value: defaultNewName,
              placeHolder: defaultNewName,
            })) as { value: string | null };
            const newBranchName = result.value?.trim();
            if (!newBranchName) return;
            if (newBranchName === localName) {
              // User re-entered the existing local name — switch to it.
              await bridgeWithProgress("checkoutBranch", {
                branchName: localName,
              });
            } else {
              await bridgeWithProgress("createBranch", {
                newBranchName,
                startPoint: branch.name,
                checkout: true,
              });
            }
          } else {
            await bridgeWithProgress("checkoutBranch", { branchName: localName });
          }
        } else {
          await bridgeWithProgress("createBranch", {
            newBranchName: localName,
            startPoint: branch.name,
            checkout: true,
          });
        }
      } else {
        await bridgeWithProgress("checkoutBranch", { branchName: branch.name });
      }
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewBranch = () => {
    // For remote branches like "origin/stg", strip the remote prefix for the default name
    const defaultName = branch.isRemote
      ? branch.name.substring(branch.name.indexOf("/") + 1)
      : branch.name;
    onCreateBranch(branch.name, defaultName);
  };

  const handleDelete = async () => {
    onClose();
    const confirmed = await requestConfirm({
      title: t("Delete Branch"),
      message: t("Delete branch '{0}'?", branch.name),
      confirmLabel: t("Delete"),
    });
    if (!confirmed) return;
    try {
      await bridgeWithProgress("deleteBranch", {
        branchName: branch.name,
        isRemote: branch.isRemote,
        force: false,
      });
      // Clear the branch filter if it pointed at the deleted branch, so the
      // gitStateChanged refresh doesn't run getGraphData against a dead ref.
      const st = usePanelStore.getState();
      if (st.filter.branch === branch.name) {
        st.setFilter({ branch: "" });
      }
    } catch (err) {
      // 远端分支删除失败（受保护分支、权限、网络等）没有「强制删除」这条
      // 退路，直接把 git 的报错显示出来。
      if (branch.isRemote) {
        usePanelStore
          .getState()
          .setPanelError(err instanceof Error ? err.message : String(err));
        return;
      }
      // If normal delete fails (unmerged), ask for force delete
      const forceConfirmed = await requestConfirm({
        title: t("Delete Branch"),
        message: t("Branch '{0}' is not fully merged. Force delete?", branch.name),
        confirmLabel: t("Force Delete"),
      });
      if (forceConfirmed) {
        try {
          await bridgeWithProgress("deleteBranch", {
            branchName: branch.name,
            isRemote: branch.isRemote,
            force: true,
          });
          // Same cleanup as above for the force-delete success path.
          const st = usePanelStore.getState();
          if (st.filter.branch === branch.name) {
            st.setFilter({ branch: "" });
          }
        } catch (err2) {
          usePanelStore.getState().setPanelError(err2 instanceof Error ? err2.message : String(err2));
        }
      }
    }
  };

  const handleRename = async () => {
    onClose();
    const result = (await bridge.request("showInputBox", {
      prompt: t("Rename branch '{0}' to:", branch.name),
      value: branch.name,
    })) as { value: string | null };
    if (
      !result.value ||
      !result.value.trim() ||
      result.value.trim() === branch.name
    )
      return;
    try {
      await bridge.request("renameBranch", {
        oldName: branch.name,
        newName: result.value.trim(),
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePush = async () => {
    onClose();
    try {
      // 直接打开 PushPanel（含 rebase/merge 入口、force push 菜单），
      // 替代原本简化的 PushDialog。branch 可能不是当前分支，后端
      // openPushPanel handler 会以此参数覆盖当前分支。
      await bridge.request("openPushPanel", { branchName: branch.name });
    } catch (err) {
      usePanelStore
        .getState()
        .setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyRemoteUrl = () => {
    onClose();
    const remoteName = branch.name.substring(0, branch.name.indexOf("/"));
    void copyRemoteUrl(remoteName);
  };

  const handleUpdate = async () => {
    onClose();
    try {
      await bridgeWithProgress("pullBranch", { branchName: branch.name });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMerge = async () => {
    onClose();
    const confirmed = await requestConfirm({
      title: t("Merge"),
      message: t("Merge '{0}' into '{1}'?", branch.name, currentBranch),
      confirmLabel: t("Merge"),
    });
    if (!confirmed) return;
    try {
      await bridgeWithProgress("mergeBranch", { branchName: branch.name });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRebase = async () => {
    onClose();
    const confirmed = await requestConfirm({
      title: t("Rebase"),
      message: t("Rebase '{0}' onto '{1}'?", currentBranch, branch.name),
      confirmLabel: t("Rebase"),
    });
    if (!confirmed) return;
    try {
      await bridgeWithProgress("rebaseBranch", { onto: branch.name });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckoutAndRebase = async () => {
    onClose();
    try {
      await bridgeWithProgress("checkoutAndRebase", {
        branchToCheckout: branch.name,
        rebaseOnto: currentBranch,
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  /** Local branch: pick a remote-tracking branch (or pass one) and set upstream. */
  const handleSetUpstream = async () => {
    onClose();
    try {
      // 远端已配置但从未 fetch 时，host 会先补一次 fetch 再列远程分支，
      // 网络慢时可能超过默认 10s 请求超时，故放宽到 2 分钟。
      await bridgeWithProgress(
        "setBranchUpstream",
        { branchName: branch.name },
        { timeout: 120_000 },
      );
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnsetUpstream = async () => {
    onClose();
    if (branch.upstream) {
      const confirmed = await requestConfirm({
        title: t("Unset Upstream"),
        message: t("Unset upstream for '{0}' (currently '{1}')?", branch.name, branch.upstream),
        confirmLabel: t("Unset Upstream"),
      });
      if (!confirmed) return;
    }
    try {
      await bridgeWithProgress("unsetBranchUpstream", {
        branchName: branch.name,
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  /** Remote branch: host QuickPick of local branches, then set upstream. */
  const handleTrackAsUpstream = async () => {
    onClose();
    try {
      await bridgeWithProgress("setBranchUpstream", {
        remoteBranch: branch.name,
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  /** Remote branch with a same-named local branch: set tracking directly. */
  const handleTrackMatchingLocal = async (localName: string) => {
    onClose();
    try {
      await bridgeWithProgress("setBranchUpstream", {
        branchName: localName,
        remoteBranch: branch.name,
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const items: {
    label: string;
    action: () => void;
    disabled?: boolean;
    separator?: boolean;
  }[] = [];

  if (!isCurrent) {
    items.push({ label: t("Checkout"), action: handleCheckout });
  }
  items.push({
    label: t("New Branch from '{0}'...", branch.name),
    action: handleNewBranch,
  });
  if (!isCurrent) {
    items.push({
      label: t("Checkout and Rebase onto '{0}'", currentBranch),
      action: handleCheckoutAndRebase,
    });
  }

  if (!isCurrent) {
    items.push({ label: "", action: () => {}, separator: true });
    items.push({
      label: t("Rebase '{0}' onto '{1}'", currentBranch, branch.name),
      action: handleRebase,
    });
    items.push({
      label: t("Merge '{0}' into '{1}'", branch.name, currentBranch),
      action: handleMerge,
    });
  }

  if (!isCurrent) {
    items.push({ label: "", action: () => {}, separator: true });
    if (!branch.isRemote) {
      items.push({ label: t("Rename..."), action: handleRename });
    }
    items.push({ label: t("Delete"), action: handleDelete });
  }

  if (!branch.isRemote) {
    items.push({ label: "", action: () => {}, separator: true });
    items.push({
      label: branch.upstream
        ? t("Change Upstream...")
        : t("Set Upstream..."),
      action: handleSetUpstream,
    });
    if (branch.upstream) {
      items.push({
        label: t("Unset Upstream"),
        action: handleUnsetUpstream,
      });
    }
    items.push({ label: "", action: () => {}, separator: true });
    items.push({ label: t("Update"), action: handleUpdate });
    items.push({ label: t("Push..."), action: handlePush });
  }

  if (branch.isRemote) {
    const slashIdx = branch.name.indexOf("/");
    const shortName =
      slashIdx > 0 ? branch.name.substring(slashIdx + 1) : branch.name;
    const matchingLocal = usePanelStore
      .getState()
      .branches.find((b) => !b.isRemote && b.name === shortName);

    items.push({ label: "", action: () => {}, separator: true });
    if (matchingLocal) {
      items.push({
        label: t("Track '{0}' to '{1}'", shortName, branch.name),
        action: () => void handleTrackMatchingLocal(shortName),
      });
    }
    items.push({
      label: t("Track as Upstream for Local Branch..."),
      action: handleTrackAsUpstream,
    });
    items.push({ label: "", action: () => {}, separator: true });
    items.push({ label: t("Copy Remote URL"), action: handleCopyRemoteUrl });
  }

  if (items.length === 0) return null;

  return (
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
        minWidth: 160,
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
              padding: "6px 16px",
              cursor: item.disabled ? "default" : "pointer",
              opacity: item.disabled ? 0.5 : 1,
              color: "var(--vscode-menu-foreground, #ccc)",
              fontSize: "13px",
              whiteSpace: "nowrap",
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
            {item.label}
          </div>
        ),
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// RemoteDirContextMenu – right-click menu for remote directory nodes
// ---------------------------------------------------------------------------

function RemoteDirContextMenu({
  x,
  y,
  remoteName,
  onClose,
}: {
  x: number;
  y: number;
  remoteName: string;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    requestAnimationFrame(() => {
      const rect = menu.getBoundingClientRect();
      const top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4));
      const left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4));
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
    const handleContextMenu = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleScroll = (e: Event) => {
      if (
        menuRef.current &&
        e.target instanceof Node &&
        !menuRef.current.contains(e.target)
      ) {
        onClose();
      }
    };
    document.addEventListener("mousedown", handleClickOutside, true);
    document.addEventListener("contextmenu", handleContextMenu, true);
    document.addEventListener("keydown", handleEscape);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside, true);
      document.removeEventListener("contextmenu", handleContextMenu, true);
      document.removeEventListener("keydown", handleEscape);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const handleCopy = () => {
    onClose();
    void copyRemoteUrl(remoteName);
  };

  return (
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
        minWidth: 160,
        boxShadow: "0 4px 16px rgba(0,0,0,0.3)",
        visibility: position ? "visible" : "hidden",
      }}
    >
      <div
        onClick={handleCopy}
        style={{
          padding: "6px 16px",
          cursor: "pointer",
          color: "var(--vscode-menu-foreground, #ccc)",
          fontSize: "13px",
          whiteSpace: "nowrap",
        }}
        onMouseEnter={(e) => {
          (e.currentTarget as HTMLElement).style.background =
            "var(--vscode-list-hoverBackground, #2a2d2e)";
          (e.currentTarget as HTMLElement).style.color =
            "var(--vscode-menu-selectionForeground, #fff)";
        }}
        onMouseLeave={(e) => {
          (e.currentTarget as HTMLElement).style.background = "transparent";
          (e.currentTarget as HTMLElement).style.color =
            "var(--vscode-menu-foreground, #ccc)";
        }}
      >
        {t("Copy Remote URL")}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// TagContextMenu – right-click context menu for tags
// ---------------------------------------------------------------------------

function TagContextMenu({
  x,
  y,
  tag,
  onClose,
  onCreateBranch,
}: {
  x: number;
  y: number;
  tag: TagInfo;
  onClose: () => void;
  onCreateBranch: (startPoint: string, defaultName: string) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    requestAnimationFrame(() => {
      const rect = menu.getBoundingClientRect();
      const top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4));
      const left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4));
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
    const handleContextMenu = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleScroll = (e: Event) => {
      if (
        menuRef.current &&
        e.target instanceof Node &&
        !menuRef.current.contains(e.target)
      ) {
        onClose();
      }
    };
    document.addEventListener("mousedown", handleClickOutside, true);
    document.addEventListener("contextmenu", handleContextMenu, true);
    document.addEventListener("keydown", handleEscape);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside, true);
      document.removeEventListener("contextmenu", handleContextMenu, true);
      document.removeEventListener("keydown", handleEscape);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const handleCheckout = async () => {
    onClose();
    try {
      await bridgeWithProgress("checkoutBranch", { branchName: tag.name });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewBranch = () => {
    onClose();
    onCreateBranch(tag.name, tag.name);
  };

  const handleCopyName = async () => {
    onClose();
    await bridge.request("copyToClipboard", { text: tag.name });
    void bridge.request("showInfoNotification", {
      message: t("Copied tag name: {0}", tag.name),
    });
  };

  const handleCopyHash = async () => {
    onClose();
    await bridge.request("copyToClipboard", { text: tag.hash });
    void bridge.request("showInfoNotification", {
      message: t("Copied tag hash: {0}", tag.hash),
    });
  };

  const handlePushTag = async () => {
    onClose();
    try {
      await bridgeWithProgress("pushTag", { tagName: tag.name });
      void bridge.request("showInfoNotification", {
        message: t("Pushed tag '{0}'", tag.name),
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async () => {
    onClose();
    const confirmed = await requestConfirm({
      title: t("Delete Tag"),
      message: t("Delete tag '{0}'?", tag.name),
      confirmLabel: t("Delete"),
    });
    if (!confirmed) return;
    try {
      await bridgeWithProgress("deleteTag", { tagName: tag.name });
      void bridge.request("showInfoNotification", {
        message: t("Deleted tag '{0}'", tag.name),
      });
    } catch (err) {
      usePanelStore.getState().setPanelError(err instanceof Error ? err.message : String(err));
    }
  };

  const items: {
    label: string;
    action: () => void;
    disabled?: boolean;
    separator?: boolean;
  }[] = [
    { label: t("Checkout"), action: handleCheckout },
    { label: t("New Branch from '{0}'...", tag.name), action: handleNewBranch },
    { label: "", action: () => {}, separator: true },
    { label: t("Copy Tag Name"), action: handleCopyName },
    { label: t("Copy Tag Hash"), action: handleCopyHash },
    { label: "", action: () => {}, separator: true },
    { label: t("Push Tag..."), action: handlePushTag },
    { label: t("Delete Tag"), action: handleDelete },
  ];

  return (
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
        minWidth: 160,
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
              padding: "6px 16px",
              cursor: item.disabled ? "default" : "pointer",
              opacity: item.disabled ? 0.5 : 1,
              color: "var(--vscode-menu-foreground, #ccc)",
              fontSize: "13px",
              whiteSpace: "nowrap",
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
            {item.label}
          </div>
        ),
      )}
    </div>
  );
}
