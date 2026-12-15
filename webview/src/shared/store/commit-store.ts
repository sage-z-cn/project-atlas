import { create } from "zustand";
import { bridge } from "../bridge";
import type {
  DeleteStashParams,
  DeleteStashesParams,
  StashChangesParams,
  StashEntry,
  UnstashChangesParams,
  UnstashFileParams,
} from "../bridge/types";
import { t } from "../i18n";
import { applyRepoOrder } from "../utils/repoOrder";
import type { RepoFetchResult, RepoInfo, RepoStatus } from "../types/git";
import { dirCollapseKey } from "../../commit/utils/dirTree";

export type { StashEntry };

/**
 * openStashPrompt 的确认结果（null = 取消，见 openStashPrompt 注释）。
 * message：空白归一 undefined，extension 侧兜底英文 "Stashed changes"。
 * paths：确认时最终结算的贮藏范围 —— null = 全量（对应 stashChanges 的
 * filePaths=undefined 分支，绝不可传 []）；string[] = 具体文件（右键入口
 * 的快照，或 vscode 风格工具栏弹窗内范围选择过滤出的 paths）。
 * stagedOnly：弹窗确认时所选范围为「暂存的更改」（后端 --staged 专用
 * 命令分支）；其余范围恒 false（按路径全量贮藏）。
 */
export interface StashPromptResult {
  message: string | undefined;
  paths: string[] | null;
  stagedOnly: boolean;
}

export interface WorkingTreeFile {
  path: string;
  oldPath?: string;
  status:
    | "added"
    | "modified"
    | "deleted"
    | "renamed"
    | "untracked"
    | "conflicted";
  staged: boolean;
}

/**
 * git 侧 webview 内确认弹窗的渲染状态（GitConfirmDialog，替代 host 原生
 * showWarningMessage）。message / confirmLabel 在 request* 动作里以 t() 预
 * 翻译；run 为确认后的执行闭包（内部调用的执行器已带 confirmed:true）。
 * 取消 / Escape / 遮罩 = 丢弃整个动作，不发请求。
 */
export interface GitConfirmPrompt {
  title: string;
  message: string;
  confirmLabel: string;
  run: () => void;
}

/**
 * 批量 git 操作的种类。仅作等待文案的动词来源（用户语言），与具体
 * 命令名无关。discard 对应 rollbackFiles（放弃多文件更改）。
 */
export type BulkOperationKind =
  | "stage"
  | "unstage"
  | "discard"
  | "stash"
  | "unstash";

/** 批量 git 操作进行中的等待状态（见 CommitStore.bulkOperation）。 */
export interface BulkOperationState {
  kind: BulkOperationKind;
  /**
   * 操作发起时的影响文件数快照。unstash 无自然计数，为发起时的
   * changes.length 粗略代理（仅用于慢操作预判，不展示给用户）。
   */
  count: number;
}

type TabType = "commit" | "stash" | "newVersion" | "release";

interface CommitStore {
  // ── Multi-repo (phase B') ──────────────────────────────────────────
  /** Active repo path. Null until the ready handshake (initRepo) resolves. */
  currentRepoPath: string | null;
  /** All known repos (drives RepoSelector rendering). */
  repos: RepoInfo[];
  /**
   * Monotonic counter bumped on every switchRepo / repoChanged. Every fetch
   * captures its own `mySeq` at issue time and, after the await, drops its
   * result when `mySeq !== get().repoSeq` — the in-flight race guard
   * (oracle hard constraint #3): bridge has no cancellation, so a slow
   * getWorkingTreeChanges for repo A can resolve AFTER the user switched to
   * repo B and would otherwise overwrite repo B's changes with repo A's.
   */
  repoSeq: number;
  /**
   * Monotonic counter bumped every time commit / commitAndPush clears the
   * commit message (and on repoChanged). Long-running async producers that
   * write back into commitMessage (AI generate, amend load) capture this value
   * before awaiting and, after the await, drop their result when it changed —
   * i.e. a commit landed in the meantime. Without this, an AI request
   * resolving after a successful commit would re-fill the textarea with the
   * just-committed message.
   */
  commitEpoch: number;
  /**
   * 发起中的 commit / commitAndPush 的关联 id。host 在 `git commit` 成功后
   * 广播 `commitLanded{clientOpId}`；webview 匹配后立刻清空提交信息并刷新
   * 更改列表，不必等 push 返回（消除「列表先空、输入框还在」的空窗）。
   * null = 无 in-flight。
   */
  pendingCommitOpId: string | null;
  /**
   * 本次 in-flight 提交发出时的消息快照。commitLanded / response 兜底时
   * 仅当输入框内容仍是该快照才清空，避免覆盖用户在等待期间新敲的字。
   */
  submittedCommitMessage: string | null;
  /**
   * Per-repo ahead/behind/dirty counts keyed by normalized repo path, backing
   * the RepoSelector chip badges. Refreshed by fetchRepoStatuses on init,
   * repoChanged, and every gitStateChanged.
   */
  repoStatuses: Record<string, RepoStatus>;
  /**
   * host reposRefreshing 快照（当前刷新中的仓库路径全量集合），
   * RepoSelector 据此渲染各仓库 chip 的旋转 loading。
   */
  refreshingRepos: string[];
  /**
   * 最近一轮 `git fetch` 检查的失败明细（repoPath -> 错误文案）。无键 =
   * 该仓库未失败或未参与检查。同步弹窗据此把失败行的计数替换为警告图标 ——
   * 失败仓库的 ahead/behind 是上次 fetch 遗留的旧值，不能当作实时数据展示。
   * 按仓库逐条合并，部分仓库的检查不会清掉其它仓库的旧标记。
   */
  repoFetchFailures: Record<string, string>;
  /**
   * 最近一次 fetch 检查完成的时间戳（ms）；null = 本会话尚未检查过。
   * 同步弹窗用它做节流（短时间内重复开关弹窗不重复打网络）。
   */
  repoLastCheckedAt: number | null;
  /** 一轮 fetch 检查进行中（host `remoteCheckStateChanged` 维护，覆盖所有入口）。 */
  repoChecking: boolean;
  /**
   * Ready-handshake flag: false until initRepo() resolves getCurrentRepo +
   * getRepos, true thereafter. Distinguishes "still loading" from "loaded and
   * genuinely repoless" so the empty-state card doesn't flash during startup.
   */
  repoInitialized: boolean;

  // File changes
  changes: WorkingTreeFile[];
  selectedFiles: Set<string>;
  /** Files highlighted via click/Cmd+click (for context menu operations) */
  highlightedFiles: Set<string>;

  // Commit state
  commitMessage: string;
  amend: boolean;

  // Stash
  stashes: StashEntry[];
  /**
   * Stash 子系统操作（unstashChanges/deleteStash/unstashFile）进行中。
   * 独立于 `loading`（后者由 fetchChanges/commit 等高频复用；事件驱动路径
   * 会传 silent，若复用会因无关操作反复禁用 stash 列表）。驱动 StashTab
   * 列表与右键菜单的交互禁用。
   */
  stashLoading: boolean;
  /**
   * 批量 git 操作（暂存/取消暂存/放弃/贮藏/取消贮藏大批文件）进行中
   * 的慢操作等待状态，仅当预判影响文件数达到阈值（BULK_OP_SLOW_
   * THRESHOLD）时置位；null = 无。独立于 `loading`（后者由
   * fetchChanges/commit 等高频复用，语义不同）。驱动更改列表区域的
   * 等待遮罩（BulkOperationOverlay）：组件侧上升沿延迟显示防闪烁，
   * 操作结束（成功/失败/超时）经 action 的 finally 立即清除。
   */
  bulkOperation: BulkOperationState | null;
  /**
   * Monotonic counter bumped on EVERY fetchStashes call. repoSeq only guards
   * cross-repo races; concurrent fetchStashes within the SAME repo can still
   * resolve out of order, so only the latest issued fetch may write
   * `stashes` (a stale response would clobber a fresher list).
   */
  stashSeq: number;
  /**
   * Stash 消息弹窗（StashPromptModal）的渲染状态，open 期间弹窗常驻
   * commit 面板顶层（任意 tab 均可弹出）。paths 是 openStashPrompt 的
   * 参数快照：string[] = 选中文件贮藏（右键入口，弹窗直接回传该快照）；
   * null = 全量贮藏（工具栏入口，vscode 风格下弹窗内出现范围选择区，
   * 确认时按所选范围结算最终 paths；jetbrains 风格保持全量）。resolver
   * 不入 store —— 函数引用不适合作为可订阅的状态，见模块级
   * stashPromptResolver。
   */
  stashPrompt: { open: boolean; paths: string[] | null };
  /**
   * git 侧危险动作确认弹窗（rollback / deleteFiles / deleteStash /
   * unstashFile 覆盖确认）。null = 关闭；由 request* 动作置位，
   * GitConfirmDialog 消费。
   */
  gitConfirm: GitConfirmPrompt | null;
  /**
   * 「无已暂存更改时暂存全部并提交」的确认弹窗状态（替代 host 原生
   * showConfirmMessage），null = 关闭；由 requestStageConfirm 置位，
   * StageConfirmDialog 消费。文案在置位时以 t() 预翻译。
   */
  stageConfirm: { title: string; message: string; confirmLabel: string } | null;
  /** 打开暂存确认弹窗并等待用户选择；false = 取消（含 Escape / 遮罩）。 */
  requestStageConfirm: () => Promise<boolean>;
  /** 关闭弹窗并按确认结算挂起的 requestStageConfirm。仅由 StageConfirmDialog 调用。 */
  confirmStagePrompt: () => void;
  /** 关闭弹窗并按取消结算挂起的 requestStageConfirm。仅由 StageConfirmDialog 调用。 */
  cancelStagePrompt: () => void;

  // UI state
  activeTab: TabType;
  loading: boolean;
  expandedGroups: Set<string>;
  groupByDirectory: boolean;
  showUnversioned: boolean;
  /**
   * Collapsed directory keys in tree view. Keys are group-scoped via
   * dirCollapseKey(group, dirPath) so identical paths in different file
   * groups (Changes vs Staged) do not share expand/collapse state.
   */
  collapsedDirs: Set<string>;

