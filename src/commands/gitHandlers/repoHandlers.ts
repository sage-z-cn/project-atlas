import * as vscode from "vscode";
import type { GitHandlerContext } from "../gitContext";
import { requireGit, withProgress, withRepoRefreshing } from "../gitContext";
import { initGitRepo } from "../../git/gitService";
import type { GitService } from "../../git/gitService";
import { normalizePath } from "../../git/repoPaths";
import type { RepoInfo } from "../../git/repoScanner";
import type { BranchInfo } from "../../git/types";

/**
 * Multi-repo management handlers: listing repos, querying the active repo,
 * and switching the active repo.
 *
 * These back the panel/commit repo switcher added in phase A. They are
 * intentionally thin wrappers over RepoRegistry so all normalization and
 * persistence logic stays centralized there.
 */
export function registerRepoHandlers(ctx: GitHandlerContext): void {
  const { messageRouter, registry } = ctx;

  // whenReady: 首批 initRepo/getRepos 请求可能与首次扫描竞态（setupGit 不 await
  // registry.init），手写 handler 需自行兜底，避免读到空仓库列表。
  messageRouter.handle("getRepos", async () => {
    await registry.whenReady;
    return { repos: registry.getRepoInfos() };
  });

  messageRouter.handle("setRepoOrder", async (params) => {
    await registry.whenReady;
    const order = Array.isArray(params?.order)
      ? (params.order as unknown[]).filter(
          (p): p is string => typeof p === "string" && p.length > 0,
        )
      : [];
    if (order.length === 0) {
      return { success: false, error: "Empty repo order" };
    }
    await registry.setRepoOrder(order);
    return { success: true, repos: registry.getRepoInfos() };
  });

  messageRouter.handle("getCurrentRepo", async () => {
    await registry.whenReady;
    return { repoPath: registry.getCurrentRepoPath() };
  });

  // 当前仓库是否配置了远程（`git remote` 非空）。用于在 UI 层禁用"提交并推送"
  // 按钮（第一道门槛），避免无 remote 时仍允许触发推送流程。
  messageRouter.handle(
    "hasRemote",
    requireGit(ctx, async (gitService) => {
      return { hasRemote: await gitService.hasRemote() };
    }),
  );

  messageRouter.handle("switchRepo", async (params) => {
    await registry.whenReady; // setCurrent 校验 services.has()，需首次扫描完成后再切换
    const repoPath = params?.repoPath as string | undefined;
    if (repoPath) {
      await registry.setCurrent(repoPath);
    }
    return { ok: true, repoPath: registry.getCurrentRepoPath() };
  });

  // 取回状态栏点击暂存的「打开分支切换浮层」请求：只有 host 匹配且未过期的
  // 那个面板能取到（取走即清空）；其余面板、重复取、过期都拿到 null。
  messageRouter.handle("consumePendingBranchSwitcher", async (params) => {
    const host = params?.host as string | undefined;
    const pending = ctx.pendingBranchSwitcher;
    if (
      !host ||
      pending.host !== host ||
      !pending.repoPath ||
      pending.expiresAt < Date.now()
    ) {
      return { repoPath: null };
    }
    const repoPath = pending.repoPath;
    ctx.pendingBranchSwitcher.host = null;
    ctx.pendingBranchSwitcher.repoPath = null;
    ctx.pendingBranchSwitcher.expiresAt = 0;
    return { repoPath };
  });

  // ── Per-repo status badges (RepoSelector ↑/↓/● counts) ───────────────
  // Fetches the ahead/behind/dirty counts for the requested repos so the chip
  // strip can render badges. Each repo is independently try/caught so a single
  // broken repo (no commits yet, git failure, detached HEAD) never aborts the
  // whole batch — it just reports null ahead/behind + dirty 0 for that repo.
  //
  // Two modes:
  //   • Full batch (no params) — every known repo. Used by initRepo handshake,
  //     reposChanged (a new repo needs its first badge), repoPath-less global
  //     events (pull/push-all, window focus) and the batch dialogs.
  //   • Incremental (params.repoPaths) — only the named repos. Switching the
  //     active repo or a watcher tick naming one repo doesn't change any other
  //     repo's git state, so their badges stay valid: refreshing all N repos
  //     would spawn ~4 git subprocesses per untouched repo for nothing.
  //
  // In-flight merge: panel and commit webviews issue identical requests within
  // the same event window; identical concurrent requests (same mode + repo
  // set) share one execution. The full batch additionally coalesces requests
  // arriving DURING a running batch into one re-run (requestedDuringFlight)
  // so every sharer ends up with post-change data. Deliberately NO TTL —
  // correctness relies on the watcher's invalidate-then-broadcast order; a
  // TTL would return stale values after the broadcast.
  type RepoStatusEntry = {
    repoPath: string;
    ahead: number | null;
    behind: number | null;
    dirty: number;
    branch: string | null;
    upstream: string | null;
    hasRemote: boolean;
  };
  const buildRepoStatus = async (
    info: RepoInfo,
  ): Promise<RepoStatusEntry> => {
    const svc = registry.getService(info.path);
    if (!svc) {
      return {
        repoPath: info.path,
        ahead: null,
        behind: null,
        dirty: 0,
        branch: null,
        upstream: null,
        hasRemote: false,
      };
    }
    try {
      const [branches, changes, hasRemote] = await Promise.all([
        // noCache: ahead/behind 徽章必须实时反映外部进程的提交。git 更
        // 新 refs 走 lockfile + 原子 rename,FS watcher 可能漏报,若读
        // 5s TTL 缓存会返回旧计数,故 getBranches 需 noCache 绕过。
        // getWorkingTreeChanges 自带 1.5s 短 TTL 缓存(statusCache),
        // 可吸收本批次的重复调用,无需绕过。结果仍写回缓存,其他调用
        // 方继续受益。
        svc.getBranches({ noCache: true }),
        svc.getWorkingTreeChanges(),
        svc.hasRemote(),
      ]);
      const branchList = branches ?? [];
      const current = branchList.find((b) => b.isCurrent);
      // ↑/↓ 徽章的对比基准：已配置的 upstream 优先；缺失时回退到同名远端
      // 分支（`git push` 的默认目标），否则 `git push` 没带 `-u` 的分支
      // 徽章会永久缺席。`upstream` 字段仍只表示已配置的跟踪分支——推送/
      // 拉取弹窗依赖它，因此不写入推断值。
      const hasUpstream = !!current?.upstream;
      const divergence = current
        ? await resolveAheadBehind(svc, current, branchList)
        : null;
      return {
        repoPath: info.path,
        ahead: divergence?.ahead ?? null,
        behind: divergence?.behind ?? null,
        // getWorkingTreeChanges runs `git status --porcelain -uall`, so
        // this already includes modified + staged + untracked files.
        dirty: changes.length,
        branch: current?.name ?? null,
        // 远程跟踪分支（如 origin/main）。无上游时为 null——但这不
        // 代表无 remote，也可能是从未推送的新建分支。
        upstream: hasUpstream ? (current?.upstream ?? null) : null,
        // 仓库是否配置了 remote（`git remote` 非空）。推送弹窗据此
        // 禁选无远程的行；无 upstream 的新建分支仍可选。
        hasRemote,
      };
    } catch {
      return {
        repoPath: info.path,
        ahead: null,
        behind: null,
        dirty: 0,
        branch: null,
        upstream: null,
        hasRemote: false,
      };
    }
  };
  const runBatch = async (): Promise<{ statuses: RepoStatusEntry[] }> => {
    await registry.whenReady;
    const statuses = await Promise.all(
      registry.getRepoInfos().map(buildRepoStatus),
    );
    return { statuses };
  };
  // 增量批次：只跑指定 repo（未知路径自然被 filter 掉）。
  const runBatchFor = async (
    repoPaths: string[],
  ): Promise<{ statuses: RepoStatusEntry[] }> => {
    await registry.whenReady;
    const wanted = new Set(repoPaths);
    const statuses = await Promise.all(
      registry
        .getRepoInfos()
        .filter((info) => wanted.has(info.path))
        .map(buildRepoStatus),
    );
    return { statuses };
  };

  // 全量批次的 in-flight 合并 + 批后补跑。
  let inFlight: Promise<unknown> | null = null;
  let requestedDuringFlight = false;
  // 增量批次的 in-flight 合并（key = 排序去重后的 repoPaths）。panel 与
  // commit 在 repoChanged 后会同时发相同的增量请求；单 repo 批次很快，
  // 无需全量那样的批后补跑 —— 迟到的变更会经由 watcher 广播再触发一轮。
  const incrementalInFlight = new Map<string, Promise<unknown>>();

  messageRouter.handle("getRepoStatuses", (params) => {
    const repoPaths = Array.isArray(params?.repoPaths)
      ? (params.repoPaths as unknown[]).filter(
          (p): p is string => typeof p === "string" && p.length > 0,
        )
      : [];
    if (repoPaths.length > 0) {
      const unique = [...new Set(repoPaths)].sort();
      const key = unique.join("\n");
      const existing = incrementalInFlight.get(key);
      if (existing) return existing;
      const promise = runBatchFor(unique).finally(() => {
        incrementalInFlight.delete(key);
      });
      incrementalInFlight.set(key, promise);
      return promise;
    }
    if (inFlight) {
      requestedDuringFlight = true;
      return inFlight;
    }
    inFlight = (async () => {
      let result = await runBatch();
      // 批执行期间有新请求到达（可能携带变更后状态）→ 补跑一轮，
      // 所有共享该 Promise 的调用方最终拿到最新一轮结果。
      while (requestedDuringFlight) {
        requestedDuringFlight = false;
        result = await runBatch();
      }
      return result;
    })();
    inFlight.finally(() => {
      inFlight = null;
    });
    return inFlight;
  });

  // 在工作区非 git 目录(或指定目录)执行 `git init`。
  // 目标目录此时还不是 git 仓库、没有 GitService 实例,因此调用独立的导出函数。
  // rescan 内部会在仓库列表变化时广播 reposChanged,前端据此刷新仓库选择器。
  messageRouter.handle("initializeRepository", async (params) => {
    const explicit =
      typeof params?.repoPath === "string" ? params.repoPath : undefined;
    const targetPath =
      explicit ??
      (vscode.workspace.workspaceFolders ?? [])[0]?.uri.fsPath ??
      ctx.workspaceRoot;
    if (!targetPath) {
      return { success: false as const, error: "No workspace folder available" };
    }
    try {
      await initGitRepo(targetPath);
      const roots = (vscode.workspace.workspaceFolders ?? []).map(
        (f) => f.uri.fsPath,
      );
      await ctx.registry.rescan(roots); // rescan 内部会在列表变化时广播 reposChanged
      return { success: true as const, repoPath: normalizePath(targetPath) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false as const, error: message };
    }
  });

  // 手动深层扫描：工作区根向下最多 2 层子目录（共 3 层路径）。
  // 首次触发即把扫描深度持久化到 workspaceState，后续 rescan 沿用该深度，
  // 避免深层发现的仓库在下次重扫时消失；扫描期间 registry 广播
  // repoScanStateChanged 供 webview 显示动画。
  messageRouter.handle("deepScanRepos", async () => {
    await registry.whenReady;
    const roots = (vscode.workspace.workspaceFolders ?? []).map(
      (f) => f.uri.fsPath,
    );
    if (roots.length === 0) {
      return { success: false as const, error: "No workspace folder available" };
    }
    try {
      const { found, total } = await registry.deepScanRepos(roots);
      return { success: true as const, found, total };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false as const, error: message };
    }
  });

  // ── Multi-repo batch operations (every repo, not just the active one) ──
  // 这些 handler 都是多仓库维度操作，requireGit 只解析"当前仓库"，不适用，
  // 直接基于 ctx.registry 手写（与 refreshGitState 同类，自行兜底竞态）。
  // 核心逻辑在 fetchReposImpl / refreshAllReposImpl / pullAllReposImpl 中，
  // 同时供 VSCode 命令层（gitCommands.ts 的 git-atlas.refreshAllRepos /
  // git-atlas.syncRepos，挂 commitPanel view/title 工具栏）复用。

  // 检查远端更新：对 repoPaths（缺省全部）执行真实 `git fetch`。
  // 同步弹窗打开时调用它，让 ahead/behind 反映远端真实状态，而不是上次
  // fetch 遗留的本地 remote-tracking ref。
  // 命令名与 commit-store 的 fetchRepos（拉取仓库列表）刻意区分。
  messageRouter.handle("checkRemoteUpdates", (params) => {
    const repoPaths = Array.isArray(params?.repoPaths)
      ? (params.repoPaths as unknown[]).filter(
          (p): p is string => typeof p === "string" && p.length > 0,
        )
      : undefined;
    const rescan = params?.rescan === true;
    return fetchReposImpl(ctx, repoPaths, { rescan });
  });

  // 多仓库版 refreshGitState：先对已知仓库 fetch（点击后立即可见进度），
  // 再 rescan 工作区根（识别外部 git init / 新增仓库），最后补一轮新增仓库。
  messageRouter.handle("refreshAllRepos", () => refreshAllReposImpl(ctx));

  // 逐仓库 pull 当前分支（--autostash），返回 { pulled, skipped, failed }。
  // repoPaths 缺省 = 全部；同步弹窗点击「拉取」后只拉选中仓库。
  messageRouter.handle("pullAllRepos", (params) => {
    const repoPaths = Array.isArray(params?.repoPaths)
      ? (params.repoPaths as string[]).filter((p) => typeof p === "string")
      : undefined;
    return pullAllReposImpl(ctx, repoPaths);
  });

  // 串行推送选中仓库（缺省 = 全部）的当前分支。view/title 命令只负责
  // 广播 showSyncReposDialog 打开 commit 面板勾选弹窗，实际推送由弹窗
  // 点击「推送」后经本 handler 执行。
  messageRouter.handle("pushAllRepos", (params) => {
    const repoPaths = Array.isArray(params?.repoPaths)
      ? (params.repoPaths as string[]).filter((p) => typeof p === "string")
      : undefined;
    return pushAllReposImpl(ctx, repoPaths);
  });
}

