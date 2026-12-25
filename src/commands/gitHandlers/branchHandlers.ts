import * as vscode from "vscode";
import type { GitHandlerContext } from "../gitContext";
import { requireGit, withProgress } from "../gitContext";

/**
 * Branch operation handlers (checkout / create / delete / rename / upstream).
 *
 * Mutation handlers broadcast gitStateChanged after the operation completes.
 * Long-running operations keep their withProgress wrapper so the webview can
 * show a progress indicator. Handlers run no native VSCode UI: anything that
 * needs the user's input (picking an upstream, naming a branch) is a webview
 * dialog, and the request arrives here fully specified.
 */
export function registerBranchHandlers(ctx: GitHandlerContext): void {
  const { messageRouter } = ctx;

  messageRouter.handle(
    "checkoutBranch",
    requireGit(ctx, async (gitService, params) => {
      const branchName = params.branchName as string;
      return withProgress(ctx, async () => {
        await gitService.checkout(branchName);
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
        return { success: true };
      });
    }),
  );

  messageRouter.handle(
    "createBranch",
    requireGit(ctx, async (gitService, params) => {
      const newBranchName = params.newBranchName as string;
      const startPoint = params.startPoint as string;
      const checkout = params.checkout as boolean | undefined;
      const force = params.force as boolean | undefined;
      await gitService.createBranch(newBranchName, startPoint, force ?? false);
      if (checkout) {
        await gitService.checkout(newBranchName);
      }
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  messageRouter.handle(
    "deleteBranch",
    requireGit(ctx, async (gitService, params) => {
      const branchName = params.branchName as string;
      const isRemote = params.isRemote as boolean;
      const force = params.force as boolean | undefined;
      if (isRemote) {
        await gitService.deleteRemoteBranch(branchName);
      } else {
        await gitService.deleteBranch(branchName, force ?? false);
      }
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  messageRouter.handle(
    "renameBranch",
    requireGit(ctx, async (gitService, params) => {
      const oldName = params.oldName as string;
      const newName = params.newName as string;
      await gitService.renameBranch(oldName, newName);
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  /**
   * Set upstream tracking. Both halves must be supplied by the webview — the
   * local branch and the remote-tracking branch (e.g. `origin/main`); the
   * picking happens in the webview's own dialog, so there is no QuickPick
   * here and an incomplete pair is simply rejected.
   */
  messageRouter.handle(
    "setBranchUpstream",
    requireGit(ctx, async (gitService, params) => {
      const branchName = params.branchName as string | undefined;
      const remoteBranch = params.remoteBranch as string | undefined;
      if (!branchName || !remoteBranch) {
        return {
          success: false,
          error: vscode.l10n.t("Branch name and remote branch are required"),
        };
      }
      return withProgress(ctx, async () => {
        await gitService.setUpstream(branchName, remoteBranch);
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
        void vscode.window.showInformationMessage(
          vscode.l10n.t("Branch '{0}' now tracks '{1}'", branchName, remoteBranch),
        );
        return {
          success: true,
          branchName,
          upstream: remoteBranch,
        };
      });
    }),
  );

  messageRouter.handle(
    "unsetBranchUpstream",
    requireGit(ctx, async (gitService, params) => {
      const branchName = params.branchName as string;
      if (!branchName) {
        return {
          success: false,
          error: vscode.l10n.t("Branch name is required"),
        };
      }
      return withProgress(ctx, async () => {
        await gitService.unsetUpstream(branchName);
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
        void vscode.window.showInformationMessage(
          vscode.l10n.t("Upstream unset for '{0}'", branchName),
        );
        return { success: true, branchName };
      });
    }),
  );

  messageRouter.handle(
    "createBranchFromCommit",
    requireGit(ctx, async (gitService, params) => {
      const branchName = params.branchName as string;
      const hash = params.hash as string;
      const checkout = params.checkout as boolean | undefined;
      const force = params.force as boolean | undefined;
      await gitService.createBranchFromCommit(branchName, hash, force ?? false);
      if (checkout) {
        await gitService.checkout(branchName);
      }
      messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
      return { success: true };
    }),
  );

  messageRouter.handle(
    "createBranchPrompt",
    requireGit(ctx, async (gitService, params) => {
      const name = params.branchName as string | undefined;
      const checkout = params.checkout as boolean | undefined;
      const force = params.force as boolean | undefined;
      if (!name) return { success: false };
      return withProgress(ctx, async () => {
        await gitService.createBranch(name, "HEAD", force ?? false);
        if (checkout) {
          await gitService.checkout(name);
        }
        messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
        return { success: true };
      });
    }),
  );
}
