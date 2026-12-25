import type { ExtensionContext } from "vscode";
import type { MessageRouter, CommandHandler } from "../messages/messageRouter";
import type { GitService } from "../git/gitService";
import type { RepoRegistry } from "../git/repoRegistry";
import type { DiffEditorManager } from "../webview/diffEditorManager";
import type { MergeEditorManager } from "../webview/mergeEditorManager";
import type { ConflictsManager } from "../webview/conflictsManager";
import type { PushPanel } from "../webview/pushPanel";
import type { RollbackPanel } from "../webview/rollbackPanel";

/**
 * 承载分支切换浮层的 webview 面板：提交面板（"commit"）或日志面板
 * （"log"，提交面板被禁用时的回落）。与 RepoSelector 的 host 约定一致。
 */
export type BranchSwitcherHost = "commit" | "log";

/**
 * Sentinel returned by handlers when no GitService is available for the
 * active workspace. Mirrors the reference project's NOT_GIT_REPO constant
 * so the webview-side contract remains unchanged.
 */
export const NOT_GIT_REPO = { status: "not_git_repo" as const, data: null };

/**
 * Shared context object passed into every git handler registration function.
 *
 * Replaces the closed-over locals that the reference project's `activate()`
 * function captured (messageRouter, gitService, diffManager, mergeManager,
 * conflictsManager, pushPanel, rollbackPanel, workspaceRoot). Keeping these
 * behind a single object lets handlers be extracted into independent modules
 * without recreating the closure graph.
 *
 * Multi-repo (phase A): the `registry` field owns every GitService / watcher
 * and tracks the currently-selected repo. `gitService` is kept as a getter
 * alias for `registry.getCurrent()` so pre-existing handlers that still read
 * `ctx.gitService` continue to work against whichever repo is active.
 */
export interface GitHandlerContext {
  messageRouter: MessageRouter;
  /**
   * Extension context. Exposed so handlers that need extension-root-relative
   * resources (e.g. the l10n bundle under `l10n/bundle.l10n.{locale}.json`)
   * can resolve them via `context.asAbsolutePath(...)` without re-deriving
   * the extension root from `__dirname`.
   */
  context: ExtensionContext;
  /** Multi-repo registry — single source of truth for services + current repo. */
  registry: RepoRegistry;
  /**
   * Convenience accessor for the currently-selected repo's GitService.
   * Equivalent to `registry.getCurrent()`. Implemented as a getter in
   * setupGit so it always reflects the live selection rather than a snapshot
   * taken at activation time. Existing handlers (getCherryPickState /
   * getRebaseState / refreshGitState / openPushPanel) read this directly and
   * therefore automatically follow repo switches.
   */
  readonly gitService: GitService | null;
  diffManager: DiffEditorManager | null;
  mergeManager: MergeEditorManager;
  conflictsManager: ConflictsManager;
  pushPanel: PushPanel;
  rollbackPanel: RollbackPanel;
  workspaceRoot: string | undefined;
  /**
   * Single-slot stash for a focus-commit request that arrived while the Git Log
   * webview wasn't mounted yet (the first blame-link click opens the panel, so
   * its focusCommit broadcast has no listener). The webview consumes + clears
   * this on initRepo. `{ hash: null }` when empty.
   */
  pendingFocus: { hash: string | null };
  /**
   * Single-slot stash for an "open the branch switcher" request issued while
   * the target webview may not be mounted yet (status-bar click). The webview
   * drains it via the consumePendingBranchSwitcher request when it mounts;
   * expired entries are dropped instead of answered.
   */
  pendingBranchSwitcher: {
    host: BranchSwitcherHost | null;
    repoPath: string | null;
    /** Unix ms; entries older than this are treated as already consumed. */
    expiresAt: number;
  };
}

/**
 * Wrap a git operation with operationStart/operationEnd events so the webview
 * can surface a progress indicator. Faithful port of the reference project's
 * withProgress helper (extension.ts lines 27-35), rerouted through ctx.
 */
export function withProgress<T>(
  ctx: GitHandlerContext,
  fn: () => Promise<T>,
): Promise<T> {
  ctx.messageRouter.broadcastEvent("operationStart", {});
  return fn().finally(() => {
    ctx.messageRouter.broadcastEvent("operationEnd", {});
  });
}

/** per-repo 刷新状态：repoPath -> 进行中的刷新操作计数。 */
const refreshingRepoCounts = new Map<string, number>();

/** 广播当前刷新中仓库的全量快照（reposRefreshing 事件，快照语义）。 */
function broadcastRefreshingRepos(ctx: GitHandlerContext): void {
  ctx.messageRouter.broadcastEvent("reposRefreshing", {
    repoPaths: [...refreshingRepoCounts.keys()],
  });
}

/**
 * 包装单仓库（或一批仓库）的刷新操作：进入时按引用计数标记 repoPaths
 * 为刷新中（并发操作互不清除对方的 loading），前后各广播一次快照，
 * 再执行 fn。
 */
export function withRepoRefreshing<T>(
  ctx: GitHandlerContext,
  repoPaths: string[],
  fn: () => Promise<T>,
): Promise<T> {
  for (const repoPath of repoPaths) {
    if (!repoPath) {
      continue;
    }
    refreshingRepoCounts.set(
      repoPath,
      (refreshingRepoCounts.get(repoPath) ?? 0) + 1,
    );
  }
  broadcastRefreshingRepos(ctx);
  return fn().finally(() => {
    for (const repoPath of repoPaths) {
      if (!repoPath) {
        continue;
      }
      const count = (refreshingRepoCounts.get(repoPath) ?? 0) - 1;
      if (count <= 0) {
        refreshingRepoCounts.delete(repoPath);
      } else {
        refreshingRepoCounts.set(repoPath, count);
      }
    }
    broadcastRefreshingRepos(ctx);
  });
}

/**
 * Higher-order helper that guards a handler against the "no active repo" case.
 *
 * Multi-repo aware: resolves the target GitService via the registry, either
 * from an explicit `params.repoPath` (normalized inside getService) or by
 * falling back to the currently-selected repo. Returns the NOT_GIT_REPO
 * sentinel when no service can be resolved.
 *
 * Startup ordering: setupGit fires registry.init() in the background so
 * webview providers can register before the first disk scan finishes. A
 * webview's first requests may therefore race the first scan — awaiting
 * `whenReady` here ensures requireGit-wrapped handlers resolve against the
 * fully-scanned registry instead of reading an empty one. Once init has
 * completed this await is a single resolved-microtask hop.
 *
 * Handlers that need a different fallback (e.g. getCherryPickState returns
 * { isCherryPicking: false }) should still be written by hand — and must add
 * the same `await ctx.registry.whenReady` prologue themselves.
 */
export function requireGit<T>(
  ctx: GitHandlerContext,
  handler: (
    gitService: GitService,
    params: Record<string, unknown>,
  ) => Promise<T>,
): CommandHandler {
  return async (params) => {
    await ctx.registry.whenReady;
    const svc = params?.repoPath
      ? ctx.registry.getService(params.repoPath as string)
      : ctx.registry.getCurrent();
    if (!svc) return NOT_GIT_REPO;
    return handler(svc, params);
  };
}