/**
 * Divergence counts behind the RepoSelector ↑/↓ badges.
 *
 * Configured upstream wins. Without one, fall back to the same-named
 * remote-tracking branch (`origin/<branch>`) — the ref `git push` targets by
 * default — so a branch pushed without `-u` still reports ↑n instead of a
 * permanently blank badge. Returns null when no comparison ref exists (branch
 * never pushed, no remote) or the refs share no history.
 */
async function resolveAheadBehind(
  svc: GitService,
  current: BranchInfo,
  branches: BranchInfo[],
): Promise<{ ahead: number; behind: number } | null> {
  if (current.upstream) {
    return { ahead: current.ahead ?? 0, behind: current.behind ?? 0 };
  }
  // detached HEAD 的伪分支名以 "(" 开头，没有同名远端分支可比较。
  if (!current.name || current.name.startsWith("(")) {
    return null;
  }
  const remotes = await svc.getRemotes();
  // origin 优先（无 upstream 且配置了多个远端时 `git push` 的默认目标），
  // 其余远端按配置顺序兜底。
  const ordered = [
    ...remotes.filter((r) => r.name === "origin"),
    ...remotes.filter((r) => r.name !== "origin"),
  ];
  for (const remote of ordered) {
    const ref = `${remote.name}/${current.name}`;
    if (!branches.some((b) => b.isRemote && b.name === ref)) {
      continue;
    }
    try {
      return await svc.getAheadBehind(current.name, ref);
    } catch {
      // 无共同祖先（unrelated histories）等情况：当作未知，隐藏徽章。
      return null;
    }
  }
  return null;
}

