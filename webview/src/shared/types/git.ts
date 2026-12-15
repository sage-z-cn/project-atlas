export interface Commit {
  hash: string;
  shortHash: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authorDate: string;
  subject: string;
  body: string;
  refs: RefInfo[];
}

export interface RefInfo {
  type: "branch" | "remote-branch" | "tag" | "HEAD";
  name: string;
}

export interface GraphData {
  commits: Commit[];
  lanes: Record<string, LaneInfo>;
}

export interface LaneInfo {
  column: number;
  color: number;
  lines: LaneLine[];
}

export interface LaneLine {
  fromColumn: number;
  toColumn: number;
  toCommit: string;
  type: "straight" | "merge-left" | "merge-right" | "fork-left" | "fork-right";
  /** Parent is hidden by current filter window; keep relation for later pages. */
  hiddenParent?: boolean;
}

export interface LaneSnapshot {
  activeLanes: (string | null)[];
  laneColors: (number | null)[];
  nextColorIndex: number;
  colorIndex?: number;
}

export interface GraphLayoutResult {
  graphData: GraphData;
  snapshot: LaneSnapshot;
}

export interface BranchInfo {
  name: string;
  isRemote: boolean;
  isCurrent: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  lastCommitHash: string;
  authorName?: string;
  authorEmail?: string;
}

export interface TagInfo {
  name: string;
  hash: string;
  isAnnotated: boolean;
  message?: string;
  /** Creator date as unix seconds (annotated→tagger date, lightweight→commit date). */
  date?: string;
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: "added" | "deleted" | "modified" | "renamed" | "copied";
  isBinary: boolean;
}

export interface LogOptions {
  maxCount?: number;
  skip?: number;
  branch?: string;
  author?: string;
  search?: string;
  file?: string;
  since?: string;
  until?: string;
}

export interface MergeState {
  isMerging: boolean;
  mergeHead?: string;
  mergeMsg?: string;
}

export interface CherryPickState {
  isCherryPicking: boolean;
  cherryPickHead?: string;
}

export interface FileVersions {
  base: string;
  ours: string;
  theirs: string;
  language: string;
  mergeMsg?: string;
}

export interface CollapsibleSequence {
  id: string; // "seq-{headHash}-{tailHash}"
  headHash: string; // 序列上方锚点（可见，不被折叠）
  tailHash: string; // 序列下方锚点（可见，不被折叠）
  intermediates: string[]; // 中间可折叠的 commit hash（newest-first）
  column: number;
  color: number;
}

export interface ConflictRegion {
  index: number;
  oursContent: string;
  theirsContent: string;
  baseContent: string;
  mergedStart: number;
  mergedEnd: number;
}

/**
 * Minimal description of a discovered git repository (mirrors the host-side
 * RepoInfo in src/git/repoScanner.ts). The webview only needs identity fields
 * to render the RepoSelector; no scan/normalization logic is duplicated here.
 */
export interface RepoInfo {
  /** Normalized absolute path to the repository working directory. */
  path: string;
  /** Repository directory basename (shown in the selector chip). */
  name: string;
  /**
   * Path relative to the owning workspace root — `"."` when the repo sits at
   * the workspace root, otherwise the direct child directory name.
   */
  relativePath: string;
}

/**
 * Per-repo status counts backing the RepoSelector chip badges. Mirrors the
 * shape returned by the host `getRepoStatuses` handler.
 */
export interface RepoStatus {
  repoPath: string;
  /** Commits ahead of the comparison ref (configured upstream, or the
   *  same-named remote branch when no upstream is configured).
   *  `null` when there is no comparison ref (never-pushed branch, no remote)
   *  or the branch is detached — the chip hides the ↑ badge in that case. */
  ahead: number | null;
  /** Commits behind the comparison ref. `null` under the same conditions as
   *  {@link ahead} — chip hides ↓. */
  behind: number | null;
  /** Uncommitted file count (modified + staged + untracked). Chip hides ● when 0. */
  dirty: number;
  /** Current branch name. `null`/`undefined` for detached HEAD or unknown — chip hides it. */
  branch?: string | null;
  /** Configured upstream tracking branch (e.g. `origin/main`). `null` when the
   *  branch has none — `ahead`/`behind` may still be non-null thanks to the
   *  same-named remote-branch fallback, so do not infer "no upstream" from them. */
  upstream?: string | null;
  /**
   * Whether the repository has any configured remote (`git remote` non-empty).
   * The repo sync modal uses this to disable rows without a remote; a `null`
   * `upstream` alone does not mean "no remote" — it may be a freshly created
   * branch that has never been pushed.
   */
  hasRemote?: boolean;
}

/**
 * 一轮 `git fetch` 检查的结论（host `checkRemoteUpdates` 响应与
 * `reposFetched` 事件同形）。fetched / skipped 为仓库路径，failed 带仓库名与
 * 错误文案。
 */
export interface RepoFetchResult {
  success: true;
  /** fetch 成功（远端引用已更新）。 */
  fetched: string[];
  /** 无 remote，无从 fetch —— 不是失败。 */
  skipped: string[];
  failed: { repoPath: string; name: string; error: string }[];
}