  // List style (VSCode / JetBrains)
  commitListStyle: "vscode" | "jetbrains";
  // Badge display mode (Total commits / Current repo / Off)
  commitBadgeMode: "total" | "current" | "off";
  /** 提交并推送时是否跳过推送确认面板直接推送。 */
  skipPushConfirmation: boolean;
  /**
   * 当前仓库是否配置了远程（`git remote` 非空）。无 remote 时隐藏
   * "提交并推送"按钮组（含下拉）。乐观默认 true：fetchHasRemote 失败
   * 时不误隐藏，交由后端执行层门槛兜底。
   */
  hasRemote: boolean;
  /** 从 host 拉取当前仓库是否有 remote。 */
  fetchHasRemote: () => Promise<void>;
  /** 提交/推送失败的内联错误信息（显示在提交消息框上方），null 时隐藏。 */
  commitError: string | null;
  setCommitError: (error: string | null) => void;
  /** 远程操作（如 pull）失败的内联错误信息（显示在工具栏下方 banner），null 时隐藏。 */
  remoteError: string | null;
  setRemoteError: (error: string | null) => void;
  /** skipPushConfirmation 流程下 push 被拒：commit 面板内弹 Rebase/Merge 对话框的状态，null 时隐藏。
   *  repoPath 记录被拒时的仓库，重试请求显式携带，避免对话框打开期间
   *  当前仓库被切换后打到错误仓库。 */
  pushRejected: { repoPath?: string; branchName: string; pushError?: string } | null;
  setPushRejected: (s: { repoPath?: string; branchName: string; pushError?: string } | null) => void;
  /** 对话框内 rebase/merge 执行中标记，用于禁用按钮与切换文案。 */
  pushResolveBusy: "rebase" | "merge" | null;
  /**
   * host 侧 push 真实执行中（pushStateChanged 事件驱动，涵盖「提交并推送」
   * 等所有推送入口），工具栏推送按钮据此展示推送中状态。
   */
  pushing: boolean;
  /** 对话框内选择 rebase/merge 后：拉取整合远端变更并重试推送。 */
  resolvePushRejected: (mode: "rebase" | "merge") => Promise<void>;
  /**
   * 推送成功后短暂打勾：值为目标仓库 path，仅该仓库 chip 用 ✓ 替换
   * ahead/behind（约 3s）。推送期间切换仓库不会错显到新当前仓库，
   * 打勾始终落在真正被推送的那个仓库上。
   */
  successFlash: string | null;
  /**
   * 在指定仓库 chip 的 ahead/behind 位短暂显示打勾（默认 3s）。
   * repoPath 缺省时回落当前仓库，无仓库则不打勾。
   */
  showRepoSuccessFlash: (repoPath?: string, ms?: number) => void;
  // AI commit message 生成
  aiGenerating: boolean;
  /** 用户已请求取消当前生成（generateCommitMessage 的 catch 据此跳过错误提示）。 */
  aiCancelling: boolean;
  aiConfigured: boolean;
  aiApiUrl: string;
  aiModel: string;
  aiTimeout: number;
  /** AI commit language：effective=get 合并值；workspaceOverride 非空表示项目级覆盖。 */
  aiLanguage: {
    effective: "auto" | "en" | "zh" | "follow-locale";
    workspaceOverride: "auto" | "en" | "zh" | "follow-locale" | null;
    globalDefault: "auto" | "en" | "zh" | "follow-locale";
  };
  /** 写项目级语言；null = 清除覆盖，回落全局默认。 */
  setAiLanguage: (
    language: "auto" | "en" | "zh" | "follow-locale" | null,
  ) => Promise<void>;
  fetchGitConfig: () => Promise<void>;
  fetchAiConfig: () => Promise<void>;
  generateCommitMessage: () => Promise<void>;
  /** 取消进行中的 AI 生成。 */
  cancelCommitMessage: () => Promise<void>;
  setCommitListStyle: (style: "vscode" | "jetbrains") => Promise<void>;
  setCommitBadgeMode: (mode: "total" | "current" | "off") => Promise<void>;
  /** Discard (rollback) multiple files; backend handler already confirms modally.
   *  Each item carries its own `staged` flag so the host reverts the correct
   *  side (staged → unstage, unstaged → restore worktree to index). */
  rollbackFiles: (items: { path: string; staged: boolean }[]) => Promise<void>;

  // ── Multi-repo actions ─────────────────────────────────────────────
  /** Switch the active repo. Only issues the host command; the repoChanged
   *  event drives the actual state mutation + refetch (no optimistic update). */
  switchRepo: (path: string) => Promise<void>;
  /** Pull the latest repo list from the host. */
  fetchRepos: () => Promise<void>;
  /** Ready handshake: getCurrentRepo + getRepos + first fetch. Called once on mount. */
  initRepo: () => Promise<void>;
  /** Fetch ahead/behind/dirty counts for every repo (drives the chip badges). */
  fetchRepoStatuses: (repoPaths?: string[]) => Promise<void>;
  /**
   * 对 repoPaths（缺省全部）执行 host 侧 `git fetch`，检查远端更新。
   *
   * 结算走双通道：本请求的响应 + host 广播的 `reposFetched` 事件，两者都交给
   * `applyFetchResult`（同形数据、幂等）。响应路径覆盖「本请求并入了别人正在
   * 跑的批次」——那批的结算事件在合并前就已发出，只有响应能拿到结论。
   * 「检查中」状态与 per-repo 进度分别由 host 的 `remoteCheckStateChanged` 与
   * `reposRefreshing` 驱动，本方法不自行维护。
   */
  checkRemoteUpdates: (repoPaths?: string[]) => Promise<void>;

  // Actions
  /**
   * Pull working-tree changes. `silent` skips the progress-bar `loading`
   * flag — used by event-driven auto-refresh so a user-facing operation's
   * bar isn't followed by a second flash from the debounced refetch.
   * `timeoutMs` overrides the bridge's default request timeout — used by
   * bulk actions whose post-operation refetch on huge repos can outlive it.
   */
  fetchChanges: (opts?: { silent?: boolean; timeoutMs?: number }) => Promise<void>;
  fetchStashes: () => Promise<void>;
  setCommitMessage: (msg: string) => void;
  /** 从 host 读取当前 repo 的草稿并回填（不走持久化，避免回写）。 */
  loadCommitDraft: () => Promise<void>;
  setAmend: (amend: boolean) => void;
  toggleFileSelection: (filePath: string) => void;
  setFileKeys: (keys: string[], selected: boolean) => void;
  selectAllFiles: () => void;
  deselectAllFiles: () => void;
  highlightFile: (key: string, mode: "single" | "toggle") => void;
  stageFile: (filePath: string) => Promise<void>;
  unstageFile: (filePath: string) => Promise<void>;
  stageAll: () => Promise<boolean>;
  unstageAll: () => Promise<void>;
  stageFiles: (filePaths: string[]) => Promise<void>;
  unstageFiles: (filePaths: string[]) => Promise<void>;
  commit: () => Promise<boolean>;
  /** force=true 时提交后强制推送（「提交并强制推送」下拉入口）。 */
  commitAndPush: (force?: boolean) => Promise<boolean>;
  rollbackFile: (filePath: string, staged: boolean) => Promise<void>;
  /**
   * Open the working-tree diff for a change-list entry.
   * Conflicted files are routed to the conflicts panel — a two-side diff is
   * wrong there (index is unmerged, so `:0` reads empty).
   */
  showDiff: (
    file: Pick<WorkingTreeFile, "path" | "staged" | "status" | "oldPath">,
  ) => Promise<void>;
  stashChanges: (
    message?: string,
    filePaths?: string[],
    stagedOnly?: boolean,
  ) => Promise<void>;
  /**
   * 弹出 webview 内的 stash 消息弹窗并等待用户操作（替代原生
   * showInputBox）。paths 语义：string[] = 选中文件贮藏；null = 全量
   * 贮藏（对应 stashChanges 的 filePaths=undefined 分支，绝不可传 []
   * —— store/后端对空数组是 no-op 防护）。resolve 语义：null = 取消
   * （Esc / backdrop / 取消按钮）；StashPromptResult = 确认 —— message
   * 为输入的消息（空白归一 undefined，extension 侧兜底英文
   * "Stashed changes"），paths 为弹窗确认时结算的最终贮藏范围
   * （null = 全量；右键入口回传快照，vscode 风格工具栏入口为弹窗内
   * 范围选择的结果）。
   */
  openStashPrompt: (
    paths: string[] | null,
  ) => Promise<StashPromptResult | null>;
  /**
   * 关闭弹窗并 settle 挂起的 openStashPrompt。仅由 StashPromptModal 调用。
   * result === null = 取消（paths/stagedOnly 忽略）；否则 paths 为最终结算
   * 的贮藏范围（null = 全量），stagedOnly 表示所选范围为「暂存的更改」，
   * 随消息一并写入 StashPromptResult。
   */
  resolveStashPrompt: (
    result: string | null,
    paths?: string[] | null,
    stagedOnly?: boolean,
  ) => void;
  /** stashRef 必须传 StashEntry.sha（完整 stash 提交 SHA），不是 stash@{n}。 */
  unstashChanges: (stashRef: string, drop?: boolean) => Promise<void>;
  deleteStash: (stashRef: string) => Promise<void>;
  /**
   * 批量删除（webview 内 DeleteStashesModal 已确认，扩展端不再弹原生框）。
   * stashRefs 必须是完整 SHA；空数组直接 no-op。
   */
  deleteStashes: (stashRefs: string[]) => Promise<void>;
  /**
   * 从 stash 恢复单个文件。repoPath 可传入打开菜单时的快照，防止菜单
   * 开启期间 repo 切换导致请求打到新 repo；缺省取当前 currentRepoPath。
   */
  unstashFile: (
    stashRef: string,
    filePath: string,
    repoPath?: string | null,
    /**
     * false/缺省 = 不绕过确认（脏检查预检失败时退回 host 原生弹窗
     * 兜底），默认 true = webview 流程已确认或预检确认非 dirty。
     */
    confirmed?: boolean,
  ) => Promise<void>;