/** Per-repo failure entry returned by {@link fetchReposImpl}. */
export interface RepoFetchFailure {
  repoPath: string;
  name: string;
  error: string;
}

/** Result shape of {@link fetchReposImpl} (fetched/skipped hold repoPath). */
export interface RepoFetchResult {
  success: true;
  fetched: string[];
  /** 无 remote 的仓库 —— 无从 fetch，不是失败。 */
  skipped: string[];
  failed: RepoFetchFailure[];
}

// 单批同时进行的 git fetch 上限：fetch 纯读无锁冲突（只更新 remote-tracking
// ref，不碰工作区 / index），无需像 pullAllReposImpl 那样严格串行；限并发
// 是为防同远端限流与瞬间起大量 git 进程。
const FETCH_CONCURRENCY = 4;

// 在途 fetch 批次计数：>0 即「远端检查中」。用计数而非布尔，并发批次
// （弹窗自动检查 + 工具栏刷新）不会互相提前清除状态。每次 0↔非0 跨越广播
// remoteCheckStateChanged，webview 据此显示「检查中」并把在检查期间点击的
// 「拉取 / 推送 / 同步」排队到检查结束后执行——pull 内部会先 fetch，与并发
// fetch 撞在一起会争抢 refs/remotes/** 锁文件。队列本身也串行，双保险。
let activeFetchBatches = 0;

