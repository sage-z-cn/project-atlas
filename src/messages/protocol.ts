export interface RequestMessage {
  type: "request";
  id: string;
  // 宽化为 string：MessageRouter 是子系统通用的，project/task 的命令名不在
  // git 专属 CommandType union 内。Git 代码仍可传 CommandType（string 子集）。
  command: string;
  params: Record<string, unknown>;
}

export interface ResponseMessage {
  type: "response";
  id: string;
  success: boolean;
  data?: unknown;
  error?: {
    code: ErrorCode;
    message: string;
  };
}

export interface EventMessage {
  type: "event";
  // 宽化为 string：broadcastEvent 面向所有子系统，project/task 的事件名不在
  // git 专属 EventType union 内。Git 代码仍可传 EventType（string 子集）。
  event: string;
  data: unknown;
}

export type Message = RequestMessage | ResponseMessage | EventMessage;

export type CommandType =
  | "getLog"
  | "getGraphData"
  | "loadMoreLog"
  | "getBranches"
  | "getUserIdentity"
  | "getTags"
  | "getDiff"
  | "getFileContent"
  | "getCommitFiles"
  | "getStatus"
  | "openDiffEditor"
  | "openMergeEditor"
  | "getMergeState"
  | "getCherryPickState"
  | "getConflictFiles"
  | "getFileVersions"
  | "saveMergedContent"
  | "stageFile"
  | "unstageFile"
  | "stageAll"
  | "unstageAll"
  | "stageFiles"
  | "unstageFiles"
  | "acceptOurs"
  | "acceptTheirs"
  | "confirmCancelMerge"
  | "closeMergeEditor"
  | "openFile"
  | "openExternalUrl"
  | "showFileHistory"
  | "checkoutBranch"
  | "createBranch"
  | "deleteBranch"
  | "renameBranch"
  // 分支上游：setBranchUpstream 需同时给出 branchName（本地分支）与
  // remoteBranch（远程跟踪分支，如 origin/main）——选择在 webview 内的对话框
  // 完成，扩展侧直接执行。unsetBranchUpstream 取消本地分支跟踪。
  | "setBranchUpstream"
  | "unsetBranchUpstream"
  | "mergeBranch"
  | "rebaseBranch"
  | "checkoutAndRebase"
  | "pushBranch"
  | "pullBranch"
  | "pullRebase"
  | "pullMerge"
  | "fetchBranch"
  | "commitChanges"
  | "commitAndPush"
  | "amendCommit"
  | "rollbackFile"
  | "rollbackFiles"
  | "getWorkingTreeChanges"
  | "getStashes"
  | "stashChanges"
  | "unstashChanges"
  | "deleteStash"
  | "deleteStashes"
  | "showStashFileDiff"
  | "unstashFile"
  | "showDiffForWorkingFile"
  | "getAmendMessage"
  | "getCommitDraft"
  | "saveCommitDraft"
  | "deleteFiles"
  | "revealInSystemExplorer"
  | "revealInExplorer"
  | "openInTerminal"
  | "getRecentCommitMessages"
  | "refreshGitState"
  | "getRebaseState"
  | "rebaseAction"
  | "mergeAction"
  | "cherryPickAction"
  // 批量 cherry-pick：hashes 为提交哈希数组；服务端按时间旧→新排序后顺序应用，
  // 首个冲突/失败即停止。返回 { appliedHashes, total, failedHash?, conflicted?, error? }
  | "cherryPickRange"
  // 未版本路径写入仓库根 .gitignore（无则创建）。mode: file|folder（目录加尾斜杠）
  | "addToGitignore"
  | "openGitignore"
  | "openConflictsPanel"
  | "createBranchPrompt"
  | "fetchAll"
  | "toggleFavorite"
  | "navigateToHead"
  | "locateCommitInLog"
  | "consumePendingFocus"
  // 取回 host 暂存的「打开分支切换浮层」请求（状态栏点击时目标面板可能尚未
  // 挂载）。params.host 为 "commit" | "log"，仅匹配且未过期的面板取到
  // { repoPath }，其余（含重复取）得到 { repoPath: null }。
  | "consumePendingBranchSwitcher"
  | "toggleBranchGroupByDirectory"
  | "setSingleClickAction"
  | "toggleShowTags"
  | "getAheadCommits"
  | "getCommitRangeFiles"
  | "executePush"
  | "openPushPanel"
  | "getRemoteBranches"
  | "dropCommit"
  // 标签：createTag 传 { tagName, hash, message? }，message 非空则创建 annotated tag。
  | "createTag"
  | "closePushPanel"
  | "openRollbackPanel"
  | "executeRollback"
  | "closeRollbackPanel"
  | "getRepos"
  | "getCurrentRepo"
  | "switchRepo"
  | "getRepoStatuses"
  | "hasRemote"
  | "getRemotes"
  | "addRemote"
  | "removeRemote"
  | "setRemoteUrl"
  | "renameRemote"
  // 在工作区非 git 目录执行 `git init`，返回 { success, repoPath?, error? }。
  | "initializeRepository"
  // 手动深层扫描（工作区根向下最多 2 层子目录），返回 { success, found, total }。
  | "deepScanRepos"
  // 多仓库批量操作（作用于 registry 中所有仓库，而非仅当前仓库）：
  // checkRemoteUpdates 对 repoPaths（缺省全部）执行 git fetch 检查远端更新，
  // 返回 { fetched, skipped, failed }；refreshAllRepos 是它的「先重扫工作区」
  // 变体；pullAllRepos 串行 pull 所有含 remote 的仓库，返回 { pulled,
  // skipped, failed }；pushAllRepos 串行推送 repoPaths（缺省全部）的当前分支，
  // 返回 { pushed, skipped, failed }。
  // 注意：命令名刻意不叫 fetchRepos —— commit-store 里已有同名 action
  // （fetchRepos = 拉取仓库列表 getRepos），两者语义完全不同。
  | "checkRemoteUpdates"
  | "refreshAllRepos"
  | "pullAllRepos"
  | "pushAllRepos"
  // 多仓库列表显示顺序（RepoSelector 拖拽）。order 为 path 数组，持久化到
  // workspaceState `gitAtlas.repoOrder`；未列出的仓库按扫描顺序追加在末尾。
  | "setRepoOrder"
  | "getL10nBundle"
  | "getGitConfig"
  | "setGitConfig"
  | "getAiConfig"
  | "setAiLanguage"
  | "generateCommitMessage"
  | "cancelCommitMessageGeneration"
  | "setAiApiKey"
  | "openAiSettings"
  | "openGitSettings"
  // 新版本（New Version）— Git Atlas 新版本助手（commit 面板第三个 tab）
  | "getNewVersionContext"
  | "generateNewVersionChangelog"
  | "cancelNewVersionChangelogGeneration"
  | "createNewVersion"
  | "pushNewVersion"
  | "initNewVersionChangelog"
  | "updateNewVersionPrompt"
  | "setNewVersionLanguage"
  | "locateCommit"
  // 远程发布（Release）— GitHub/Gitee 远程 Release 发布（commit 面板第四个 tab）
  | "getRemoteReleaseTargets"
  | "createRelease"
  | "getChangelogEntryForTag"
  | "selectReleaseAttachments"
  | "promptGiteeToken";