  // ── webview 内确认弹窗驱动的危险动作（确认后执行器带 confirmed:true） ──
  /** 打开 rollbackFile 确认（单文件）。 */
  requestRollbackFile: (filePath: string, staged: boolean) => void;
  /** 打开 rollbackFiles 确认（多文件）。空数组 no-op。 */
  requestRollbackFiles: (items: { path: string; staged: boolean }[]) => void;
  /** 打开 deleteFiles 确认（单/多文件按数量切换消息）。空数组 no-op。 */
  requestDeleteFiles: (filePaths: string[]) => void;
  /** 打开 deleteStash 确认（单条，消息用短哈希）。 */
  requestDeleteStash: (stashRef: string) => void;
  /**
   * 单文件恢复：先查 hasUncommittedChanges，dirty 才弹覆盖确认；
   * 非 dirty（或检查失败）直接执行（统一 confirmed:true）。
   */
  requestUnstashFile: (
    stashRef: string,
    filePath: string,
    repoPath?: string | null,
  ) => Promise<void>;
  /** 确认弹窗回调：执行 run 并关弹窗。仅由 GitConfirmDialog 调用。 */
  confirmGitPrompt: () => void;
  /** 取消弹窗（Escape / backdrop / 取消按钮）：整个动作中止。 */
  cancelGitPrompt: () => void;
  /** 删除工作区文件（确认后调用；与旧直发行为一致，不主动 refetch）。 */
  deleteFiles: (filePaths: string[]) => Promise<void>;
  setActiveTab: (tab: TabType) => void;
  toggleGroup: (group: string) => void;
  /** `group` is the expandedGroups id; scopes the collapsed key per list. */
  toggleDir: (group: string, dirPath: string) => void;
  expandAllDirs: () => void;
  /** `allKeys` must already be group-scoped (`dirCollapseKey`). */
  collapseAllDirs: (allKeys: string[]) => void;
  toggleGroupByDirectory: () => void;
  toggleShowUnversioned: () => void;
  refresh: () => Promise<void>;
}

/**
 * 提交信息草稿的持久化辅助（项目级、多 repo）。
 *
 * - scheduleDraftSave：防抖写入（用户连续输入时合并，400ms 静默后落盘）。
 * - flushDraftSave：立即落盘并取消未到期的防抖（用于 repo 切换前 / 提交成功清空）。
 * repoPath 为 null（无活动仓库）时不操作。
 */
let draftSaveTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleDraftSave(repoPath: string | null, message: string): void {
  if (!repoPath) return;
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    draftSaveTimer = null;
    void bridge.request("saveCommitDraft", { repoPath, message }).catch(() => {});
  }, 400);
}

function flushDraftSave(repoPath: string | null, message: string): void {
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = null;
  }
  if (!repoPath) return;
  void bridge.request("saveCommitDraft", { repoPath, message }).catch(() => {});
}

/**
 * 挂起的 stash 消息弹窗 resolver（模块级而非 store 字段：函数引用不适合
 * 作为可订阅/可快照的状态）。openStashPrompt 写入，resolveStashPrompt
 * 消费并清空；null = 取消，StashPromptResult = 确认（含最终结算的
 * paths —— null 全量 / string[] 具体文件）。
 */
let stashPromptResolver: ((result: StashPromptResult | null) => void) | null =
  null;

/**
 * 挂起的暂存确认弹窗 resolver（模块级而非 store 字段：函数引用不适合
 * 作为可订阅/可快照的状态，同 stashPromptResolver）。requestStageConfirm
 * 写入，confirm/cancelStagePrompt 消费并清空；boolean = 用户选择。
 */
let stageConfirmResolver: ((confirmed: boolean) => void) | null = null;

/**
 * 批量本地 git 操作的请求超时。bridge 默认 10s 只适合小仓库：数千文件的
 * git add -A / reset / checkout 在 Windows（含杀软实时扫描）上可达数十秒，
 * 默认超时会在操作实际仍在执行、稍后必然成功时误报失败。与 push/pull/
 * commit 已有的 60s 口径对齐。
 */
const BULK_GIT_TIMEOUT_MS = 60_000;

/**
 * stash 写入与恢复要重建整棵工作树快照（含未跟踪文件时还要打包索引），
 * 成本约为 add -A 的两倍，超时上限再放宽一档。
 */
const STASH_TIMEOUT_MS = 120_000;

/**
 * 慢操作预判阈值：批量操作影响的文件数达到该值才置位 bulkOperation
 * 等待状态（进入「慢操作」预期）。低于阈值的操作完全不进入该路径，
 * 中小仓库的常规批量操作无感。
 */
const BULK_OP_SLOW_THRESHOLD = 300;

/**
 * 批量操作互斥标记（同步，模块级）。bulkOperation 状态在组件侧有
 * 400ms 上升沿延迟，置位前后都存在不可见窗口，纯状态互斥挡不住该
 * 窗口内的重复触发；此标记在 action 入口同步检查，覆盖延迟窗口与
 * 整个在途期间，杜绝并发批量操作的竞态（重复请求 / 相互覆盖的
 * refetch）。不入 store：它不是可订阅的 UI 状态，只是执行互斥。
 */
let bulkOpInFlight = false;

/**
 * 批量操作进入：互斥防并发（已有批量操作在途时返回 false，调用方
 * 直接 no-op）；预判为慢操作时置位 bulkOperation（BulkOperationOverlay
 * 据此延迟显示等待遮罩）。
 */
function beginBulkOp(kind: BulkOperationKind, count: number): boolean {
  if (bulkOpInFlight) {
    // 互斥挡下时不能静默丢弃（放弃更改/贮藏恢复等破坏性操作会被吞掉）：
    // 写入内联错误提示后再返回 false，由调用方中止。
    useCommitStore.setState({
      commitError: t(
        "Another bulk operation is in progress. Please wait for it to finish.",
      ),
    });
    return false;
  }
  bulkOpInFlight = true;
  if (count >= BULK_OP_SLOW_THRESHOLD) {
    useCommitStore.setState({ bulkOperation: { kind, count } });
  }
  return true;
}

/**
 * 批量操作退出（成功/失败/超时一律经 finally 到此）：清互斥标记与
 * 等待状态，遮罩立即消失。
 */
function endBulkOp(): void {
  bulkOpInFlight = false;
  if (useCommitStore.getState().bulkOperation) {
    useCommitStore.setState({ bulkOperation: null });
  }
}

/**
 * 仓库 chip 打勾的单调 token：每次 showRepoSuccessFlash 递增，旧定时器
 * 回调发现 token 已变（被更新的打勾接管）即放弃关闭，防旧定时器误关新打勾。
 */
let successFlashSeq = 0;

let commitOpSeq = 0;
function nextCommitOpId(): string {
  return `commit-op-${++commitOpSeq}`;
}

/**
 * `git commit` 已确认落地：若输入框内容仍是本次提交文案则清空 + 刷草稿 +
 * 刷新更改列表；用户在等待期间改过则只结束关联、保留新输入。
 * 幂等：commitLanded 与 response 兜底都可调用；第二次因 pending 已空而 no-op。
 */
async function settleCommitMessageAfterCommit(
  clientOpId: string,
): Promise<void> {
  const state = useCommitStore.getState();
  if (state.pendingCommitOpId !== clientOpId) return;

  const submitted = state.submittedCommitMessage;
  const shouldClear = submitted !== null && state.commitMessage === submitted;

  useCommitStore.setState({
    pendingCommitOpId: null,
    submittedCommitMessage: null,
  });

  if (!shouldClear) return;

  useCommitStore.setState({
    commitMessage: "",
    amend: false,
    commitEpoch: useCommitStore.getState().commitEpoch + 1,
  });
  flushDraftSave(state.currentRepoPath, "");
  await useCommitStore.getState().fetchChanges();
}

/** commit 失败（非超时）：只结束关联，绝不碰用户输入框。 */
function abandonCommitOp(clientOpId: string): void {
  const state = useCommitStore.getState();
  if (state.pendingCommitOpId !== clientOpId) return;
  useCommitStore.setState({
    pendingCommitOpId: null,
    submittedCommitMessage: null,
  });
}