function beginFetchBatch(ctx: GitHandlerContext): void {
  activeFetchBatches += 1;
  if (activeFetchBatches === 1) {
    ctx.messageRouter.broadcastEvent("remoteCheckStateChanged", {
      checking: true,
    });
  }
}

function endFetchBatch(ctx: GitHandlerContext): void {
  activeFetchBatches = Math.max(0, activeFetchBatches - 1);
  if (activeFetchBatches === 0) {
    ctx.messageRouter.broadcastEvent("remoteCheckStateChanged", {
      checking: false,
    });
  }
}

// ── 批量操作的 in-flight 合并 ───────────────────────────────────────────────
// 键 = `<op>:<参与仓库集合>`（缺省 / 全量用 "*"）：同键的并发请求共享一个
// Promise，不同键（如全量检查 vs 新增仓库补 fetch）各自成批，不会互相拿到
// 对方的结论。按集合分键是必需的——若只用一个全局槽位，子集请求会拿到别批的
// 结果，前端把它当全量结论落盘（失败表被覆盖）。同样的分键思路见
// getRepoStatuses 的 incrementalInFlight。
// 用 Promise 而非布尔标志：重复触发（连点工具栏按钮 / 弹窗重开）能拿到本批
// 真实结论，而不是一个假的"已成功"空结果。
interface BatchGate {
  /**
   * 同键并发请求共享一个 Promise，且**跨键全局串行**：新批次排在上一批之后。
   *
   * 所有会写远端引用的操作（fetch / pull / push）共用同一个 gate 实例，因此
   * 彼此严格串行：`git pull` 内部先 fetch，`git push` 会更新 refs/remotes/**，
   * 与另一批撞在一起会争抢 refs/remotes/** 或 index 的锁文件。键不同不代表
   * 仓库集合不重叠（弹窗全量检查 vs 工具栏的新增仓库补 fetch 就重叠）。
   *
   * key 必须带操作前缀（见 {@link batchKey}）：共用 gate 意味着键在各操作间
   * 共享命名空间，不加前缀会让 `pull(A)` 直接拿到在途 `fetch(A)` 的 Promise。
   */
  joinSerial<R>(key: string, run: () => Promise<R>): Promise<R>;
}

