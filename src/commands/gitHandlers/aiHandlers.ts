import * as vscode from "vscode";
import type { GitHandlerContext } from "../gitContext";
import { requireGit } from "../gitContext";
import { AiCommitService } from "../../ai/aiCommitService";
import { logger } from "../../utils/logger";
import { openExtensionSettings } from "../../utils/openSettings";

export function registerAiHandlers(ctx: GitHandlerContext): void {
  const { messageRouter, context } = ctx;
  const aiService = new AiCommitService(context);

  // 查询 AI 配置状态（不返回 key 明文）+ 语言分层信息
  messageRouter.handle("getAiConfig", async () => {
    const status = await aiService.getStatus();
    const cfg = vscode.workspace.getConfiguration("projectAtlas.ai");
    const inspected = cfg.inspect<string>("language");
    return {
      ...status,
      language: {
        // get() 自动合并 Workspace > User；与 getStatus 同源
        effective: cfg.get<string>("language", "auto"),
        workspaceOverride: inspected?.workspaceValue ?? null,
        globalDefault: inspected?.globalValue ?? "auto",
      },
    };
  });

  // 写项目级（Workspace）AI 语言；language=null 清除覆盖，回落全局默认
  messageRouter.handle("setAiLanguage", async (params) => {
    const language = params?.language as
      | "auto"
      | "en"
      | "zh"
      | "follow-locale"
      | null
      | undefined;
    if (
      language !== null &&
      language !== undefined &&
      !["auto", "en", "zh", "follow-locale"].includes(language)
    ) {
      throw new Error("Invalid language. Use auto/en/zh/follow-locale or null.");
    }
    const cfg = vscode.workspace.getConfiguration("projectAtlas.ai");
    await cfg.update(
      "language",
      language ?? undefined,
      vscode.ConfigurationTarget.Workspace,
    );
    // 同步广播（onDidChangeConfiguration 也会触发，这里保证时序确定）
    messageRouter.broadcastEvent("aiConfigChanged", {});
    return { success: true };
  });

  // 生成 commit message
  messageRouter.handle(
    "generateCommitMessage",
    requireGit(ctx, async (gitService, params) => {
      const commitListStyle = (params.commitListStyle as "vscode" | "jetbrains") ?? "vscode";
      const selectedFiles = (params.selectedFiles as string[]) ?? [];

      logger.section(
        `AI Commit generate (style=${commitListStyle}, selectedFiles=${selectedFiles.length})`,
      );
      const tTotal = Date.now();

      let t0 = Date.now();
      const cfg = await aiService.getConfig();
      logger.log(`[ai-commit]   getConfig: ${Date.now() - t0}ms`);
      if (!cfg) {
        logger.warn("[ai-commit]   aborted: AI not configured");
        throw new Error("AI is not configured. Set API URL, model, and API key first.");
      }

      t0 = Date.now();
      const diffContext = await aiService.collectDiff(
        gitService,
        commitListStyle,
        selectedFiles,
      );
      logger.log(
        `[ai-commit]   collectDiff: ${Date.now() - t0}ms (source=${diffContext.source}, diffChars=${diffContext.diff.length}, files=${diffContext.fileSummary.length})`,
      );

      if (!diffContext.diff.trim() && diffContext.fileSummary.length === 0) {
        logger.warn("[ai-commit]   aborted: no changes");
        throw new Error("No changes to generate a commit message from.");
      }

      t0 = Date.now();
      const message = await aiService.generateMessage(
        diffContext,
        gitService,
        cfg,
        gitService.cwd,
      );
      logger.log(`[ai-commit]   generateMessage: ${Date.now() - t0}ms`);
      logger.log(`[ai-commit] done: total=${Date.now() - tTotal}ms`);
      return { message, source: diffContext.source };
    }),
  );

  // 取消进行中的 AI 生成（中止 in-flight 的 fetch + 重试循环）。
  // repoPath 缺省取当前仓库：取消只作用于目标仓库，切换仓库后取消新仓库
  // 的生成不会误杀原仓库仍在进行的请求。
  messageRouter.handle("cancelCommitMessageGeneration", async (params) => {
    const repoPath =
      (params?.repoPath as string | undefined) ?? ctx.registry.getCurrentRepoPath() ?? "";
    aiService.cancelGeneration(repoPath);
    return { success: true };
  });

  // 通过 webview 触发 API Key 设置（命令委托）
  messageRouter.handle("setAiApiKey", async () => {
    await vscode.commands.executeCommand("git-atlas.setAiApiKey");
    return aiService.getStatus();
  });

  // 打开 AI 配置设置页（让用户填写 apiUrl / model）
  messageRouter.handle("openAiSettings", async () => {
    openExtensionSettings();
    return { success: true };
  });

  // 打开 Git Atlas 配置设置页
  messageRouter.handle("openGitSettings", async () => {
    openExtensionSettings();
    return { success: true };
  });
}