export const useCommitStore = create<CommitStore>((set, get) => ({
  // ── Multi-repo ─────────────────────────────────────────────────────
  currentRepoPath: null,
  repos: [],
  repoSeq: 0,
  commitEpoch: 0,
  pendingCommitOpId: null,
  submittedCommitMessage: null,
  repoStatuses: {},
  refreshingRepos: [],
  repoFetchFailures: {},
  repoLastCheckedAt: null,
  repoChecking: false,
  repoInitialized: false,

  changes: [],
  selectedFiles: new Set<string>(),
  highlightedFiles: new Set<string>(),
  commitMessage: "",
  amend: false,
  stashes: [],
  stashLoading: false,
  bulkOperation: null,
  stashSeq: 0,
  stashPrompt: { open: false, paths: [] },
  gitConfirm: null,
  stageConfirm: null,
  activeTab: "commit",
  loading: false,
  expandedGroups: new Set(["changes", "unversioned", "staged"]),
  groupByDirectory: true,
  showUnversioned: true,
  collapsedDirs: new Set<string>(),
  commitListStyle: "vscode",
  commitBadgeMode: "total",
  /** 提交并推送时是否跳过推送确认面板直接推送（默认 true）。 */
  skipPushConfirmation: true,
  // 乐观默认 true：initRepo/refresh 完成前不禁用按钮，避免闪烁；fetchHasRemote
  // 失败时也保持 true，交由后端执行层门槛兜底，宁可放行也不误锁。
  hasRemote: true,
  commitError: null,
  setCommitError: (error) => set({ commitError: error }),
  remoteError: null,
  setRemoteError: (error) => set({ remoteError: error }),
  pushRejected: null,
  setPushRejected: (s) => set({ pushRejected: s }),
  pushResolveBusy: null,
  pushing: false,
  async resolvePushRejected(mode) {
    const rejected = get().pushRejected;
    if (!rejected || get().pushResolveBusy) return;
    set({ pushResolveBusy: mode });
    try {
      // 网络 + 可能的变基/合并，放宽超时
      await bridge.request(
        mode === "rebase" ? "pullRebase" : "pullMerge",
        { branchName: rejected.branchName, repoPath: rejected.repoPath },
        { timeout: 60_000 },
      );
      // 复用 openPushPanel 的 skipConfirmation 分支直接重推当前分支（与工具栏推送一致）
      const result = (await bridge.request(
        "openPushPanel",
        { skipConfirmation: true, repoPath: rejected.repoPath },
        { timeout: 60_000 },
      )) as {
        error?: string;
        pushed?: boolean;
        rejected?: boolean;
        pushError?: string;
        branch?: string;
      } | null;
      if (result?.pushed) {
        set({ pushRejected: null });
        get().showRepoSuccessFlash(rejected.repoPath);
        return;
      }
      if (result?.rejected) {
        // 远端又有新提交：保持对话框打开并刷新错误；先判空再写，
        // 避免仓库切换清理后被旧请求重新打开（repoPath 保持原值）。
        if (get().pushRejected) {
          set({ pushRejected: { repoPath: rejected.repoPath, branchName: result.branch ?? rejected.branchName, pushError: result.pushError } });
        }
        return;
      }
      const msg = result?.error || result?.pushError || t("Push failed");
      // 同上：对话框可能已被 repoChanged 清理，判空后再更新。
      if (get().pushRejected) {
        set({ pushRejected: { ...rejected, pushError: msg } });
      }
    } catch (err) {
      // rebase/merge 失败（如冲突）：关闭对话框，交给 RebaseBanner/
      // MergeBanner 与内联 commitError 承载。
      set({ pushRejected: null, commitError: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ pushResolveBusy: null });
    }
  },
  successFlash: null,
  showRepoSuccessFlash: (repoPath, ms = 3000) => {
    const target = repoPath ?? get().currentRepoPath;
    if (!target) return;
    const myToken = ++successFlashSeq;
    set({ successFlash: target });
    setTimeout(() => {
      if (successFlashSeq === myToken && useCommitStore.getState().successFlash) {
        useCommitStore.setState({ successFlash: null });
      }
    }, ms);
  },
  aiGenerating: false,
  aiCancelling: false,
  aiConfigured: false,
  aiApiUrl: "",
  aiModel: "",
  aiTimeout: 30,
  aiLanguage: {
    effective: "auto",
    workspaceOverride: null,
    globalDefault: "auto",
  },

  async setAiLanguage(language) {
    try {
      await bridge.request("setAiLanguage", { language });
      // host broadcasts aiConfigChanged → fetchAiConfig refreshes aiLanguage
    } catch (err) {
      console.error("setAiLanguage failed:", err);
    }
  },

  // ── Multi-repo actions ─────────────────────────────────────────────
  async switchRepo(path: string) {
    // Bump seq FIRST so every in-flight fetch for the old repo drops its
    // (possibly still-incoming) response. No optimistic currentRepoPath
    // update — the host broadcasts repoChanged, which the listener handles.
    set({ repoSeq: get().repoSeq + 1 });
    try {
      await bridge.request("switchRepo", { repoPath: path });
    } catch (err) {
      console.error("switchRepo failed:", err);
    }
    // host broadcasts repoChanged → listener mutates currentRepoPath + refetches.
  },

  async fetchRepos() {
    try {
      const result = (await bridge.request("getRepos")) as {
        repos?: RepoInfo[];
      };
      if (Array.isArray(result?.repos)) {
        set({ repos: result.repos });
      }
    } catch (err) {
      console.error("fetchRepos failed:", err);
    }
  },

  async initRepo() {
    // Ready handshake: webview creation timing is not guaranteed, so we must
    // NOT assume a default currentRepoPath. Query the host for the truth, then
    // kick off the first fetch against that repo.
    try {
      const current = (await bridge.request("getCurrentRepo")) as {
        repoPath: string | null;
      };
      const reposResult = (await bridge.request("getRepos")) as {
        repos?: RepoInfo[];
      };
      set({
        currentRepoPath: current?.repoPath ?? null,
        repos: Array.isArray(reposResult?.repos) ? reposResult.repos : [],
        repoSeq: get().repoSeq + 1,
        repoInitialized: true,
      });
    } catch (err) {
      console.error("initRepo failed:", err);
      // Mark initialized even on handshake failure so the UI doesn't hang on
      // the loading state — the empty-state card will surface the situation.
      set({ repoInitialized: true });
    }
    // Run the changes/stashes fetch and the badge fetch concurrently so badge
    // counts don't wait on the changes round-trip.
    await Promise.all([
      get().refresh(),
      get().fetchRepoStatuses(),
      get().fetchGitConfig(),
      get().fetchAiConfig(),
      get().loadCommitDraft(),
      get().fetchHasRemote(),
    ]);
  },

  async fetchRepoStatuses(repoPaths?: string[]) {
    // ★ Capture seq at issue time for the in-flight race guard (same rationale
    // as fetchChanges: a stale full-status response must not clobber a fresher
    // one that already settled).
    // repoPaths = 增量刷新:只重跑指定 repo 的子进程,返回条目 merge 进现有
    // map,未提及 repo 的徽章沿用旧值(切换/单 repo 变更不改变它们的状态)。
    // 省略 = 全量刷新(initRepo / reposChanged / 全局事件 / 批量操作弹窗)。
    const mySeq = get().repoSeq;
    try {
      const result = (await bridge.request(
        "getRepoStatuses",
        repoPaths?.length ? { repoPaths } : {},
      )) as {
        statuses?: RepoStatus[];
      };
      if (mySeq !== get().repoSeq) return;
      if (Array.isArray(result?.statuses)) {
        const map: Record<string, RepoStatus> = { ...get().repoStatuses };
        for (const s of result.statuses) map[s.repoPath] = s;
        set({ repoStatuses: map });
      }
    } catch (err) {
      console.error("fetchRepoStatuses failed:", err);
    }
  },

  async checkRemoteUpdates(repoPaths?: string[]) {
    // repoChecking 由 host 的 remoteCheckStateChanged 事件维护（含工具栏等
    // 其它入口），这里不再自行置位 —— 本地置位只覆盖本入口，且并发批次
    // 会互相提前清除。
    try {
      const result = (await bridge.request(
        "checkRemoteUpdates",
        repoPaths?.length ? { repoPaths } : {},
        // 多仓库并发 fetch 的耗时不可预估，默认 10s 必然误判超时。
        { timeout: 180_000 },
      )) as RepoFetchResult | null;
      // 结算双通道：本请求的响应 + reposFetched 事件。响应路径覆盖「本请求
      // 并入了别人正在跑的批次」（那批的结算事件在合并前就已发出）；两条
      // 路径写入同形数据，重复写入幂等。
      if (result?.success) {
        applyFetchResult(result);
      }
    } catch (err) {
      console.error("checkRemoteUpdates failed:", err);
    }
  },

  async fetchHasRemote() {
    // ★ Capture seq at issue time for the in-flight race guard: a slow
    // hasRemote response for repo A must not overwrite repo B's state after
    // a switch.
    const mySeq = get().repoSeq;
    try {
      const result = (await bridge.request("hasRemote", {
        repoPath: get().currentRepoPath,
      })) as { hasRemote?: boolean };
      if (mySeq !== get().repoSeq) return;
      set({ hasRemote: result?.hasRemote ?? true });
    } catch (err) {
      console.error("fetchHasRemote failed:", err);
      // 保持乐观 true：fetch 失败不误隐藏按钮，后端执行层门槛兜底。
    }
  },

  async fetchChanges(opts) {
    const silent = opts?.silent === true;
    // ★ Capture seq + repoPath at issue time for the in-flight race guard.
    const mySeq = get().repoSeq;
    const repoPath = get().currentRepoPath;
    if (!silent) set({ loading: true });
    try {
      const result = (await bridge.request(
        "getWorkingTreeChanges",
        {
          repoPath,
        },
        { timeout: opts?.timeoutMs },
      )) as WorkingTreeFile[];
      // ★ Race guard: a switch happened during the fetch → drop stale changes.
      if (mySeq !== get().repoSeq) return;
      if (Array.isArray(result)) {
        const newPaths = new Set(result.map((f) => `${f.path}:${f.staged}`));
        const { selectedFiles, changes } = get();
        if (changes.length === 0) {
          // First load — no auto-selection (user manually selects files)
          set({ changes: result, selectedFiles: new Set<string>() });
        } else {
          // Refresh — preserve user's selection state (only keep existing selections)
          const preserved = new Set<string>();
          for (const p of selectedFiles) {
            if (newPaths.has(p)) preserved.add(p);
          }
          set({ changes: result, selectedFiles: preserved });
        }
      }
    } catch (err) {
      console.error("fetchChanges failed:", err);
    } finally {
      // Anti-flicker lives in ProgressBar (rising-edge delay); no min-hold here.
      // ★ Only clear loading if we're still the active seq.
      if (!silent && mySeq === get().repoSeq) set({ loading: false });
    }
  },

  async fetchStashes() {
    // ★ Capture seq + repoPath at issue time for the in-flight race guard.
    const myRepoSeq = get().repoSeq;
    const repoPath = get().currentRepoPath;
    // ★ Independent monotonic seq: repoSeq only bumps on repo switch, so
    // same-repo concurrent fetches need their own guard — bump FIRST, then
    // only the holder of the latest seq may write `stashes`.
    const myStashSeq = get().stashSeq + 1;
    set({ stashSeq: myStashSeq });
    try {
      const result = await bridge.request<StashEntry[]>("getStashes", {
        repoPath,
      });
      // ★ Race guard: a switch happened during the fetch → drop stale stashes.
      if (myRepoSeq !== get().repoSeq) return;
      // ★ A newer fetchStashes superseded this one → drop this result.
      if (myStashSeq !== get().stashSeq) return;
      if (Array.isArray(result)) {
        set({ stashes: result });
      }
    } catch (err) {
      console.error("fetchStashes failed:", err);
    }
  },

  setCommitMessage(msg: string) {
    set({ commitMessage: msg });
    scheduleDraftSave(get().currentRepoPath, msg);
  },

  async loadCommitDraft() {
    const repoPath = get().currentRepoPath;
    if (!repoPath) return;
    const mySeq = get().repoSeq;
    try {
      const result = (await bridge.request("getCommitDraft", { repoPath })) as {
        message?: string;
      };
      if (mySeq !== get().repoSeq) return; // 期间 repo 已切换，丢弃过期结果
      // 直接 set，不走 setCommitMessage（刚从缓存读出，无需回写）
      set({ commitMessage: result?.message ?? "" });
    } catch {
      // ignore
    }
  },

  setAmend(amend: boolean) {
    set({ amend });
    if (amend) {
      // Load last commit message
      const startEpoch = get().commitEpoch;
      void (async () => {
        try {
          const result = (await bridge.request("getAmendMessage", {
            repoPath: get().currentRepoPath,
          })) as { message: string };
          // Drop if a commit cleared the message while this was in flight.
          if (get().commitEpoch !== startEpoch) return;
          if (result?.message) {
            get().setCommitMessage(result.message);
          }
        } catch {
          // ignore
        }
      })();
    }
  },

  toggleFileSelection(key: string) {
    const { selectedFiles } = get();
    const next = new Set(selectedFiles);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    set({ selectedFiles: next });
  },

  setFileKeys(keys: string[], selected: boolean) {
    const { selectedFiles } = get();
    const next = new Set(selectedFiles);
    for (const key of keys) {
      if (selected) {
        next.add(key);
      } else {
        next.delete(key);
      }
    }
    set({ selectedFiles: next });
  },

  selectAllFiles() {
    const { changes } = get();
    const allPaths = new Set(changes.map((f) => `${f.path}:${f.staged}`));
    set({ selectedFiles: allPaths });
  },

  deselectAllFiles() {
    set({ selectedFiles: new Set() });
  },

  highlightFile(key: string, mode: "single" | "toggle") {
    const { highlightedFiles } = get();
    if (mode === "single") {
      set({ highlightedFiles: new Set([key]) });
    } else {
      // toggle (Cmd+click)
      const next = new Set(highlightedFiles);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      set({ highlightedFiles: next });
    }
  },

  async stageFile(filePath: string) {
    try {
      await bridge.request("stageFile", {
        filePath,
        repoPath: get().currentRepoPath,
      });
      await get().fetchChanges();
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    }
  },

  async unstageFile(filePath: string) {
    try {
      await bridge.request("unstageFile", {
        filePath,
        repoPath: get().currentRepoPath,
      });
      await get().fetchChanges();
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    }
  },

  async stageAll() {
    // 计数口径：仅统计当前未暂存的文件（已暂存的再 stage 是 no-op，
    // 不该计入慢操作预判的影响规模）。
    if (
      !beginBulkOp(
        "stage",
        get().changes.filter((f) => !f.staged).length,
      )
    ) {
      return false;
    }
    try {
      await bridge.request(
        "stageAll",
        { repoPath: get().currentRepoPath },
        { timeout: BULK_GIT_TIMEOUT_MS },
      );
      await get().fetchChanges({ timeoutMs: BULK_GIT_TIMEOUT_MS });
      return true;
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      endBulkOp();
    }
  },

  async unstageAll() {
    // 同 stageAll：仅统计已暂存的文件（实际会被 reset 的数量）。
    if (
      !beginBulkOp(
        "unstage",
        get().changes.filter((f) => f.staged).length,
      )
    ) {
      return;
    }
    try {
      await bridge.request(
        "unstageAll",
        { repoPath: get().currentRepoPath },
        { timeout: BULK_GIT_TIMEOUT_MS },
      );
      await get().fetchChanges({ timeoutMs: BULK_GIT_TIMEOUT_MS });
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    } finally {
      endBulkOp();
    }
  },

  async stageFiles(filePaths: string[]) {
    if (filePaths.length === 0) return;
    if (!beginBulkOp("stage", filePaths.length)) return;
    try {
      await bridge.request(
        "stageFiles",
        {
          filePaths,
          repoPath: get().currentRepoPath,
        },
        { timeout: BULK_GIT_TIMEOUT_MS },
      );
      await get().fetchChanges({ timeoutMs: BULK_GIT_TIMEOUT_MS });
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    } finally {
      endBulkOp();
    }
  },

  async unstageFiles(filePaths: string[]) {
    if (filePaths.length === 0) return;
    if (!beginBulkOp("unstage", filePaths.length)) return;
    try {
      await bridge.request(
        "unstageFiles",
        {
          filePaths,
          repoPath: get().currentRepoPath,
        },
        { timeout: BULK_GIT_TIMEOUT_MS },
      );
      await get().fetchChanges({ timeoutMs: BULK_GIT_TIMEOUT_MS });
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    } finally {
      endBulkOp();
    }
  },

  async commit() {
    // 单槽位互斥：pendingCommitOpId 非空说明有一次提交在途（含 vscode 风格
    // 确认弹窗期间 loading 尚为 false 的窗口），并发进入会覆盖槽位，使首次
    // 提交的 commitLanded 关联失效、输入框不清空。
    if (get().pendingCommitOpId !== null) return false;
    const { commitMessage, amend, changes, selectedFiles } = get();
    if (!commitMessage.trim()) return false;

    // Get selected file paths (only unstaged ones need to be staged)
    const filesToStage = changes
      .filter((f) => !f.staged && selectedFiles.has(`${f.path}:${f.staged}`))
      .map((f) => f.path);

    const clientOpId = nextCommitOpId();
    try {
      set({
        loading: true,
        pendingCommitOpId: clientOpId,
        submittedCommitMessage: commitMessage,
      });
      // 对齐 commitAndPush 的 60s 超时：本地 commit 通常毫秒级，但 pre-commit
      // hook / 大 diff / 慢磁盘可能拖到数秒~十余秒。默认 10s 超时会在 commit
      // 实际已成功（后端仍在执行）时误判失败，导致输入框残留且无错误提示。
      await bridge.request(
        "commitChanges",
        {
          message: commitMessage,
          amend,
          filePaths: filesToStage,
          repoPath: get().currentRepoPath,
          clientOpId,
        },
        { timeout: 60_000 },
      );
      // commitLanded 通常已清空；事件丢失时此处兜底。
      await settleCommitMessageAfterCommit(clientOpId);
      return true;
    } catch (err) {
      console.error("commit failed:", err);
      // 超时兜底：commitChanges handler 先 stage（毫秒级）后 commit，能撑到
      // 60s 超时，commit 几乎必然已落地。与 commitAndPush 的超时分支一致。
      const isTimeout = err instanceof Error && err.name === "BridgeTimeout";
      if (isTimeout) {
        await settleCommitMessageAfterCommit(clientOpId);
      } else {
        // commit 未落地：只结束关联，保留输入框与草稿供重试。
        abandonCommitOp(clientOpId);
      }
      return false;
    } finally {
      set({ loading: false });
    }
  },

  async commitAndPush(force = false) {
    // 同 commit()：单槽位互斥，防并发调用覆盖 pendingCommitOpId。
    if (get().pendingCommitOpId !== null) return false;
    const { commitMessage, amend, changes, selectedFiles } = get();
    if (!commitMessage.trim()) return false;
    // 推送目标在请求发起时固化：推送期间切换仓库后，打勾仍落在
    // 原仓库 chip 上，且请求本身也不受切换影响。
    const pushRepoPath = get().currentRepoPath;
    // 清除上一次的内联错误，避免残留干扰本次结果。
    set({ commitError: null });

    const filesToStage = changes
      .filter((f) => !f.staged && selectedFiles.has(`${f.path}:${f.staged}`))
      .map((f) => f.path);

    const clientOpId = nextCommitOpId();
    try {
      set({
        loading: true,
        pendingCommitOpId: clientOpId,
        submittedCommitMessage: commitMessage,
      });
      const result = (await bridge.request(
        "commitAndPush",
        {
          message: commitMessage,
          amend,
          filePaths: filesToStage,
          repoPath: pushRepoPath,
          clientOpId,
          force,
        },
        // push 是网络操作，默认 10s 超时不够；放宽到 60s。
        { timeout: 60_000 },
      )) as {
        pushed?: boolean;
        pushError?: string;
        rejected?: boolean;
        branch?: string;
      };
      // The commit itself succeeded (the request resolved), so clear the
      // message and draft regardless of whether the push went through.
      // commitLanded 通常已在 push 前清空；事件丢失时此处兜底。
      await settleCommitMessageAfterCommit(clientOpId);
      // 推送被拒时 commit 已落地，不能回滚。
      if (result?.pushed) {
        // 与工具栏推送一致：按请求发起时固化的仓库 chip 短暂打勾，
        // 不再走 MessageBanner。
        get().showRepoSuccessFlash(pushRepoPath ?? undefined);
      } else if (result?.rejected) {
        // 远程有新提交需要 rebase/merge：在 commit 面板内弹出
        // Rebase/Merge 对话框（PushRejectedModal），不再转交 PushPanel。
        // repoPath 随状态固化，重试请求显式携带，避免后续仓库切换打错目标。
        set({
          pushRejected: {
            repoPath: get().currentRepoPath ?? undefined,
            branchName: result.branch ?? "",
            pushError: result.pushError,
          },
        });
      } else {
        const msg = result?.pushError || t("Push failed");
        set({ commitError: msg });
      }
      return true;
    } catch (err) {
      console.error("commitAndPush failed:", err);
      const msg = err instanceof Error ? err.message : String(err);
      // 超时兜底：后端 commitAndPush 先 commit（本地操作，毫秒级）后 push，
      // 一旦触发超时，commit 必然已成功（不可能在超时阈值内仍未完成本地
      // commit），故清空消息与草稿，避免提交已落地却残留输入框。
      // 用 err.name 而非 message 文本判定（翻译后 message 不含 "timed out"）。
      const isTimeout = err instanceof Error && err.name === "BridgeTimeout";
      if (isTimeout) {
        await settleCommitMessageAfterCommit(clientOpId);
      } else {
        // 请求在 commit 前失败（无 remote、stage 失败等）：保留输入框。
        abandonCommitOp(clientOpId);
      }
      set({ commitError: msg });
      return false;
    } finally {
      set({ loading: false });
    }
  },

  async rollbackFile(filePath: string, staged: boolean) {
    try {
      await bridge.request("rollbackFile", {
        filePath,
        staged,
        repoPath: get().currentRepoPath,
        confirmed: true,
      });
      await get().fetchChanges();
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    }
  },

  async showDiff(
    file: Pick<WorkingTreeFile, "path" | "staged" | "status" | "oldPath">,
  ) {
    // Conflicted paths are unmerged in the index (`git show :0:path` fails),
    // so a HEAD/index ↔ worktree diff collapses to empty vs conflict markers.
    // Route to the conflicts panel instead — same as the context-menu action.
    if (file.status === "conflicted") {
      try {
        await bridge.request("openConflictsPanel");
      } catch (err) {
        console.error("openConflictsPanel failed:", err);
        set({ commitError: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    try {
      const result = await bridge.request<{ status?: string }>(
        "showDiffForWorkingFile",
        {
          filePath: file.path,
          oldPath: file.oldPath,
          staged: file.staged,
          status: file.status,
          repoPath: get().currentRepoPath,
        },
      );
      // requireGit returns this as success:true data — must check explicitly.
      if (result?.status === "not_git_repo") {
        set({ commitError: t("No active repository.") });
      }
    } catch (err) {
      console.error("showDiff failed:", err);
      set({ commitError: err instanceof Error ? err.message : String(err) });
    }
  },

  async stashChanges(
    message?: string,
    filePaths?: string[],
    stagedOnly?: boolean,
  ) {
    // 慢操作预判：指定 filePaths 用其长度；全量贮藏用当前更改总数。
    const bulkCount =
      filePaths && filePaths.length > 0
        ? filePaths.length
        : get().changes.length;
    if (!beginBulkOp("stash", bulkCount)) return;
    try {
      set({ loading: true });
      await bridge.request(
        "stashChanges",
        {
          // 空消息传 undefined：由 extension 侧兜底英文 "Stashed changes"，
          // 不再把本地化默认文案写进 stash message。
          message: message?.trim() || undefined,
          filePaths,
          stagedOnly,
          repoPath: get().currentRepoPath,
        } satisfies StashChangesParams,
        { timeout: STASH_TIMEOUT_MS },
      );
      await get().fetchChanges({ timeoutMs: BULK_GIT_TIMEOUT_MS });
      await get().fetchStashes();
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ loading: false });
      endBulkOp();
    }
  },

  openStashPrompt(paths) {
    // 防御：上一个弹窗仍挂起时（正常流程不会发生 —— 所有入口 await 完才
    // 能再次触发）先按取消 settle，避免悬挂 Promise。
    stashPromptResolver?.(null);
    return new Promise((resolve) => {
      stashPromptResolver = resolve;
      set({ stashPrompt: { open: true, paths } });
    });
  },

  resolveStashPrompt(result, paths, stagedOnly) {
    const resolve = stashPromptResolver;
    stashPromptResolver = null;
    set({ stashPrompt: { open: false, paths: [] } });
    // 取消 = null（paths/stagedOnly 忽略）；确认 = 消息（空白归一
    // undefined，extension 侧兜底英文 "Stashed changes"）+ 最终结算的
    // paths（缺省归一 null 全量）+ stagedOnly（缺省归一 false）。
    resolve?.(
      result === null
        ? null
        : {
            message: result.trim() || undefined,
            paths: paths ?? null,
            stagedOnly: stagedOnly ?? false,
          },
    );
  },

  async unstashChanges(stashRef: string, drop = true) {
    // 无自然计数：按当前更改总数作慢操作粗略代理。
    if (!beginBulkOp("unstash", get().changes.length)) return;
    try {
      set({ stashLoading: true });
      const result = await bridge.request<{ success: boolean }>(
        "unstashChanges",
        {
          stashRef,
          drop,
          repoPath: get().currentRepoPath,
        } satisfies UnstashChangesParams,
        { timeout: STASH_TIMEOUT_MS },
      );
      // Host 对业务取消（如确认弹窗点取消）正常 resolve { success: false }
      // 而非 reject —— 取消时不得乐观移除、不得 refetch。
      if (result?.success === false) return;
      // 乐观移除（按 sha 定位，sha 稳定）仅限 drop=true（git stash pop，
      // 条目被删除）；drop=false 走 apply 保留条目，移除会导致先消失再闪回。
      if (drop) {
        set({ stashes: get().stashes.filter((s) => s.sha !== stashRef) });
      }
      await get().fetchChanges({ timeoutMs: BULK_GIT_TIMEOUT_MS });
      await get().fetchStashes();
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
      // apply/pop 冲突失败时 git 已改写工作区（部分文件可能已恢复），
      // 必须刷新两个列表，否则 Changes 显示的是失败前的假状态。
      void get().fetchChanges({ timeoutMs: BULK_GIT_TIMEOUT_MS });
      void get().fetchStashes();
    } finally {
      set({ stashLoading: false });
      endBulkOp();
    }
  },

  async deleteStash(stashRef: string) {
    try {
      set({ stashLoading: true });
      const result = await bridge.request<{ success: boolean }>("deleteStash", {
        stashRef,
        repoPath: get().currentRepoPath,
        confirmed: true,
      } satisfies DeleteStashParams);
      // 防御性判断：webview 恒带 confirmed:true，host 取消分支正常情况下
      // 不可达；若未来调用方未带 confirmed 被取消（success:false），中止而
      // 不做乐观移除、不 refetch，避免条目闪回/缺失。
      if (result?.success === false) return;
      set({ stashes: get().stashes.filter((s) => s.sha !== stashRef) });
      await get().fetchStashes();
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ stashLoading: false });
    }
  },

  async deleteStashes(stashRefs: string[]) {
    if (stashRefs.length === 0) return;
    try {
      set({ stashLoading: true });
      const result = await bridge.request<{ success: boolean }>(
        "deleteStashes",
        {
          stashRefs,
          repoPath: get().currentRepoPath,
        } satisfies DeleteStashesParams,
      );
      // 与 deleteStash / unstashChanges 同口径：host 对无效入参正常 resolve
      // { success: false } —— 此时中止，不做乐观移除、不 refetch。
      if (result?.success === false) return;
      const dropSet = new Set(stashRefs);
      set({ stashes: get().stashes.filter((s) => !dropSet.has(s.sha)) });
      await get().fetchStashes();
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
      // 批量删除部分失败时已执行部分不回滚，refetch 让列表对齐真实栈状态。
      void get().fetchStashes();
    } finally {
      set({ stashLoading: false });
    }
  },

  async unstashFile(
    stashRef: string,
    filePath: string,
    repoPath?: string | null,
    confirmed = true,
  ) {
    try {
      set({ stashLoading: true });
      await bridge.request("unstashFile", {
        stashRef,
        filePath,
        repoPath: repoPath ?? get().currentRepoPath,
        confirmed,
      } satisfies UnstashFileParams);
      // 单文件恢复不删除 stash 条目（条目仍存在），refetch 校准文件列表。
      await get().fetchChanges();
      await get().fetchStashes();
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ stashLoading: false });
    }
  },

  // ── webview 内确认弹窗驱动的危险动作 ──────────────────────────────
  // request* 只置弹窗状态；确认（confirmGitPrompt）才执行，取消即中止。
  requestRollbackFile(filePath, staged) {
    set({
      gitConfirm: {
        title: t("Rollback"),
        message: t('Rollback changes to "{0}"? This cannot be undone.', filePath),
        confirmLabel: t("Rollback"),
        run: () => {
          void get().rollbackFile(filePath, staged);
        },
      },
    });
  },

  requestRollbackFiles(items) {
    if (items.length === 0) return;
    set({
      gitConfirm: {
        title: t("Rollback"),
        message: t(
          "Rollback changes to {0} file(s)? This cannot be undone.",
          items.length,
        ),
        confirmLabel: t("Rollback"),
        run: () => {
          void get().rollbackFiles(items);
        },
      },
    });
  },

  requestDeleteFiles(filePaths) {
    if (filePaths.length === 0) return;
    set({
      gitConfirm: {
        title: t("Delete"),
        message:
          filePaths.length === 1
            ? t('Delete "{0}"? This cannot be undone.', filePaths[0])
            : t("Delete {0} files? This cannot be undone.", filePaths.length),
        confirmLabel: t("Delete"),
        run: () => {
          void get().deleteFiles(filePaths);
        },
      },
    });
  },

  requestDeleteStash(stashRef) {
    set({
      gitConfirm: {
        title: t("Delete"),
        message: t(
          'Delete stashed changes "{0}"? This cannot be undone.',
          stashRef.slice(0, 8),
        ),
        confirmLabel: t("Delete"),
        run: () => {
          void get().deleteStash(stashRef);
        },
      },
    });
  },

  async requestUnstashFile(stashRef, filePath, repoPath) {
    let dirty = false;
    let checkFailed = false;
    try {
      const result = (await bridge.request("hasUncommittedChanges", {
        filePath,
      })) as { dirty?: boolean };
      dirty = Boolean(result?.dirty);
    } catch (err) {
      // 预检失败不能按"已确认"绕过覆盖确认：不带 confirmed 发送，若文件
      // 确实有未提交改动，由 host 原生弹窗兜底确认，避免静默覆盖。
      checkFailed = true;
      console.error("hasUncommittedChanges failed:", err);
    }
    if (!dirty) {
      await get().unstashFile(stashRef, filePath, repoPath, !checkFailed);
      return;
    }
    // 预检期间用户可能已打开其他确认弹窗（本函数是唯一异步置位路径），
    // 已有弹窗时中止，避免覆盖成内容与用户预期不符的确认框。
    if (get().gitConfirm) return;
    set({
      gitConfirm: {
        title: t("Unstash This File"),
        message: t(
          'Unstashing will overwrite uncommitted changes to "{0}". Continue?',
          filePath,
        ),
        confirmLabel: t("Confirm"),
        run: () => {
          void get().unstashFile(stashRef, filePath, repoPath);
        },
      },
    });
  },

  confirmGitPrompt() {
    const prompt = get().gitConfirm;
    set({ gitConfirm: null });
    prompt?.run();
  },

  cancelGitPrompt() {
    set({ gitConfirm: null });
  },

  requestStageConfirm() {
    // 已有弹窗挂起时按取消结算（防覆盖，同 requestUnstashFile 语义）；
    // 正常流程不会发生 —— ensureStagedForVscode await 完才会再次触发。
    if (get().stageConfirm) return Promise.resolve(false);
    return new Promise((resolve) => {
      stageConfirmResolver = resolve;
      set({
        stageConfirm: {
          title: t("No Staged Changes"),
          message: t("There are no staged changes. Stage all changes and commit?"),
          confirmLabel: t("Stage All and Commit"),
        },
      });
    });
  },

  confirmStagePrompt() {
    const resolve = stageConfirmResolver;
    stageConfirmResolver = null;
    set({ stageConfirm: null });
    resolve?.(true);
  },

  cancelStagePrompt() {
    const resolve = stageConfirmResolver;
    stageConfirmResolver = null;
    set({ stageConfirm: null });
    resolve?.(false);
  },

  async deleteFiles(filePaths) {
    if (filePaths.length === 0) return;
    try {
      await bridge.request("deleteFiles", { filePaths, confirmed: true });
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    }
  },

  setActiveTab(tab: TabType) {
    set({ activeTab: tab });
    if (tab === "stash") {
      get().fetchStashes();
    }
  },

  toggleGroup(group: string) {
    const { expandedGroups } = get();
    const next = new Set(expandedGroups);
    if (next.has(group)) {
      next.delete(group);
    } else {
      next.add(group);
    }
    set({ expandedGroups: next });
  },

  toggleDir(group: string, dirPath: string) {
    const key = dirCollapseKey(group, dirPath);
    const { collapsedDirs } = get();
    const next = new Set(collapsedDirs);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    set({ collapsedDirs: next });
  },

  expandAllDirs() {
    set({ collapsedDirs: new Set() });
  },

  collapseAllDirs(allKeys: string[]) {
    set({ collapsedDirs: new Set(allKeys) });
  },

  toggleGroupByDirectory() {
    const next = !get().groupByDirectory;
    // When toggling to directory mode, reset collapsed state so DirectoryTree will collapse all on mount
    if (next) {
      set({ groupByDirectory: true, collapsedDirs: new Set() });
    } else {
      set({ groupByDirectory: false, collapsedDirs: new Set() });
    }
  },

  toggleShowUnversioned() {
    set({ showUnversioned: !get().showUnversioned });
  },

  async fetchGitConfig() {
    try {
      const result = (await bridge.request("getGitConfig")) as {
        commitListStyle?: "vscode" | "jetbrains";
        commitBadgeMode?: "total" | "current" | "off";
        skipPushConfirmation?: boolean;
      };
      const commitListStyle = result?.commitListStyle ?? "vscode";
      const commitBadgeMode = result?.commitBadgeMode ?? "current";
      const skipPushConfirmation = result?.skipPushConfirmation ?? true;
      set({ commitListStyle, commitBadgeMode, skipPushConfirmation });
    } catch (err) {
      console.error("fetchGitConfig failed:", err);
    }
  },

  async fetchAiConfig() {
    try {
      const result = (await bridge.request("getAiConfig")) as {
        configured: boolean;
        hasApiKey: boolean;
        apiUrl: string;
        model: string;
        timeout: number;
        language?: {
          effective?: string;
          workspaceOverride?: string | null;
          globalDefault?: string;
        };
      };
      const lang = result?.language;
      set({
        aiConfigured: result?.configured ?? false,
        aiApiUrl: result?.apiUrl ?? "",
        aiModel: result?.model ?? "",
        aiTimeout: result?.timeout ?? 30,
        aiLanguage: {
          effective: (lang?.effective as "auto") ?? "auto",
          workspaceOverride:
            (lang?.workspaceOverride as "auto" | "en" | "zh" | "follow-locale" | null) ??
            null,
          globalDefault: (lang?.globalDefault as "auto") ?? "auto",
        },
      });
    } catch (err) {
      console.error("fetchAiConfig failed:", err);
    }
  },

  async generateCommitMessage() {
    const mySeq = get().repoSeq;
    const startEpoch = get().commitEpoch;
    const { commitListStyle, selectedFiles, changes } = get();
    if (changes.length === 0) return;

    set({ aiGenerating: true });
    try {
      const filePaths = [...selectedFiles].map((key) => key.split(":")[0]);
      const uniquePaths = [...new Set(filePaths)];

      const result = (await bridge.request(
        "generateCommitMessage",
        { commitListStyle, selectedFiles: uniquePaths, repoPath: get().currentRepoPath },
        { timeout: (get().aiTimeout + 10) * 1000 },
      )) as { message?: string; source?: string; status?: string };

      if (mySeq !== get().repoSeq) return;
      // A commit landed while the AI request was in flight — the textarea was
      // cleared; do not re-fill it with the just-committed message.
      if (get().commitEpoch !== startEpoch) return;

      if (result?.status === "not_git_repo") {
        set({ commitError: t("No active repository.") });
        return;
      }

      if (result?.message) {
        get().setCommitMessage(result.message);
      }
    } catch (err) {
      if (mySeq !== get().repoSeq) return;
      // 用户主动取消 → 静默处理，不弹错误通知
      if (get().aiCancelling) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error("generateCommitMessage failed:", msg);

      // Categorize error and offer actionable guidance
      const isAuthError = /\b40[13]\b|unauthorized|invalid.*key/i.test(msg);
      const isConfigError = /\b404\b|model|not.?found|econnrefused|enotfound|fetch failed|timed out/i.test(msg);

      const openSettingsLabel = t("Open Settings");
      const setKeyLabel = t("Set API Key");
      const actions = isAuthError ? [setKeyLabel] : isConfigError ? [openSettingsLabel] : [];

      bridge.request(
        "showErrorNotification",
        { message: msg, actions },
        { timeout: 120_000 },
      ).then((res) => {
        const action = (res as { action?: string })?.action;
        if (action === openSettingsLabel) {
          bridge.request("openAiSettings").catch(() => {});
        } else if (action === setKeyLabel) {
          bridge.request("setAiApiKey", {}, { timeout: 120_000 }).catch(() => {});
        }
      }).catch(() => {});
    } finally {
      // Always clear aiGenerating — unlike fetchChanges, there's no automatic
      // re-trigger on repo switch, so a conditional clear would leave it stuck.
      set({ aiGenerating: false, aiCancelling: false });
    }
  },

  async cancelCommitMessage() {
    // 标记取消，generateCommitMessage 的 catch 据此跳过错误提示
    if (!get().aiGenerating) return;
    set({ aiCancelling: true });
    try {
      await bridge.request("cancelCommitMessageGeneration");
    } catch {
      // ignore — 即使取消请求失败，生成请求最终也会返回并清掉 aiGenerating
    }
  },

  async setCommitListStyle(style) {
    // Optimistic local update + persist to settings; backend broadcasts
    // gitConfigChanged which makes all webviews refetch.
    set({ commitListStyle: style });
    try {
      await bridge.request("setGitConfig", { commitListStyle: style });
    } catch (err) {
      console.error("setCommitListStyle failed:", err);
    }
  },

  async setCommitBadgeMode(mode) {
    // Optimistic local update + persist to settings; backend broadcasts
    // gitConfigChanged which makes all webviews refetch.
    set({ commitBadgeMode: mode });
    try {
      await bridge.request("setGitConfig", { commitBadgeMode: mode });
    } catch (err) {
      console.error("setCommitBadgeMode failed:", err);
    }
  },

  async rollbackFiles(items: { path: string; staged: boolean }[]) {
    if (!beginBulkOp("discard", items.length)) return;
    try {
      await bridge.request(
        "rollbackFiles",
        {
          items,
          repoPath: get().currentRepoPath,
          confirmed: true,
        },
        { timeout: BULK_GIT_TIMEOUT_MS },
      );
      await get().fetchChanges({ timeoutMs: BULK_GIT_TIMEOUT_MS });
    } catch (err) {
      set({ commitError: err instanceof Error ? err.message : String(err) });
    } finally {
      endBulkOp();
    }
  },

  async refresh() {
    // 注意：这里不再请求 refreshGitState —— 该请求会让 host 端 rescan 全部
    // workspace roots 并广播 gitStateChanged{scope:"all"}，又反过来触发所有
    // store 完整刷新一轮（一次 refresh = 两轮全量刷新的自激放大）。rescan
    // 语义已由 BranchSidebar 的显式 refreshGitState 请求与窗口聚焦广播覆盖，
    // refresh() 只做本地 changes + stashes 拉取。
    await Promise.all([get().fetchChanges(), get().fetchStashes()]);
  },
}));