function createBatchGate(): BatchGate {
  const inFlight = new Map<string, Promise<unknown>>();
  // 队尾：所有批次按登记顺序串行执行。
  let tail: Promise<unknown> = Promise.resolve();
  return {
    joinSerial<R>(key: string, run: () => Promise<R>): Promise<R> {
      const existing = inFlight.get(key);
      if (existing) {
        return existing as Promise<R>;
      }
      const started = tail.then(() => run());
      const tracked = started.finally(() => {
        inFlight.delete(key);
      });
      // 队尾吞掉异常，避免一次失败卡死后续所有批次；调用方仍拿到原始 rejection。
      tail = tracked.catch(() => undefined);
      inFlight.set(key, tracked);
      return tracked;
    },
  };
}

/**
 * 批量操作 in-flight 合并键：`<op>:<仓库集合>`。
 *
 * 集合部分是 repoPaths 排序去重后拼接，缺省（全部）用 "*"；op 前缀把四种入口
 * （fetch / pull / push / refreshAll）隔开，避免共用 gate 时互相命中对方的
 * 在途批次。
 */
function batchKey(op: "fetch" | "pull" | "push" | "refreshAll", repoPaths?: string[]): string {
  const scope =
    !repoPaths || repoPaths.length === 0
      ? "*"
      : [...new Set(repoPaths)].sort().join("\n");
  return `${op}:${scope}`;
}

/** fetch / pull / push 共用的串行队列（都写远端引用，不能并行）。 */
const remoteOpsGate = createBatchGate();

/**
 * 对 registry 中的仓库执行真实 `git fetch`，检查远端是否有新提交。
 *
 * 这是多仓库 fetch 的唯一实现：`checkRemoteUpdates` webview handler（同步弹窗
 * 打开时自动检查）、`refreshAllRepos` handler / `git-atlas.refreshAllRepos`
 * 命令（先重扫再 fetch）都走这里，只有一份网络逻辑、一份进度与一份失败上报。
 *
 * - `repoPaths` 缺省 = registry 中全部仓库；未知路径自然被忽略。
 * - `rescan` 为 true 时先重扫工作区根（识别外部 git init / 新增仓库）。
 * - 有界并发（上限 FETCH_CONCURRENCY），每个仓库经 withRepoRefreshing 广播
 *   reposRefreshing 快照，webview 在该仓库 chip 上显示独立 loading。
 * - 无 remote 的仓库进 `skipped`；单仓库失败（网络 / 认证 / ...）不中断批次，
 *   记入 `failed` 并写日志。
 * - 结束后失效全部缓存，广播 reposFetched（本批结论，供同步弹窗结算）与一次
 *   全局 gitStateChanged（徽章 / 面板刷新）；`broadcast: false` 的内部轮次两者
 *   都不发，由外层用合并后的结论统一广播一次。
 */
