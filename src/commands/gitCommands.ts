import * as path from "node:path";
import * as vscode from "vscode";
import type { GitHandlerContext } from "./gitContext";
import {
  decodeGitAtlasPath,
  GIT_ATLAS_SCHEME,
} from "../webview/gitContentProvider";
import { getScmResourcePath } from "../utils/scmUtils";
import { toForwardSlash } from "../utils/pathUtils";
import { refreshAllReposImpl } from "./gitHandlers/repoHandlers";

/**
 * Register the 12 `git-atlas.*` commands declared in package.json.
 *
 * Extracted from reference project extension.ts (the `vscode.commands.
 * registerCommand` block inside activate). Command ids use the `git-atlas.*`
 * prefix declared in this project's package.json, and user-visible strings
 * are rebranded with the "Git Atlas:" prefix.
 *
 * The 5 `commitPanel.*` commands declared in the reference project's
 * package.json but never registered in extension.ts (dead code) are
 * intentionally NOT migrated here.
 *
 * Each registered Disposable is pushed onto context.subscriptions so VS Code
 * cleans them up on extension deactivation.
 */
export function registerGitCommands(
  context: vscode.ExtensionContext,
  ctx: GitHandlerContext,
): void {
  // whenReady: 下列命令读取 registry 派生状态（ctx.gitService /
  // getCurrentRepoPath / findRepoForPath，含 DiffEditorManager 内部的
  // getCurrent 调用）。setupGit 后台发起 registry.init，启动早期触发这些命令
  // （编辑器恢复、右键菜单、面板首次交互）时需等首次扫描完成再解析。
  // 纯导航/面板类命令（openGitLog / openCommitPanel / openConflicts 等）不
  // 碰 registry，无需兜底。

  // Shared pipeline for file and folder history. `git log -- <pathspec>`
  // accepts both a file path and a directory path (prefix match), so the
  // same resolve-repo → relative path → focus → broadcast flow covers both.
  const showPathHistory = async (uri?: vscode.Uri) => {
    // Folders only arrive via explorer context menus (uri always set);
    // files may also fall back to the active editor.
    const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!targetUri) return;
    // Resolve the OWNING repo from the path (not the currently-active
    // one) and switch to it, so git log runs against the right repo.
    await ctx.registry.whenReady;
    const repo = ctx.registry.findRepoForPath(targetUri.fsPath);
    if (!repo) return; // path lives outside every known repo
    if (repo.path !== ctx.registry.getCurrentRepoPath()) {
      await ctx.registry.setCurrent(repo.path); // broadcasts repoChanged
    }
    // git log -- <path> needs a path relative to the REPO root, not the
    // workspace root — they differ when the repo is a workspace subfolder.
    // Normalize to "/" to match git's POSIX-style paths downstream.
    // Empty string (repo root folder) is sent as-is; the webview treats
    // an empty file filter as "no path filter".
    const relativePath = toForwardSlash(
      path.relative(repo.path, targetUri.fsPath),
    );
    // Ensure the Git Log panel is visible before sending the event
    await vscode.commands.executeCommand("git-atlas.gitLog.focus");
    // Carry repoPath so the store can sync if the repoChanged fetch (from
    // setCurrent above) lands out of order with the file-filter fetch.
    ctx.messageRouter.broadcastEvent("showFileHistory", {
      file: relativePath,
      repoPath: repo.path,
    });
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("git-atlas.openPushPanel", async () => {
      await ctx.registry.whenReady;
      if (!ctx.gitService) return;
      const branch = await ctx.gitService.getCurrentBranch();
      if (branch) {
        const remote = await ctx.gitService.getDefaultRemote(branch);
        ctx.pushPanel.open(branch, remote);
      }
    }),
    vscode.commands.registerCommand(
      "git-atlas.openMergeEditor",
      (file?: string) => {
        ctx.mergeManager.openMergeEditor(file ?? "untitled");
      },
    ),
    vscode.commands.registerCommand(
      "git-atlas.openDiffEditor",
      async (commit?: string, filePath?: string) => {
        if (commit && filePath && ctx.diffManager) {
          await ctx.registry.whenReady;
          ctx.diffManager.openDiffEditor(commit, filePath);
        }
      },
    ),
    vscode.commands.registerCommand("git-atlas.nextDiff", async () => {
      if (ctx.diffManager) {
        const result = await ctx.diffManager.nextDiff();
        if (!result) {
          void vscode.window.showInformationMessage(
            "Git Atlas: No diff file list. Double-click a file in Changed Files first.",
          );
        }
      } else {
        void vscode.window.showInformationMessage("Git Atlas: No workspace open.");
      }
    }),
    vscode.commands.registerCommand("git-atlas.prevDiff", async () => {
      if (ctx.diffManager) {
        const result = await ctx.diffManager.prevDiff();
        if (!result) {
          void vscode.window.showInformationMessage(
            "Git Atlas: No diff file list. Double-click a file in Changed Files first.",
          );
        }
      } else {
        void vscode.window.showInformationMessage("Git Atlas: No workspace open.");
      }
    }),
    vscode.commands.registerCommand("git-atlas.openConflicts", () => {
      ctx.conflictsManager.openConflictsPanel();
    }),
    vscode.commands.registerCommand(
      "git-atlas.openMergeEditorFromSCM",
      (arg?: unknown) => {
        const filePath = getScmResourcePath(arg);
        if (!filePath) {
          void vscode.window.showWarningMessage(
            "Unable to locate conflict file from SCM item.",
          );
          return;
        }
        ctx.mergeManager.openMergeEditor(filePath);
      },
    ),
    vscode.commands.registerCommand(
      "git-atlas.showFileHistory",
      (uri?: vscode.Uri) => showPathHistory(uri),
    ),
    vscode.commands.registerCommand(
      "git-atlas.showFolderHistory",
      (uri?: vscode.Uri) => showPathHistory(uri),
    ),
    vscode.commands.registerCommand("git-atlas.openGitLog", async () => {
      // Reveal the bottom-panel Git Log view from the Commit panel toolbar.
      await vscode.commands.executeCommand("git-atlas.gitLog.focus");
    }),
    vscode.commands.registerCommand("git-atlas.openCommitPanel", async () => {
      // Reveal the activity-bar Commit panel from the Git Log toolbar.
      await vscode.commands.executeCommand("git-atlas.commitPanel.focus");
    }),
    vscode.commands.registerCommand("git-atlas.editSource", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const uri = editor.document.uri;
      const line = editor.selection.active.line;
      const character = editor.selection.active.character;

      await ctx.registry.whenReady;

      // Multi-repo: resolve the owning repo root — editSource is a plain
      // registerCommand (no bridge params), so use the currently-selected repo
      // and fall back to the legacy workspace root.
      const repoRoot = ctx.registry.getCurrentRepoPath() ?? ctx.workspaceRoot;

      // Resolve the actual workspace file path from diff URI
      // Format: git-atlas:/<relativePath>?ref=<commitHash>
      let filePath: string | undefined;

      if (uri.scheme === "file") {
        filePath = uri.fsPath;
      } else if (uri.scheme === GIT_ATLAS_SCHEME || uri.scheme === "git") {
        // Extract relative path from URI path (strip leading /).
        // uri.path 恒为百分号编码形式（Uri.parse 产物），须 decode 才能拿到
        // 原始路径 —— 与构造侧的 encodeGitAtlasPath 对称。
        const relativePath = decodeGitAtlasPath(
          uri.path.startsWith("/") ? uri.path.slice(1) : uri.path,
        );
        if (relativePath && repoRoot) {
          filePath = vscode.Uri.joinPath(
            vscode.Uri.file(repoRoot),
            relativePath,
          ).fsPath;
        }
      } else {
        // Other schemes (e.g. vscode builtin git) — try path
        const relativePath = uri.path.startsWith("/")
          ? uri.path.slice(1)
          : uri.path;
        if (relativePath && repoRoot) {
          filePath = vscode.Uri.joinPath(
            vscode.Uri.file(repoRoot),
            relativePath,
          ).fsPath;
        }
      }

      if (!filePath) return;

      // Check if file exists before opening
      const fileUri = vscode.Uri.file(filePath);
      try {
        await vscode.workspace.fs.stat(fileUri);
      } catch {
        void vscode.window.showWarningMessage(
          "Source file does not exist in the working directory.",
        );
        return;
      }

      const doc = await vscode.workspace.openTextDocument(fileUri);
      await vscode.window.showTextDocument(doc, {
        selection: new vscode.Range(line, character, line, character),
        preview: false,
      });
    }),
    vscode.commands.registerCommand(
      "git-atlas.locateCommit",
      async (hash?: string, repoPath?: string) => {
        if (!hash || typeof hash !== "string") return;
        await ctx.registry.whenReady;
        // Switch to the owning repo (the hover resolves it from the file's
        // path) so the log loads the history that contains this commit.
        if (repoPath && repoPath !== ctx.registry.getCurrentRepoPath()) {
          await ctx.registry.setCurrent(repoPath); // broadcasts repoChanged
        }
        // Stash BEFORE revealing the panel: the first click opens the panel
        // webview, which isn't mounted yet and can't receive the focusCommit
        // broadcast. The webview drains this on initRepo. Subsequent clicks
        // (webview already live) are handled directly by the broadcast below.
        ctx.pendingFocus.hash = hash;
        // Reveal the Git Log panel.
        await vscode.commands.executeCommand("git-atlas.gitLog.focus");
        // Tell the panel to scroll to + select the commit. The store clears
        // any active filter first and pages in more history if the commit sits
        // beyond the loaded window.
        ctx.messageRouter.broadcastEvent("focusCommit", { hash });
      },
    ),
    vscode.commands.registerCommand("git-atlas.newVersion", async () => {
      // 打开 commit 面板（复用 openCommitPanel 的 reveal 逻辑），再切到
      // newVersion tab。
      await vscode.commands.executeCommand("git-atlas.openCommitPanel");
      ctx.messageRouter.broadcastEvent("switchTab", { tab: "newVersion" });
      // 首次打开竞态：面板 webview 是异步挂载的，上面的广播可能落在 webview
      // 注册事件监听之前而被丢弃。locateCommit 的 pendingFocus 模式需要
      // webview 侧新增 consume 请求（契约变更，webview/ 禁改），故采用双发：
      // 300ms 后重播一次，此时 webview 已挂载（commitPanel 开了
      // retainContextWhenHidden，只有"从未打开过"的首次会丢广播；后续触发
      // 一定有存活监听者，且重复 switchTab 到同一 tab 是幂等的）。
      setTimeout(() => {
        ctx.messageRouter.broadcastEvent("switchTab", { tab: "newVersion" });
      }, 300);
    }),
    // ── Multi-repo view/title toolbar buttons (commitPanel) ──────────────
    // 复用 repoHandlers 中 webview 命令的核心实现，多仓库才显示（when 子句
    // 用 gitAtlas.multiRepo context，由 RepoRegistry.rescan 维护）。
    // 进度反馈由 fetchReposImpl 内广播的 reposRefreshing 事件驱动，
    // webview 在 RepoSelector 各仓库 chip 上显示旋转 loading。
    // 失败不再静默：批次结束后按 failed 汇总提示一次（单个仓库的网络 /
    // 认证错误仍写日志，但用户至少知道这一轮没查全）。
    vscode.commands.registerCommand("git-atlas.refreshAllRepos", async () => {
      const result = await refreshAllReposImpl(ctx);
      if (result.failed.length === 0) {
        return;
      }
      const names = result.failed.map((f) => f.name).join(", ");
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          "Failed to check {0} repository(ies): {1}",
          String(result.failed.length),
          names,
        ),
      );
    }),
    // 手动深层扫描：每个工作区根向下最多再扫 2 层目录（共 3 层路径），
    // 用于工作区根与直接子目录都没有 git 仓库的场景。扫描深度会持久化，
    // 后续重扫沿用；扫描中的动画由 RepoRegistry 广播的
    // repoScanStateChanged 驱动，这里额外用 SourceControl 进度条兜底反馈。
    vscode.commands.registerCommand("git-atlas.deepScanRepos", async () => {
      await ctx.registry.whenReady;
      const roots = (vscode.workspace.workspaceFolders ?? []).map(
        (f) => f.uri.fsPath,
      );
      if (roots.length === 0) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t("No workspace folder available"),
        );
        return;
      }
      try {
        const { found } = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.SourceControl,
            title: vscode.l10n.t(
              "Scanning deeper folders for Git repositories...",
            ),
          },
          () => ctx.registry.deepScanRepos(roots),
        );
        if (found === 0) {
          void vscode.window.showInformationMessage(
            vscode.l10n.t("No Git repository found in deeper folders."),
          );
        }
      } catch (err) {
        console.error("[Git Atlas] deepScanRepos:", err);
        const message = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(
          vscode.l10n.t("Failed to scan deeper folders: {0}", message),
        );
      }
    }),
    // 打开 commit 面板的「同步仓库（拉取 / 推送）」勾选弹窗。命令本身不执行
    // 网络操作，确认后由 webview 调用 pullAllRepos / pushAllRepos handler。
    vscode.commands.registerCommand("git-atlas.syncRepos", () => {
      ctx.messageRouter.broadcastEvent("showSyncReposDialog", {});
    }),
    // Toggle side-by-side ↔ unified (inline) for the built-in Diff Editor.
    // Covers diffs opened from VSCode SCM Changes and from the extension's
    // commit-panel Changes list — both land in the same `isInDiffEditor` surface.
    vscode.commands.registerCommand("git-atlas.toggleDiffView", async () => {
      const config = vscode.workspace.getConfiguration("diffEditor");
      const sideBySide = config.get<boolean>("renderSideBySide", true);
      await config.update(
        "renderSideBySide",
        !sideBySide,
        vscode.ConfigurationTarget.Global,
      );
    }),
  );
}