// Listen for commit state changes + multi-repo events.
//
// repoChanged (oracle hard constraint #3): the host is the single source of
// truth for the active repo. On switch it broadcasts repoChanged; we bump seq
// (dropping every in-flight fetch for the old repo), clear ALL per-repo derived
// state (changes/selection/stashes/commit message — none of it is valid for the
// valid for the new repo), then refetch.
//
// gitStateChanged / commitStateChanged: the watcher tags gitStateChanged with
// the owning repoPath. We only refresh when the event is for the current repo
// (or carries no repoPath, e.g. the global { scope: "all" } broadcasts from
// command handlers).
// gitStateChanged/commitStateChanged 的 400ms 合并窗口（trailing debounce）。
// host 端一次 commit 操作会在短窗口内到达 2 个事件（命令 handler 的即时广播 +
// watcher 的 300ms 防抖广播），而每个事件都会独立触发一轮
// fetchRepoStatuses + fetchChanges/fetchStashes/fetchHasRemote 全量请求。
// 这里把短窗口内的事件合并为一次尾部执行（首个事件也延迟 400ms），用约
// 半秒的刷新延迟换取消除重复的整轮请求。其他事件分支保持即时处理。
let gitRefreshTimer: ReturnType<typeof setTimeout> | null = null;
// 窗口内累积的事件 repoPath 集合 + 是否出现过全局事件（无 repoPath）。
// 多仓库并发变更时（脚本同时在多个 repo 提交）任一事件属于当前 repo 即刷新；
// 只取最后一个 repoPath 会把先到的当前 repo 事件挤掉（last-wins 丢刷新）。
let pendingGitEventRepoPaths = new Set<string>();
let pendingGitEventIsGlobal = false;