export async function fetchReposImpl(
  ctx: GitHandlerContext,
  repoPaths?: string[],
  opts?: { rescan?: boolean; broadcast?: boolean },
): Promise<RepoFetchResult> {
  // 内部轮次（broadcast: false，由 refreshAllRepos 两段式调用）直接执行：
  // 它已经在 remoteOpsGate 内串行，再走一次 joinSerial 会排到自己的队尾后面
  // —— 自等待死锁。同时内部轮次也不需要与其它请求合并（外层已合并）。
  if (opts?.broadcast === false) {
    return runFetchBatch(ctx, repoPaths, opts);
  }
  // 走共用的串行队列：fetch 虽然不碰 index，但同一仓库的并发 fetch 会争抢
  // refs/remotes/** 的锁文件；两组集合是否重叠在键层面看不出来（弹窗全量检查
  // vs 工具栏刷新的新增仓库补 fetch 就重叠）。
  return remoteOpsGate.joinSerial(batchKey("fetch", repoPaths), () =>
    runFetchBatch(ctx, repoPaths, opts),
  );
}

/** {@link fetchReposImpl} 的实际执行体（已由外层做 in-flight 合并）。 */
async function runFetchBatch(
  ctx: GitHandlerContext,
  repoPaths: string[] | undefined,
  opts: { rescan?: boolean; broadcast?: boolean } | undefined,
): Promise<RepoFetchResult> {
  beginFetchBatch(ctx);
  try {
    return await doFetchBatch(ctx, repoPaths, opts);
  } finally {
    endFetchBatch(ctx);
  }
}

/** {@link runFetchBatch} 的实体（已由外层维护远端检查中状态）。 */
async function doFetchBatch(
  ctx: GitHandlerContext,
  repoPaths: string[] | undefined,
  opts: { rescan?: boolean; broadcast?: boolean } | undefined,
): Promise<RepoFetchResult> {
  const { registry, messageRouter } = ctx;
  await registry.whenReady; // 手写 handler 自行兜底首批请求竞态
  if (opts?.rescan) {
    const roots = (vscode.workspace.workspaceFolders ?? []).map(
      (f) => f.uri.fsPath,
    );
    await registry.rescan(roots); // 识别外部 git init / 新增仓库
  }
  const filter = repoPaths ? new Set(repoPaths) : null;
  const nameByPath = new Map(
    registry.getRepoInfos().map((info) => [info.path, info.name] as const),
  );
  const repos = registry
    .getAll()
    .filter((svc) => !filter || filter.has(svc.cwd));
  const fetched: string[] = [];
  const skipped: string[] = [];
  const failed: RepoFetchFailure[] = [];
  // worker 抢占式领取任务：同时最多 FETCH_CONCURRENCY 个仓库在 fetch，
  // 每个仓库 fetch 期间其 chip 独立旋转 loading。
  let next = 0;
  const fetchWorker = async (): Promise<void> => {
    while (next < repos.length) {
      const svc = repos[next++];
      try {
        if (!(await svc.hasRemote())) {
          skipped.push(svc.cwd);
          continue;
        }
        await withRepoRefreshing(ctx, [svc.cwd], () => svc.fetch());
        fetched.push(svc.cwd);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        failed.push({
          repoPath: svc.cwd,
          name: nameByPath.get(svc.cwd) ?? svc.cwd,
          error,
        });
        console.error(
          `[Git Atlas] checkRemoteUpdates: fetch failed for ${svc.cwd}:`,
          error,
        );
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(FETCH_CONCURRENCY, repos.length) }, () =>
      fetchWorker(),
    ),
  );
  for (const svc of registry.getAll()) {
    svc.invalidateCache();
  }
  const result: RepoFetchResult = { success: true, fetched, skipped, failed };
  // broadcast: false —— 内部轮次（refreshAllRepos 的两段式 fetch）不广播结算
  // 事件，由外层用合并后的结论统一广播一次，避免弹窗收到两轮半成品结果。
  // gitStateChanged 同理：全局事件会让 commit-store 的合并窗口再跑一次全量
  // fetchRepoStatuses，两段式里发两次等于白跑一遍。
  if (opts?.broadcast !== false) {
    messageRouter.broadcastEvent("reposFetched", result);
    messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
  }
  return result;
}

/**
 * 多仓库「刷新全部仓库」：先对已知仓库 fetch（点击后立即可见进度），再
 * rescan 工作区根，最后补一轮本批新发现的仓库（它们的 remote-tracking ref
 * 还从未 fetch 过，behind 恒为旧值/空）。
 *
 * 顺序刻意与旧实现相反：旧实现先 `rescan` 再统一 fetch，大工作区里扫盘
 * （深层扫描持久化后可达 3 层）会阻塞全部网络进度。fetch 与 rescan 之间
 * 无数据依赖，拆开只为让首帧反馈更早。
 *
 * 连点工具栏按钮时共享同一批（同一 gate 键），不会重复扫盘 / 重复 fetch /
 * 重复弹失败提示。
 */