export type EventType =
  | "gitStateChanged"
  | "mergeStateChanged"
  | "themeChanged"
  | "showFileHistory"
  | "operationStart"
  | "operationEnd"
  | "commitStateChanged"
  /**
   * commitChanges / commitAndPush 在 `git commit` 成功后、（若有）push 之前
   * 广播。webview 用 clientOpId 关联本次发起的请求，收到后立刻清空提交信息
   * 并刷新更改列表——避免「列表先空、输入框还在」的空窗（push 期间事件路径
   * 会先于 response 刷新列表）。外部 commit / amendCommit 不发此事件。
   */
  | "commitLanded"
  /**
   * push 真正开始与结束时成对广播，data 为 `{ pushing: boolean }`，
   * 供 commit 面板工具栏推送按钮展示推送中状态（复用 is-busy 呼吸动画）。
   */
  | "pushStateChanged"
  | "rollbackPanelInit"
  | "repoChanged"
  | "reposChanged"
  // per-repo 刷新中状态（快照语义）：data 为当前正在刷新的全部仓库路径
  // 集合 { repoPaths }，host 每次集合变化全量广播，webview 整体替换本地
  // 集合，RepoSelector 据此在各仓库 chip 上渲染独立 loading。
  | "reposRefreshing"
  // 一轮 git fetch（检查远端更新）结束的结算信号：data 为
  // { fetched, skipped, failed }（与 checkRemoteUpdates 响应同形）。与
  // reposRefreshing 的分工：后者只表达「谁在转圈」，本事件表达「这一轮查完
  // 了、结论是什么」，供同步弹窗记录失败明细与检查时间。
  | "reposFetched"
  // 远端检查（git fetch）进行中的统一信号：data 为 `{ checking: boolean }`。
  // 与 reposRefreshing 的区别是**只覆盖 fetch**——reposRefreshing 也会被
  // rollback 等操作置位，用它判断「检查中」会误锁无关按钮。计数由 host 维护
  // （并发批次不会互相提前清除），webview 直接当布尔用。
  | "remoteCheckStateChanged"
  // 手动深层扫描状态：data 为 `{ scanning: boolean, found?: number, total?: number }`，
  // 开始（scanning: true）与结束（scanning: false，带 found/total）成对广播，
  // webview 据此显示扫描动画，并在结束时按 found 决定是否提示未找到。
  | "repoScanStateChanged"
  | "gitConfigChanged"
  | "aiConfigChanged"
  | "focusCommit"
  // 打开分支切换浮层（状态栏点击）：data 为 { host: "commit" | "log",
  // repoPath }。广播面向所有 webview，只有 host 匹配的面板（commit 面板，
  // 或其被禁用时的日志面板）在 RepoSelector 上打开浮层。
  | "showBranchSwitcher"
  // commit 面板内部 tab 切换（git-atlas.newVersion 命令 → newVersion tab）
  | "switchTab"
  // 打开 commit 面板「同步仓库（拉取 / 推送）」勾选弹窗（view/title 命令）
  | "showSyncReposDialog"
  // Gitee token 写入/清除（release tab 内的 prompt 或命令面板命令）→
  // 已打开的 webview 据此刷新 release targets 的认证状态
  | "giteeTokenChanged";

export interface RemoteBranchGroup {
  remote: string;
  branches: string[];
}

export enum ErrorCode {
  GIT_NOT_FOUND = "GIT_NOT_FOUND",
  GIT_COMMAND_FAILED = "GIT_COMMAND_FAILED",
  NOT_A_GIT_REPO = "NOT_A_GIT_REPO",
  INVALID_REF = "INVALID_REF",
  FILE_NOT_FOUND = "FILE_NOT_FOUND",
  MERGE_CONFLICT = "MERGE_CONFLICT",
  UNKNOWN = "UNKNOWN",
}