/**
 * 落盘一轮 fetch 检查的结论（`reposFetched` 事件与 `checkRemoteUpdates`
 * 响应共用）：失败明细进 repoFetchFailures，检查时间进 repoLastCheckedAt。
 *
 * 失败表按仓库**逐条合并**而非整体替换：一次检查可能只覆盖部分仓库
 * （repoPaths 子集，如 refreshAllRepos 对新增仓库的补 fetch），未参与的仓库
 * 必须保留上一轮的失败标记——它们的 ahead/behind 依旧是旧值，标记不该消失。
 * 本批参与的仓库（fetched / skipped / failed 出现过的路径）才重置为最新结论。
 *
 * 徽章刷新不在这里做：每一批（含两段式的合并结论）都会广播全局
 * gitStateChanged，commit-store 的合并窗口到期后会跑一次全量
 * fetchRepoStatuses。这里再做增量等于把同一批 git status 跑两遍。
 *
 * 两条路径写入的值同形，重复调用幂等 —— 事件与响应可能都到达（本请求自己
 * 跑完整批），也可能只有其中之一（并入了别人正在跑的批次，此时事件已发过）。
 * repoChecking 不在这里改：它由 host 的 remoteCheckStateChanged 独占维护。
 */
function applyFetchResult(result: {
  fetched?: string[];
  skipped?: string[];
  failed?: { repoPath: string; name: string; error: string }[];
}): void {
  const failedList = result.failed ?? [];
  const failures: Record<string, string> = {
    ...useCommitStore.getState().repoFetchFailures,
  };
  // 本批参与过的仓库先清空旧结论，再按本批 failed 回填。
  for (const path of [
    ...(Array.isArray(result.fetched) ? result.fetched : []),
    ...(Array.isArray(result.skipped) ? result.skipped : []),
    ...failedList.map((f) => f.repoPath),
  ]) {
    if (path) delete failures[path];
  }
  for (const f of failedList) {
    if (f?.repoPath) failures[f.repoPath] = f.error;
  }
  useCommitStore.setState({
    repoFetchFailures: failures,
    repoLastCheckedAt: Date.now(),
  });
}