export async function refreshAllReposImpl(
  ctx: GitHandlerContext,
): Promise<RepoFetchResult> {
  return remoteOpsGate.joinSerial(batchKey("refreshAll"), async () => {
    // 两段式内部会各自 begin/end fetch 批次；外层再包一层，避免阶段切换时
    // 计数归零导致「检查中」闪烁一次。
    beginFetchBatch(ctx);
    try {
      return await runRefreshAllBatch(ctx);
    } finally {
      endFetchBatch(ctx);
    }
  });
}

/** {@link refreshAllReposImpl} 的实际执行体（已由外层做 in-flight 合并）。 */
async function runRefreshAllBatch(
  ctx: GitHandlerContext,
): Promise<RepoFetchResult> {
  const { registry, messageRouter } = ctx;
  await registry.whenReady;
  const before = new Set(registry.getRepoInfos().map((info) => info.path));
  // 两段式 fetch 都不自行广播，末尾用合并结果统一广播一次。
  const first = await fetchReposImpl(ctx, undefined, {
    rescan: false,
    broadcast: false,
  });
  const roots = (vscode.workspace.workspaceFolders ?? []).map(
    (f) => f.uri.fsPath,
  );
  await registry.rescan(roots);
  const added = registry
    .getRepoInfos()
    .map((info) => info.path)
    .filter((path) => !before.has(path));
  const second =
    added.length === 0
      ? null
      : await fetchReposImpl(ctx, added, { rescan: false, broadcast: false });
  const result: RepoFetchResult = second
    ? {
        success: true,
        fetched: [...first.fetched, ...second.fetched],
        skipped: [...first.skipped, ...second.skipped],
        failed: [...first.failed, ...second.failed],
      }
    : first;
  messageRouter.broadcastEvent("reposFetched", result);
  messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
  return result;
}

/** Per-repo failure entry returned by {@link pullAllReposImpl}. */
export interface PullAllReposFailure {
  repoPath: string;
  name: string;
  error: string;
}

/** Result shape of {@link pullAllReposImpl} (pulled/skipped hold repoPath). */
export interface PullAllReposResult {
  success: true;
  pulled: string[];
  skipped: string[];
  failed: PullAllReposFailure[];
}

/**
 * Core implementation of the multi-repo "pull all" operation, shared by the
 * `pullAllRepos` webview handler and the `git-atlas.syncRepos` view/title
 * dialog. Pulls the current branch (--autostash) of every repo, strictly
 * serially: concurrent pulls would spawn a batch of git processes at once,
 * contend for the network / trip remote rate limits, and make it harder to
 * attribute failures to a single repo.
 *
 * Repos without a remote, or whose current branch has no upstream yet
 * (freshly created branch never pushed, detached HEAD), are recorded in
 * `skipped`; a single repo failure (network / conflict / auth / ...) never
 * aborts the batch — it is recorded in `failed`. Afterwards every repo's
 * cache is invalidated and one global gitStateChanged is broadcast so all
 * webview views refresh.
 */
// 进行中的批量 pull：同键（参与仓库集合）的并发请求共享同一个 Promise，
// 连点工具栏按钮不会对同一仓库并发 git pull 争抢 index.lock，且调用方拿到
// 的是本批真实结论（而不是一个假的空成功结果）。
// 走共用的串行队列：git pull 内部先 fetch，与在途 fetch / push 撞在一起会
// 争抢 refs/remotes/** 与 index 的锁文件。
export async function pullAllReposImpl(
  ctx: GitHandlerContext,
  repoPaths?: string[],
): Promise<PullAllReposResult> {
  return remoteOpsGate.joinSerial(batchKey("pull", repoPaths), () =>
    runPullBatch(ctx, repoPaths),
  );
}

