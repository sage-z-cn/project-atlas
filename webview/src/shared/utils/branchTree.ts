import type { BranchInfo, TagInfo } from "../types/git";

/**
 * 「按目录分组」偏好的 localStorage 键：日志面板侧栏的开关写在这里，分支
 * 切换浮层读同一个值——浮层里的列表形态跟随侧栏（侧栏平铺它就平铺）。
 */
export const BRANCH_GROUP_BY_DIRECTORY_KEY = "branchGroupByDirectory";

export function loadBranchGroupByDirectory(): boolean {
  try {
    return localStorage.getItem(BRANCH_GROUP_BY_DIRECTORY_KEY) === "true";
  } catch {
    return false;
  }
}

/**
 * 分支 / 标签列表的树形结构工具。日志面板侧栏（BranchTree）与 repo chip 的
 * 分支切换浮层（RepoBranchPopover）共用，保证两处的分组与排序规则一致：
 * 当前分支（或包含它的目录）置顶，目录排在叶子前，叶子按名称排序（标签
 * 按创建日期，新的在前）。
 */

export interface TreeNode {
  name: string; // segment name, e.g. "feature"
  fullPath: string; // full joined path, e.g. "feature/auth"
  children: TreeNode[];
  branch?: BranchInfo; // only on leaf nodes
  tag?: TagInfo; // only on leaf nodes (for tag trees)
  isLeaf: boolean;
}

export function buildTree(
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

export function containsCurrentBranch(node: TreeNode): boolean {
  if (node.isLeaf) {
    return !!node.branch?.isCurrent;
  }
  return node.children.some(containsCurrentBranch);
}

export function sortTreeNodes(nodes: TreeNode[]): void {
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

export function branchesToTree(branches: BranchInfo[]): TreeNode[] {
  return buildTree(
    branches.map((b) => ({
      segments: b.name.split("/"),
      branch: b,
    })),
  );
}

export function branchesToFlatTree(branches: BranchInfo[]): TreeNode[] {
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

export function tagsToTree(tags: TagInfo[]): TreeNode[] {
  return buildTree(
    tags.map((t) => ({
      segments: t.name.split("/"),
      tag: t,
    })),
  );
}

export function tagsToFlatTree(tags: TagInfo[]): TreeNode[] {
  return tags.map((t) => ({
    name: t.name,
    fullPath: t.name,
    children: [],
    tag: t,
    isLeaf: true,
  }));
}

/**
 * Move the current branch (or the top-level folder containing it) to the top;
 * the relative order of the remaining nodes is preserved. Mutates and returns
 * `nodes`, matching the in-place tree builders above.
 */
export function moveCurrentToTop(nodes: TreeNode[]): TreeNode[] {
  const idx = nodes.findIndex((node) =>
    node.isLeaf ? !!node.branch?.isCurrent : containsCurrentBranch(node),
  );
  if (idx > 0) {
    const [current] = nodes.splice(idx, 1);
    nodes.unshift(current);
  }
  return nodes;
}