bridge.onEvent((event, data) => {
  // Host-driven tab switch (e.g. "new version" entry points elsewhere in
  // the extension). Only valid tab values are honored.
  if (event === "switchTab") {
    const { tab } = (data ?? {}) as { tab?: string };
    if (
      tab === "commit" ||
      tab === "stash" ||
      tab === "newVersion" ||
      tab === "release"
    ) {
      useCommitStore.getState().setActiveTab(tab);
    }
    return;
  }
  if (event === "gitConfigChanged") {
    useCommitStore.getState().fetchGitConfig();
    useCommitStore.getState().fetchAiConfig();
    return;
  }
  if (event === "aiConfigChanged") {
    useCommitStore.getState().fetchAiConfig();
    return;
  }
  // per-repo 刷新快照：整体替换本地集合（快照语义），即时处理，
  // 不进 400ms git 事件合并窗口。
  if (event === "reposRefreshing") {
    const { repoPaths } = (data ?? {}) as { repoPaths?: string[] };
    useCommitStore.setState({
      refreshingRepos: Array.isArray(repoPaths) ? repoPaths : [],
    });
    return;
  }
  // 一轮 fetch 检查的结算信号（不进 400ms 合并窗口，与 reposRefreshing 同级
  // 即时处理）：只负责落失败明细与检查时间；徽章刷新交给随后的
  // gitStateChanged（合并窗口到期后跑一次全量 fetchRepoStatuses）。
  if (event === "reposFetched") {
    applyFetchResult((data ?? {}) as RepoFetchResult);
    return;
  }
  // host 侧远端检查状态（覆盖弹窗与工具栏等所有入口）。即时处理，不进
  // 400ms 合并窗口：它只驱动「检查中」文案与动作按钮的可用性。
  if (event === "remoteCheckStateChanged") {
    const { checking } = (data ?? {}) as { checking?: boolean };
    useCommitStore.setState({ repoChecking: checking === true });
    return;
  }
  if (event === "reposChanged") {
    // The host rescanned the workspace and the repo SET changed (a repo was
    // initialized, cloned, or removed). Always refresh the list; only when the
    // ACTIVE repo also changed do we reload per-repo state — mirroring the
    // repoChanged path so a freshly-initialized repo loads its (empty) tree,
    // config, and draft.
    const { currentRepoPath, repos } = (data ?? {}) as {
      currentRepoPath?: string | null;
      repos?: RepoInfo[];
    };
    const state = useCommitStore.getState();
    if (Array.isArray(repos) && currentRepoPath === state.currentRepoPath) {
      // 纯重排信号：setRepoOrder 广播，当前仓库未变 → 本地按序 apply，
      // 跳过 fetchRepos / fetchRepoStatuses 全量刷新（含下方 else 路径的
      // badges 刷新）。
      useCommitStore.setState({ repos: applyRepoOrder(state.repos, repos) });
      return;
    }
    state.fetchRepos();
    if (currentRepoPath && currentRepoPath !== state.currentRepoPath) {
      flushDraftSave(state.currentRepoPath, state.commitMessage);
      useCommitStore.setState({
        repoSeq: state.repoSeq + 1,
        commitEpoch: state.commitEpoch + 1,
        currentRepoPath,
        changes: [],
        selectedFiles: new Set(),
        highlightedFiles: new Set(),
        stashes: [],
        commitMessage: "",
        amend: false,
        pendingCommitOpId: null,
        submittedCommitMessage: null,
        commitError: null,
        remoteError: null,
        successFlash: null,
      });
      useCommitStore.getState().refresh();
      useCommitStore.getState().fetchRepoStatuses();
      useCommitStore.getState().fetchGitConfig();
      useCommitStore.getState().fetchAiConfig();
      useCommitStore.getState().loadCommitDraft();
      useCommitStore.getState().fetchHasRemote();
    } else {
      // Active repo unchanged — a sibling repo appeared/disappeared. Just
      // refresh the chip badges so the new repo's status shows up.
      useCommitStore.getState().fetchRepoStatuses();
    }
    return;
  }
  if (event === "repoChanged") {
    const { repoPath } = (data ?? {}) as { repoPath?: string | null };
    const state = useCommitStore.getState();
    // 切换前立即落盘旧 repo 的草稿（含尚未到期的防抖写入），避免丢字。
    flushDraftSave(state.currentRepoPath, state.commitMessage);
    useCommitStore.setState({
      repoSeq: state.repoSeq + 1,
      commitEpoch: state.commitEpoch + 1,
      currentRepoPath: repoPath ?? state.currentRepoPath,
      changes: [],
      selectedFiles: new Set(),
      highlightedFiles: new Set(),
      stashes: [],
      commitMessage: "",
      amend: false,
      pendingCommitOpId: null,
      submittedCommitMessage: null,
      commitError: null,
      remoteError: null,
      // 推送被拒弹窗也是 per-repo 状态，切仓时一并清理；in-flight 的
      // resolvePushRejected 更新路径会先判空，不会被旧请求重新打开。
      pushRejected: null,
      successFlash: null,
    });
    useCommitStore.getState().fetchChanges();
    // Stash 列表也是 per-repo 状态（上面已整体清空），切换后同样要回填。
    useCommitStore.getState().fetchStashes();
    // Refresh badges for the new active repo only — switching doesn't change
    // any other repo's git state, so their badges stay valid. Full refresh is
    // reserved for initRepo / reposChanged / repoPath-less global events.
    useCommitStore.getState().fetchRepoStatuses(
      repoPath ? [repoPath] : undefined,
    );
    // 回填新 repo 的草稿（loadCommitDraft 内部有 seq 竞态保护）。
    useCommitStore.getState().loadCommitDraft();
    // 刷新 remote 状态（驱动"提交并推送"按钮显示/隐藏）。
    useCommitStore.getState().fetchHasRemote();
    return;
  }
  if (event === "commitLanded") {
    // host 在 git commit 成功后、push 之前广播。匹配本次 in-flight op 则立刻
    // 清空提交信息并刷新更改列表，与「列表因 gitStateChanged 变空」同帧，
    // 消除 commitAndPush 在 push 网络耗时期间的空窗。
    const { clientOpId } = (data ?? {}) as { clientOpId?: string };
    if (clientOpId) {
      void settleCommitMessageAfterCommit(clientOpId);
    }
    return;
  }
  if (event === "pushStateChanged") {
    // host 在 push 真正开始/结束时成对广播，驱动工具栏推送按钮的推送中
    // 状态（呼吸动画、禁用），覆盖本工具栏之外的推送入口（如「提交并推送」）。
    const { pushing } = (data ?? {}) as { pushing?: boolean };
    useCommitStore.setState({ pushing: pushing === true });
    return;
  }
  if (event === "commitStateChanged" || event === "gitStateChanged") {
    // 400ms 合并窗口：累积窗口内所有事件的 repo 归属并重置定时器，到期后
    // 统一执行一轮刷新（见上方 gitRefreshTimer 声明处的动机说明）。
    const { repoPath } = (data ?? {}) as { repoPath?: string };
    if (repoPath) {
      pendingGitEventRepoPaths.add(repoPath);
    } else {
      // 无 repoPath 的事件（全局命令广播）无条件刷新。
      pendingGitEventIsGlobal = true;
    }
    if (gitRefreshTimer !== null) {
      clearTimeout(gitRefreshTimer);
    }
    gitRefreshTimer = setTimeout(() => {
      gitRefreshTimer = null;
      const repoPaths = pendingGitEventRepoPaths;
      const isGlobal = pendingGitEventIsGlobal;
      // 消费后重置，下一窗口重新累积。
      pendingGitEventRepoPaths = new Set();
      pendingGitEventIsGlobal = false;
      // Badges show EVERY repo's status — but only the repos named in this
      // window's events actually changed; refreshing just those avoids ~4 git
      // subprocesses per untouched repo (the watcher already debounces 300ms).
      // Global (repoPath-less) events refresh everything.
      if (isGlobal || repoPaths.size === 0) {
        useCommitStore.getState().fetchRepoStatuses();
      } else {
        useCommitStore.getState().fetchRepoStatuses([...repoPaths]);
      }
      // Multi-repo filter: refresh changes/stashes when ANY pending event was
      // global or tagged with the current repo — sibling-repo events in the
      // same window must not cancel a current-repo refresh.
      const current = useCommitStore.getState().currentRepoPath;
      if (!isGlobal && (!current || !repoPaths.has(current))) {
        return;
      }
      // Silent: the event is an auto-refresh after a user-facing operation
      // (or a watcher tick). A visible fetch here re-flashes the progress bar
      // right after commit()/withProgress already cleared it.
      useCommitStore.getState().fetchChanges({ silent: true });
      useCommitStore.getState().fetchStashes();
      // 覆盖外部 `git remote add/remove`（修改 .git/config → watcher 广播
      // gitStateChanged），保持"提交并推送"按钮显示/隐藏与实际 remote 一致。
      useCommitStore.getState().fetchHasRemote();
    }, 400);
    return;
  }
});