/** {@link pullAllReposImpl} 的实际执行体（已由外层做 in-flight 合并）。 */
async function runPullBatch(
  ctx: GitHandlerContext,
  repoPaths?: string[],
): Promise<PullAllReposResult> {
  const { registry, messageRouter } = ctx;
  return withProgress(ctx, async () => {
    await registry.whenReady;
    const filter = repoPaths ? new Set(repoPaths) : null;
    const nameByPath = new Map(
      registry.getRepoInfos().map((info) => [info.path, info.name] as const),
    );
    const pulled: string[] = [];
    const skipped: string[] = [];
    const failed: PullAllReposFailure[] = [];
    for (const svc of registry.getAll()) {
      if (filter && !filter.has(svc.cwd)) {
        continue;
      }
      try {
        if (!(await svc.hasRemote())) {
          skipped.push(svc.cwd);
          continue;
        }
        // 有 remote 但当前分支无 upstream（新建分支未 push -u；detached
        // HEAD 的伪分支名以 "(" 开头）时 git pull 必然报 "no tracking
        // information"，提前归入 skipped 而非误报 failed。getBranches 有
        // 5s 缓存，批量场景下开销可忽略。
        const cur = (await svc.getBranches()).find((b) => b.isCurrent);
        if (!cur || !cur.upstream || cur.name.startsWith("(")) {
          skipped.push(svc.cwd);
          continue;
        }
        await svc.pull(); // 成功时 pull 内部已自行 invalidateCache
        pulled.push(svc.cwd);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        failed.push({
          repoPath: svc.cwd,
          name: nameByPath.get(svc.cwd) ?? svc.cwd,
          error,
        });
        console.error(
          `[Git Atlas] pullAllRepos: pull failed for ${svc.cwd}:`,
          error,
        );
      }
    }
    // 兜底清缓存：skipped/failed 仓库没走 pull 内部的 invalidateCache。
    for (const svc of registry.getAll()) {
      svc.invalidateCache();
    }
    messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
    return { success: true as const, pulled, skipped, failed };
  });
}

/** Per-repo failure entry returned by {@link pushAllReposImpl}. */
export interface PushAllReposFailure {
  repoPath: string;
  name: string;
  error: string;
}

/** Result shape of {@link pushAllReposImpl} (pushed/skipped hold repoPath). */
export interface PushAllReposResult {
  success: true;
  pushed: string[];
  skipped: string[];
  failed: PushAllReposFailure[];
}

// 进行中的批量 push：同键（参与仓库集合）的并发请求共享同一个 Promise。
/**
 * Core implementation of the multi-repo "push selected" operation, shared by
 * the `pushAllRepos` webview handler (sync dialog "push" action). Pushes the
 * current branch of each selected repo (default: every repo in the registry),
 * strictly serially for the same reasons as pullAllReposImpl.
 *
 * Unlike pull, push does not require an upstream: GitService.push always
 * uses an explicit `branch:branch` refspec, so a first-time push of a local
 * branch still works. Repos without a remote, or with a detached HEAD, are
 * recorded in `skipped`; a single repo failure never aborts the batch.
 */
export async function pushAllReposImpl(
  ctx: GitHandlerContext,
  repoPaths?: string[],
): Promise<PushAllReposResult> {
  // 同 pull：push 会更新 refs/remotes/**，与另一批 push / fetch 重叠时争锁，
  // 因此共用同一个串行队列。
  return remoteOpsGate.joinSerial(batchKey("push", repoPaths), () =>
    runPushBatch(ctx, repoPaths),
  );
}

/** {@link pushAllReposImpl} 的实际执行体（已由外层做 in-flight 合并）。 */
async function runPushBatch(
  ctx: GitHandlerContext,
  repoPaths?: string[],
): Promise<PushAllReposResult> {
  const { registry, messageRouter } = ctx;
  return withProgress(ctx, async () => {
    await registry.whenReady;
    const filter = repoPaths ? new Set(repoPaths) : null;
    const nameByPath = new Map(
      registry.getRepoInfos().map((info) => [info.path, info.name] as const),
    );
    const pushed: string[] = [];
    const skipped: string[] = [];
    const failed: PushAllReposFailure[] = [];
    for (const svc of registry.getAll()) {
      if (filter && !filter.has(svc.cwd)) {
        continue;
      }
      try {
        if (!(await svc.hasRemote())) {
          skipped.push(svc.cwd);
          continue;
        }
        const cur = (await svc.getBranches()).find((b) => b.isCurrent);
        // detached HEAD 的伪分支名以 "(" 开头，无法作为 push 源。
        if (!cur || cur.name.startsWith("(")) {
          skipped.push(svc.cwd);
          continue;
        }
        await svc.push(cur.name, false);
        pushed.push(svc.cwd);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        failed.push({
          repoPath: svc.cwd,
          name: nameByPath.get(svc.cwd) ?? svc.cwd,
          error,
        });
        console.error(
          `[Git Atlas] pushAllRepos: push failed for ${svc.cwd}:`,
          error,
        );
      }
    }
    // 兜底清缓存：skipped/failed 仓库没走 push 内部的 invalidateCache。
    for (const svc of registry.getAll()) {
      svc.invalidateCache();
    }
    messageRouter.broadcastEvent("gitStateChanged", { scope: "all" });
    messageRouter.broadcastEvent("commitStateChanged", {});
    return { success: true as const, pushed, skipped, failed };
  });
}
