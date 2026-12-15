import * as vscode from "vscode";
import type { GitHandlerContext } from "../gitContext";
import { requireGit, withProgress } from "../gitContext";

/**
 * Commit / stage / reset / revert / tag handlers.
 *
 * Extracted from reference project extension.ts. Staging mutations broadcast
 * commitStateChanged; commit-class mutations broadcast gitStateChanged only
 * (commitStateChanged 的全部监听方都同时监听 gitStateChanged，成对广播是
 * 纯放大器，已合并为单次 gitStateChanged 广播).
 * dropCommit preserves its special validation prologue
 * (hash format + merge-commit rejection + 30s timeout) before entering
 * withProgress.
 */
export function registerCommitHandlers(ctx: GitHandlerContext): void {
  const { messageRouter } = ctx;

  messageRouter.handle(
    "stageFile",
    requireGit(ctx, async (gitService, params) => {
      await gitService.stageFile(params.filePath as string);
      messageRouter.broadcastEvent("commitStateChanged", {});
      return { success: true };
    }),
  );

  messageRouter.handle(
    "unstageFile",
    requireGit(ctx, async (gitService, params) => {
      await gitService.unstageFile(params.filePath as string);
      messageRouter.broadcastEvent("commitStateChanged", {});
      return { success: true };
    }),
  );

  messageRouter.handle(
    "stageAll",
    requireGit(ctx, async (gitService) => {
      await gitService.stageAll();
      messageRouter.broadcastEvent("commitStateChanged", {});
      return { success: true };
    }),
  );

  messageRouter.handle(
    "unstageAll",
    requireGit(ctx, async (gitService) => {
      await gitService.unstageAll();
      messageRouter.broadcastEvent("commitStateChanged", {});
      return { success: true };
    }),
  );

  messageRouter.handle(
    "stageFiles",
    requireGit(ctx, async (gitService, params) => {
      const filePaths = params.filePaths as string[];
      if (!filePaths || filePaths.length === 0) {
        return { success: false };
      }
      await gitService.stageFiles(filePaths);
      messageRouter.broadcastEvent("commitStateChanged", {});
      return { success: true };
    }),
  );

  messageRouter.handle(
    "unstageFiles",
    requireGit(ctx, async (gitService, params) => {
      const filePaths = params.filePaths as string[];
      if (!filePaths || filePaths.length === 0) {
        return { success: false };
      }
      await gitService.unstageFiles(filePaths);
      messageRouter.broadcastEvent("commitStateChanged", {});
      return { success: true };
    }),
  );

  messageRouter.handle(
    "commitChanges",
    requireGit(ctx, async (gitService, params) => {
      const message = params.message as string;
      const amend = params.amend as boolean | undefined;
      const filePaths = params.filePaths as string[] | undefined;
      const clientOpId = params.clientOpId as string | undefined;

      // Stage specified files if provided
      if (filePaths && filePaths.length > 0) {
        await gitService.stageFiles(filePaths);
      }

      await gitService.commit(message, amend ?? false);
      // commit 已落地：先通知发起方清空提交信息 + 刷列表，再走通用 git 状态。
      if (clientOpId) {
        messageRouter.broadcastEvent("commitLanded", { clientOpId });
      }
      // 监听方均同时订阅 gitStateChanged，成对广播合并为单次（见文件头注释）。
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  messageRouter.handle(
    "commitAndPush",
    requireGit(ctx, async (gitService, params) => {
      const message = params.message as string;
      const amend = params.amend as boolean | undefined;
      const filePaths = params.filePaths as string[] | undefined;
      const clientOpId = params.clientOpId as string | undefined;
      // 「提交并强制推送」下拉入口显式携带；amend 重写历史同样需要强推，
      // 故缺省回落 amend。
      const force = params.force as boolean | undefined;

      // 第二道门槛：无 remote 时友好拦截，避免 `git push` 抛出 ugly 错误。
      // 放在 stage/commit 之前确保零副作用；message 经 l10n 翻译后由前端
      // catch 写入 commitError 内联展示（按钮已被第一道门槛禁用，此处仅兜底）。
      if (!(await gitService.hasRemote())) {
        throw new Error(
          vscode.l10n.t(
            "This repository has no remote configured. Add a remote before pushing.",
          ),
        );
      }

      if (filePaths && filePaths.length > 0) {
        await gitService.stageFiles(filePaths);
      }

      return withProgress(ctx, async () => {
        // Commit first. A successful commit must persist (and refresh the
        // webview) even when the subsequent push is rejected, so broadcast
        // state changes here instead of after push.
        await gitService.commit(message, amend ?? false);
        // commit 已落地、push 尚未开始：先让 webview 清空提交信息并刷新
        // 更改列表，避免 push 网络耗时期间「列表先空、输入框还在」。
        if (clientOpId) {
          messageRouter.broadcastEvent("commitLanded", { clientOpId });
        }
        // 监听方均同时订阅 gitStateChanged，成对广播合并为单次（见文件头注释）。
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });

        const branch = await gitService.getCurrentBranch();
        if (!branch) {
          return { success: true, pushed: false };
        }
        // Push is run separately so a rejected push does not roll back the
        // commit success; the push error is surfaced via `pushError`.
        // 推送真正开始：通知工具栏推送按钮进入推送中状态。无 branch 的提前
        // return 在此之前，不会被误包。
        messageRouter.broadcastEvent("pushStateChanged", { pushing: true });
        try {
          await gitService.push(branch, force ?? (amend ?? false));
          return { success: true, pushed: true };
        } catch (pushErr) {
          const pushError =
            pushErr instanceof Error ? pushErr.message : String(pushErr);
          // 识别 "non-fast-forward / rejected" 类错误。skipPushConfirmation
          // 流程下没有 PushPanel 承载 rebase/merge 入口，故把该信号与分支名
          // 标记出来交给前端，前端据此在 commit 面板内弹出 Rebase/Merge
          // 对话框完成拉取整合与重试推送，不再转交 PushPanel。
          // 关键词集合参考 push/App.tsx 的 pushRejected 判定：前端使用
          // case-sensitive includes，本处加 /i 更宽容；git 实际输出为小写，
          // 行为等价。
          const rejected =
            /non-fast-forward|\[rejected\]|failed to push some refs/i.test(
              pushError,
            );
          return { success: true, pushed: false, pushError, rejected, branch };
        } finally {
          // 紧贴 push 调用结束（成功/被拒/异常）复位推送中状态。
          messageRouter.broadcastEvent("pushStateChanged", { pushing: false });
        }
      });
    }),
  );

  messageRouter.handle(
    "amendCommit",
    requireGit(ctx, async (gitService, params) => {
      const message = params.message as string;
      await gitService.commit(message, true);
      // 监听方均同时订阅 gitStateChanged，成对广播合并为单次（见文件头注释）。
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  messageRouter.handle(
    "checkoutCommit",
    requireGit(ctx, async (gitService, params) => {
      const hash = params.hash as string;
      await gitService.checkoutCommit(hash);
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  messageRouter.handle(
    "revertFileChanges",
    requireGit(ctx, async (gitService, params) => {
      const hash = params.hash as string;
      const filePath = params.filePath as string;
      const status = params.status as string | undefined;
      await gitService.checkoutFileFromParent(hash, filePath, status);
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  messageRouter.handle(
    "resetToCommit",
    requireGit(ctx, async (gitService, params) => {
      const hash = params.hash as string;
      const mode = params.mode as "soft" | "mixed" | "hard";
      return withProgress(ctx, async () => {
        await gitService.resetToCommit(hash, mode);
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
        return { success: true };
      });
    }),
  );

  messageRouter.handle(
    "revertCommit",
    requireGit(ctx, async (gitService, params) => {
      const hash = params.hash as string;
      return withProgress(ctx, async () => {
        await gitService.revertCommit(hash);
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
        return { success: true };
      });
    }),
  );

  messageRouter.handle(
    "dropCommit",
    requireGit(ctx, async (gitService, params) => {
      const hash = params.hash as string;

      // Validate hash format (40-char hex)
      // 校验失败必须 throw（而不是 return { success:false }），否则
      // MessageRouter 会包成 { success:true, data:{ success:false } }，
      // webview 端 CommitContextMenu.handleDropCommit 的 try-catch 拿不到。
      if (!hash || !/^[0-9a-f]{40}$/i.test(hash)) {
        throw new Error("Invalid commit hash");
      }

      // Check if merge commit (reject before emitting operationStart)
      const parents = await gitService.getCommitParents(hash);
      if (parents.length > 1) {
        throw new Error("Merge commits cannot be dropped");
      }

      // Proceed with progress and 30-second timeout
      return withProgress(ctx, async () => {
        const timeoutMs = 30_000;
        const dropPromise = gitService.dropCommit(hash);
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Operation timed out")), timeoutMs),
        );

        await Promise.race([dropPromise, timeoutPromise]);

        // 监听方均同时订阅 gitStateChanged，成对广播合并为单次（见文件头注释）。
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
        return { success: true };
      });
    }),
  );

  messageRouter.handle(
    "createTag",
    requireGit(ctx, async (gitService, params) => {
      const tagName = params.tagName as string;
      const hash = params.hash as string;
      const message = params.message as string | undefined;
      await gitService.createTag(tagName, hash, message);
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  messageRouter.handle(
    "deleteTag",
    requireGit(ctx, async (gitService, params) => {
      const tagName = params.tagName as string;
      await gitService.deleteTag(tagName);
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  // ── Unversioned → .gitignore ───────────────────────────────────────────
  messageRouter.handle(
    "addToGitignore",
    requireGit(ctx, async (gitService, params) => {
      const rawPaths = params.paths;
      const paths = Array.isArray(rawPaths)
        ? (rawPaths as unknown[]).filter((p): p is string => typeof p === "string" && p.length > 0)
        : typeof rawPaths === "string" && rawPaths
          ? [rawPaths]
          : [];
      if (paths.length === 0) {
        return {
          success: false,
          error: "No paths to ignore",
        };
      }
      const mode =
        params.mode === "folder" ? ("folder" as const) : ("file" as const);
      const result = await gitService.addToGitignore(paths, mode);
      // Status cache holds working-tree untracked list — must drop immediately
      // so the refresh after gitStateChanged does not re-show ignored files.
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      messageRouter.broadcastEvent("commitStateChanged", {});
      return { success: true, ...result };
    }),
  );

  messageRouter.handle(
    "openGitignore",
    requireGit(ctx, async (gitService) => {
      const gitignorePath = gitService.getGitignorePath();
      let created = false;
      try {
        await vscode.workspace.fs.stat(vscode.Uri.file(gitignorePath));
      } catch {
        // Create an empty file so the editor can open a real buffer.
        await vscode.workspace.fs.writeFile(
          vscode.Uri.file(gitignorePath),
          new Uint8Array(0),
        );
        created = true;
      }
      if (created) {
        // New untracked .gitignore won't trigger gitWatcher — drop caches and
        // notify so the commit panel picks it up immediately.
        gitService.invalidateCache();
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
        messageRouter.broadcastEvent("commitStateChanged", {});
      }
      await vscode.commands.executeCommand(
        "vscode.open",
        vscode.Uri.file(gitignorePath),
      );
      return { success: true, path: gitignorePath };
    }),
  );

  // ── Commit message draft (project-level, multi-repo) ───────────────────
  // 缓存在 workspaceState（项目级，跨重载持久化），按 repoPath 分键，支持多 repo。
  // 空 message 时删除该 repo 的键，避免堆积空草稿。
  //
  // 读写全部串行化：memento 没有事务，saveCommitDraft 是「读整张表 → 改 →
  // 整体回写」，两个并发写各自读到同一份旧快照时，后完成的那次会把先完成的
  // 那次整条抹掉。切仓库必然并发触发「落盘旧仓库草稿」与「回填新仓库草稿」，
  // 快速 A→B→A 就会把 A 刚存下的草稿清空。读请求同样排队，保证读到的是此前
  // 所有写入完成后的值，而不是尚未落盘的旧快照。
  const DRAFT_KEY = "gitAtlas.commitDrafts";
  let draftQueue: Promise<unknown> = Promise.resolve();

  const withDraftLock = <T>(task: () => Promise<T>): Promise<T> => {
    const run = draftQueue.then(task, task);
    // 队列自身吞掉异常：单次失败不能让后续读写全部短路。
    draftQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  messageRouter.handle("getCommitDraft", (params) =>
    withDraftLock(async () => {
      const repoPath = (params?.repoPath as string) ?? "";
      if (!repoPath) {
        return { message: "" };
      }
      const drafts = ctx.context.workspaceState.get<Record<string, string>>(DRAFT_KEY, {});
      return { message: drafts[repoPath] ?? "" };
    }),
  );

  messageRouter.handle("saveCommitDraft", (params) =>
    withDraftLock(async () => {
      const repoPath = (params?.repoPath as string) ?? "";
      if (!repoPath) {
        return { success: false };
      }
      const message = (params?.message as string) ?? "";
      const drafts = ctx.context.workspaceState.get<Record<string, string>>(DRAFT_KEY, {});
      if (message.trim() === "") {
        delete drafts[repoPath];
      } else {
        drafts[repoPath] = message;
      }
      await ctx.context.workspaceState.update(DRAFT_KEY, drafts);
      return { success: true };
    }),
  );
}
