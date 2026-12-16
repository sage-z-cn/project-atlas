import { useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "../../shared/bridge";
import { t } from "../../shared/i18n";
import { useCommitStore } from "../../shared/store/commit-store";
import type { Commit, RepoInfo } from "../../shared/types/git";
import { ModalOverlay } from "../../shared/components/Modal";
import CloseIcon from "~icons/codicon/close";
import ChevronRightIcon from "~icons/codicon/chevron-right";
import LoadingIcon from "~icons/codicon/loading";
import WarningIcon from "~icons/codicon/warning";

// ── Repo sync modal (pull / push / sync) ─────────────────────────────────────
// 打开入口：VSCode view/title 命令 git-atlas.syncRepos → 后端广播
// showSyncReposDialog → 本组件挂载。勾选仓库后由底部「拉取 / 推送 / 同步」
// 决定动作，三者共用同一份勾选与同一张仓库表：每行显示当前分支、↑待推送、
// ↓待拉取计数，可展开懒加载待推送提交。
// 「同步」= 先拉取再推送：拉取失败的仓库不再推送，避免同一仓库叠出两条
// 失败提示；拉取被跳过的仓库（如分支尚未设置上游）仍会尝试推送。
// 勾选不受仓库状态限制（无远程 / 无上游 / 检查失败都可勾选），默认全选；
// 无法执行的仓库由 host 侧归入 skipped / failed，在结果区如实汇报。
// 打开弹窗会自动触发一轮 git fetch 检查远端（60s 节流），让 ↓待拉取计数
// 反映远端真实状态，而不是上次 fetch 遗留的本地 remote-tracking ref。
// 三个动作按钮始终可用（仅批次执行中与未勾选时禁用）：远端检查在途时点击，
// 按钮进入 loading 并排队等待检查结束，检查一结束自动接着执行，用户无需
// 盯着「正在检查远端...」等它变成可点。排在检查期间、尚未开跑时关闭弹窗
// 会丢弃该排队批次，不会在弹窗关掉后还在后台拉起拉取/推送。
// 已开跑的拉取/推送期间弹窗可以关闭：请求继续在后台串行执行，结束后由后端
// 广播 gitStateChanged 刷新徽章，弹窗不再弹出任何提示。

/** 底部三个动作；sync 依次执行 pull、push 两个步骤。 */
type SyncStep = "pull" | "push";
type SyncAction = SyncStep | "sync";

interface RepoFailure {
  repoPath: string;
  name: string;
  error: string;
}

/** pullAllRepos / pushAllRepos 的响应：成功列表按步骤分别是 pulled / pushed。 */
interface StepResponse {
  pulled?: string[];
  pushed?: string[];
  skipped?: string[];
  failed?: RepoFailure[];
}

/** 一次批次的结果；pulled / pushed / skipped 均为仓库路径。 */
interface SyncResult {
  pulled: string[];
  pushed: string[];
  /** 所有步骤都未处理的仓库（无远程 / detached HEAD）。 */
  skipped: string[];
  /** 拉取步骤失败的仓库；同步批次中这些仓库不再推送。 */
  pullFailed: RepoFailure[];
  pushFailed: RepoFailure[];
}

/** 展开区缓存：undefined = 未加载；null = 加载失败；Commit[] = 已加载。 */
type AheadCache = Map<string, Commit[] | null>;

/** 自动检查远端的节流窗口：窗口内重复开关弹窗不重复打网络。 */
const AUTO_CHECK_THROTTLE_MS = 60_000;

/**
 * 等到 host 侧的远端检查（git fetch）结束：已在检查之外时立即 resolve。
 * 用于「检查期间点了动作按钮」——按钮进入 loading 排队，检查一结束自动
 * 接着执行，而不是要求用户盯着「正在检查远端...」等按钮变可点。
 *
 * 兜底超时与 checkRemoteUpdates 的请求超时同量级：万一 host 没发出结束
 * 信号（异常退出等），排队也不能无限期卡住按钮，到点直接开跑。
 */
const REMOTE_CHECK_WAIT_TIMEOUT_MS = 180_000;

function waitForRemoteCheck(): Promise<void> {
  if (!useCommitStore.getState().repoChecking) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe?.();
      resolve();
    };
    unsubscribe = useCommitStore.subscribe((state) => {
      if (!state.repoChecking) finish();
    });
    timer = setTimeout(finish, REMOTE_CHECK_WAIT_TIMEOUT_MS);
    // 订阅前检查刚好结束的话不会再有状态变化，这里补一次判断。
    if (!useCommitStore.getState().repoChecking) finish();
  });
}

/** 默认勾选：全部仓库（不论有无远程 / 有无未同步提交，一律可选可执行）。 */
function pickAllRepos(repos: RepoInfo[]): Set<string> {
  return new Set(repos.map((repo) => repo.path));
}

export function SyncReposModal() {
  const [open, setOpen] = useState(false);
  /** 供后台批次回调判断弹窗是否仍打开（state 在异步闭包里会过期）。 */
  const openRef = useRef(false);
  /** 弹窗会话号：每次打开自增，后台批次只把结果交回发起它的会话。 */
  const sessionRef = useRef(0);
  const repos = useCommitStore((s) => s.repos);
  const repoStatuses = useCommitStore((s) => s.repoStatuses);
  const repoFetchFailures = useCommitStore((s) => s.repoFetchFailures);
  const repoLastCheckedAt = useCommitStore((s) => s.repoLastCheckedAt);
  const repoChecking = useCommitStore((s) => s.repoChecking);
  const fetchRepos = useCommitStore((s) => s.fetchRepos);
  const fetchRepoStatuses = useCommitStore((s) => s.fetchRepoStatuses);
  const checkRemoteUpdates = useCommitStore((s) => s.checkRemoteUpdates);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** 最新勾选快照：run 在等待远端检查后按开跑时的勾选执行（等待期间仓库
   *  列表变化会触发自动全选重算），不能再用点击那一刻的闭包。 */
  const selectedRef = useRef(selected);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [aheadCommits, setAheadCommits] = useState<AheadCache>(new Map());
  const [loadingAhead, setLoadingAhead] = useState<Set<string>>(new Set());
  /** 正在后台执行的批次；弹窗关闭时保持，重新打开可看到进度。 */
  const [running, setRunning] = useState<SyncAction | null>(null);
  /** 批次已发起但仍在等远端检查结束（按钮保持 loading，尚未真正执行）。 */
  const [awaitingCheck, setAwaitingCheck] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  /** 用户是否手动改过勾选；fetch 完成后据此决定是否重算默认。 */
  const userTouched = useRef(false);
  /** 批次是否已发起（含排队等检查）：state 更新是异步的，连点两个按钮
   *  都会通过 `running` 判空，用 ref 做同步闸门。 */
  const runStarted = useRef(false);

  const applyDefaults = useCallback(() => {
    setSelected(pickAllRepos(useCommitStore.getState().repos));
  }, []);

  // 打开时：先按现有仓库列表全选（首屏不等网络），再并行拉本地快照并触发
  // host 侧 git fetch 检查远端。fetch 的进度与结算都走事件
  // （reposRefreshing / reposFetched），不在这里 await，避免多仓库网络耗时
  // 撞上 bridge 超时把 UI 卡死。
  // 节流：距上次检查不足 AUTO_CHECK_THROTTLE_MS 时跳过网络，直接用现有
  // ahead/behind（反复开关弹窗不该反复打远端）。
  const openDialog = useCallback(async () => {
    openRef.current = true;
    sessionRef.current += 1;
    setResult(null);
    setExpanded(new Set());
    setAheadCommits(new Map());
    setLoadingAhead(new Set());
    userTouched.current = false;
    applyDefaults();
    setOpen(true);
    await Promise.all([fetchRepos(), fetchRepoStatuses()]);
    if (openRef.current && !userTouched.current) {
      applyDefaults();
    }
    const lastChecked = useCommitStore.getState().repoLastCheckedAt;
    const stale =
      lastChecked === null ||
      Date.now() - lastChecked >= AUTO_CHECK_THROTTLE_MS;
    if (stale) {
      void checkRemoteUpdates();
    }
  }, [fetchRepos, fetchRepoStatuses, checkRemoteUpdates, applyDefaults]);

  useEffect(() => {
    return bridge.onEvent((event) => {
      if (event === "showSyncReposDialog") {
        void openDialog();
      }
    });
  }, [openDialog]);

  // 仓库列表变化（rescan 发现新仓库）时，未交互过的弹窗补上新仓库的勾选：
  // 默认全选的语义在「打开弹窗后仓库列表才补齐」时也要成立。
  useEffect(() => {
    if (!open || userTouched.current) return;
    setSelected(pickAllRepos(repos));
  }, [open, repos]);

  // 关闭不打断正在执行的批次：请求留在后台跑完，结果不再提示。
  const close = useCallback(() => {
    openRef.current = false;
    setOpen(false);
  }, []);

  // 勾选不再受仓库状态限制：无远程 / 无上游 / 检查失败的仓库同样可勾选，
  // 执行时由 host 侧把它们归入 skipped 或 failed 并在结果区如实汇报。
  const toggle = useCallback((path: string) => {
    userTouched.current = true;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const allPaths = repos.map((r) => r.path);
  const allSelected =
    allPaths.length > 0 && allPaths.every((p) => selected.has(p));
  const toggleAll = useCallback(() => {
    userTouched.current = true;
    setSelected((prev) => {
      const all = useCommitStore.getState().repos.map((r) => r.path);
      const on = all.length > 0 && all.every((p) => prev.has(p));
      return on ? new Set() : new Set(all);
    });
  }, []);

  /** 展开某仓库：懒加载 ahead commits（首次展开或缓存缺失时）。 */
  const toggleExpand = useCallback(
    (repo: RepoInfo) => {
      const path = repo.path;
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(path)) {
          next.delete(path);
          return next;
        }
        next.add(path);
        return next;
      });
      // 已有缓存（含失败 null）不再重复请求。
      if (aheadCommits.has(path) || loadingAhead.has(path)) return;
      const branch = repoStatuses[path]?.branch;
      if (!branch) return;
      setLoadingAhead((prev) => new Set(prev).add(path));
      void (async () => {
        try {
          const res = (await bridge.request("getAheadCommits", {
            repoPath: path,
            branchName: branch,
          })) as { commits?: Commit[] } | null;
          setAheadCommits((prev) => {
            const next = new Map(prev);
            next.set(path, res?.commits ?? []);
            return next;
          });
        } catch {
          setAheadCommits((prev) => {
            const next = new Map(prev);
            next.set(path, null);
            return next;
          });
        } finally {
          setLoadingAhead((prev) => {
            const next = new Set(prev);
            next.delete(path);
            return next;
          });
        }
      })();
    },
    [aheadCommits, loadingAhead, repoStatuses],
  );

  /** 执行一批拉取 / 推送 / 同步；已开跑后弹窗关闭仍会跑完，只是不再展示结果。 */
  const run = useCallback(
    async (action: SyncAction) => {
      // 同步闸门：state 里的 running 要等下一次渲染才可见，连点两个按钮
      // 会双双通过判空、发出两批请求。
      if (selectedRef.current.size === 0 || runStarted.current) {
        return;
      }
      runStarted.current = true;
      const session = sessionRef.current;
      /** 结果只回填到发起本批次的、且仍打开着的弹窗会话。 */
      const stillMine = () => openRef.current && sessionRef.current === session;
      const steps: SyncStep[] = action === "sync" ? ["pull", "push"] : [action];
      setRunning(action);
      setResult(null);
      try {
        // 远端检查（git fetch）在途：按钮先进入 loading 排队，检查结束自动
        // 开跑。不并发发请求的原因——pull 内部会先 fetch，与并发 fetch 撞在
        // 一起会争抢 refs/remotes/** 的锁文件；而且排队时间不该算进请求超时。
        // 状态由 host 维护（remoteCheckStateChanged），覆盖工具栏「刷新全部
        // 仓库」这类不经过本弹窗的检查。
        if (useCommitStore.getState().repoChecking) {
          setAwaitingCheck(true);
          await waitForRemoteCheck();
          setAwaitingCheck(false);
          // 等待期间弹窗被关闭（或关闭后又重开成新会话）：批次还没开跑，
          // 直接丢弃，不能关了弹窗还在后台拉起拉取/推送。
          if (!stillMine()) return;
        }
        // 等待期间仓库列表可能变化并触发自动全选重算：以开跑时的勾选为准。
        const targets = selectedRef.current;
        if (targets.size === 0) return;
        const outcome: SyncResult = {
          pulled: [],
          pushed: [],
          // 与每个步骤的 skipped 依次取交集，留下所有步骤都没处理的仓库。
          skipped: Array.from(targets),
          pullFailed: [],
          pushFailed: [],
        };
        // 每个步骤只处理上一步没有失败的仓库。
        let pending = new Set(targets);
        for (const step of steps) {
          let res: StepResponse | null;
          try {
            res = (await bridge.request(
              step === "pull" ? "pullAllRepos" : "pushAllRepos",
              { repoPaths: Array.from(pending) },
              // 串行处理多个仓库，网络耗时不可预估。
              { timeout: 120_000 },
            )) as StepResponse | null;
          } catch (err) {
            // 请求本身失败（如超时）时各仓库状态未知，终止后续步骤。
            const msg = err instanceof Error ? err.message : String(err);
            outcome[step === "pull" ? "pullFailed" : "pushFailed"] = [
              { repoPath: "", name: "", error: msg },
            ];
            break;
          }
          const failed = res?.failed ?? [];
          if (step === "pull") {
            outcome.pulled = res?.pulled ?? [];
            outcome.pullFailed = failed;
          } else {
            outcome.pushed = res?.pushed ?? [];
            outcome.pushFailed = failed;
          }
          const skipped = res?.skipped ?? [];
          outcome.skipped = outcome.skipped.filter((p) => skipped.includes(p));
          pending = new Set(
            [...pending].filter((p) => !failed.some((f) => f.repoPath === p)),
          );
        }
        if (stillMine()) setResult(outcome);
      } finally {
        runStarted.current = false;
        setRunning(null);
        setAwaitingCheck(false);
        // 批次后 ahead / behind 与徽章都会过期：清空展开缓存并刷新状态。
        // 勾选保持原样——默认全选已在打开时给定，批次结束不该改动用户的
        // 手动勾选。
        setAheadCommits(new Map());
        setExpanded(new Set());
        await fetchRepoStatuses();
      }
    },
    [fetchRepoStatuses],
  );

  if (!open) return null;

  const busy = running !== null;
  /**
   * 远端检查进行中：由 host 维护（remoteCheckStateChanged 事件），覆盖本弹窗
   * 与工具栏「刷新全部仓库」等所有入口。
   */
  const checking = repoChecking;
  const nameOf = (path: string) =>
    repos.find((r) => r.path === path)?.name ?? path;
  /** 失败明细：有仓库名时为「仓库名: 错误」，请求级错误（无仓库名）只显示错误。 */
  const failureText = (list: RepoFailure[]) =>
    list.map((f) => (f.name ? `${f.name}: ${f.error}` : f.error)).join("; ");

  return (
    <ModalOverlay
      onClose={close}
      ariaLabel={t("Sync Repositories")}
      cardClass="modal-sync"
    >
      <div className="new-version-modal-head">
        <span className="new-version-modal-title">
          {t("Sync Repositories")}
        </span>
        <button
          type="button"
          className="commit-message-banner-close"
          aria-label={t("Cancel")}
          onClick={close}
        >
          <CloseIcon />
        </button>
      </div>

      {repos.length === 0 ? (
        <div className="repo-sync-empty">{t("No repositories found")}</div>
      ) : (
        <div
          className="repo-sync"
          role="group"
          aria-label={t("Sync Repositories")}
        >
          <label className="repo-sync-row repo-sync-row-master">
            <input
              type="checkbox"
              checked={allSelected}
              ref={(el) => {
                if (el) el.indeterminate = selected.size > 0 && !allSelected;
              }}
              onChange={toggleAll}
              disabled={busy || allPaths.length === 0}
            />
            <span className="repo-sync-name">{t("Select All")}</span>
            <span className="repo-sync-meta">
              {t("{0} selected", selected.size)}
            </span>
          </label>
          <div className="repo-sync-list">
            {repos.map((repo: RepoInfo) => {
              const status = repoStatuses[repo.path];
              const checked = selected.has(repo.path);
              const isExpanded = expanded.has(repo.path);
              const ahead = status?.ahead;
              const behind = status?.behind;
              const commits = aheadCommits.get(repo.path);
              const isLoading = loadingAhead.has(repo.path);
              // 勾选不再受仓库状态限制：无远程 / 无上游 / 检查失败的仓库
              // 同样可勾选，执行时由 host 侧归入 skipped / failed 并如实汇报。
              const hasRemote = status?.hasRemote === true;
              // 本仓库 fetch 失败：ahead/behind 是上次 fetch 的旧值，不可信。
              const checkError = repoFetchFailures[repo.path];
              // 有上游用徽章计数；无上游（ahead=null）在展开加载后用列表
              // 长度回填，避免一直显示 "—"。
              const aheadCount =
                typeof ahead === "number"
                  ? ahead
                  : Array.isArray(commits)
                    ? commits.length
                    : null;
              // 有分支就能展开（无远程时也有本地提交可看）。
              const canExpand = !!status?.branch;
              // 有远程但当前分支无上游：pull 必然被跳过，提前告知而不是等
              // 批次结束后在结果区看到「skipped」。
              const noUpstream = hasRemote && !!status?.branch && !status.upstream;

              return (
                <div key={repo.path} className="repo-sync-item">
                  <div className="repo-sync-row repo-sync-row-repo">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggle(repo.path)}
                      disabled={busy}
                      aria-label={repo.name}
                    />
                    <span className="repo-sync-name">{repo.name}</span>
                    <span className="repo-sync-counts">
                      {checkError ? (
                        <span
                          className="repo-sync-count repo-sync-check-failed"
                          title={t("Check failed: {0}", checkError)}
                        >
                          <WarningIcon width={12} height={12} />
                        </span>
                      ) : (
                        <>
                          {aheadCount !== null && (
                            <span
                              className={`repo-sync-count repo-sync-count-ahead${aheadCount > 0 ? "" : " repo-sync-count-zero"}`}
                            >
                              ↑{aheadCount}
                            </span>
                          )}
                          {typeof behind === "number" && (
                            <span
                              className={`repo-sync-count repo-sync-count-behind${behind > 0 ? "" : " repo-sync-count-zero"}`}
                            >
                              ↓{behind}
                            </span>
                          )}
                          {aheadCount === null && typeof behind !== "number" && (
                            <span className="repo-sync-count repo-sync-count-zero">
                              —
                            </span>
                          )}
                        </>
                      )}
                    </span>
                    {canExpand && (
                      <button
                        type="button"
                        className={`repo-sync-expand${isExpanded ? " open" : ""}`}
                        aria-expanded={isExpanded}
                        aria-label={
                          isExpanded ? t("Collapse") : t("Expand commits")
                        }
                        disabled={busy}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          toggleExpand(repo);
                        }}
                      >
                        <ChevronRightIcon />
                      </button>
                    )}
                    {status?.branch && (
                      <span className="repo-sync-branch">
                        <span className="repo-sync-branch-local">
                          {status.branch}
                        </span>
                        {status.upstream ? (
                          <>
                            <span className="repo-sync-branch-arrow">→</span>
                            <span className="repo-sync-upstream">
                              {status.upstream}
                            </span>
                          </>
                        ) : noUpstream ? (
                          <span className="repo-sync-branch-hint">
                            {t("No upstream (pull will be skipped)")}
                          </span>
                        ) : null}
                      </span>
                    )}
                    {/* 展开区放在仓库行网格内（跨全部列），引导线因此天然与
                        复选框列左边界对齐。 */}
                    {isExpanded && (
                      <div className="repo-sync-commits">
                        {isLoading || commits === undefined ? (
                          <div className="repo-sync-commits-msg">
                            {t("Loading...")}
                          </div>
                        ) : commits === null ? (
                          <div className="repo-sync-commits-msg">
                            {t("Failed to load commits")}
                          </div>
                        ) : commits.length === 0 ? (
                          <div className="repo-sync-commits-msg">
                            {t("No commits to push")}
                          </div>
                        ) : (
                          <ul className="repo-sync-commit-list">
                            {commits.map((c) => (
                              <li
                                key={c.hash}
                                className="repo-sync-commit-item"
                              >
                                <span className="repo-sync-commit-hash">
                                  {c.hash.slice(0, 7)}
                                </span>
                                <span
                                  className="repo-sync-commit-subject"
                                  title={c.subject}
                                >
                                  {c.subject}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {Object.keys(repoFetchFailures).length > 0 && (
        <div className="repo-sync-result" role="status">
          <div className="repo-sync-result-line repo-sync-result-failed">
            {t(
              "Failed to check remote: {0}",
              Object.entries(repoFetchFailures)
                .map(([path, error]) => `${nameOf(path)}: ${error}`)
                .join("; "),
            )}
          </div>
        </div>
      )}

      {result && (
        <div className="repo-sync-result" role="status">
          {result.pulled.length > 0 && (
            <div className="repo-sync-result-line">
              {t("Pulled: {0}", result.pulled.map(nameOf).join(", "))}
            </div>
          )}
          {result.pushed.length > 0 && (
            <div className="repo-sync-result-line">
              {t("Pushed: {0}", result.pushed.map(nameOf).join(", "))}
            </div>
          )}
          {result.skipped.length > 0 && (
            <div className="repo-sync-result-line repo-sync-result-skipped">
              {t(
                "Skipped (no remote, no upstream, or detached HEAD): {0}",
                result.skipped.map(nameOf).join(", "),
              )}
            </div>
          )}
          {result.pullFailed.length > 0 && (
            <div className="repo-sync-result-line repo-sync-result-failed">
              {t("Failed to pull: {0}", failureText(result.pullFailed))}
            </div>
          )}
          {result.pushFailed.length > 0 && (
            <div className="repo-sync-result-line repo-sync-result-failed">
              {t("Failed to push: {0}", failureText(result.pushFailed))}
            </div>
          )}
        </div>
      )}

      <div className="new-version-prompt-actions">
        {/* 检查远端状态：一轮 git fetch 期间显示「检查中」，结束后显示上次
            检查时间。与动作按钮同一行、靠左；没有它用户无法判断 ↓n 是实时
            数据还是上次 fetch 的残留。状态来自 host 的 remoteCheckStateChanged
            （覆盖所有入口）。 */}
        <div className="repo-sync-checkstate" role="status">
          {checking ? (
            <>
              <LoadingIcon
                className="repo-sync-checkstate-icon"
                width={12}
                height={12}
              />
              <span>{t("Checking remotes...")}</span>
            </>
          ) : repoLastCheckedAt !== null ? (
            <span>
              {t(
                "Last checked: {0}",
                new Date(repoLastCheckedAt).toLocaleTimeString(),
              )}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void run("pull")}
          disabled={busy || selected.size === 0}
        >
          {running === "pull" && <LoadingIcon className="repo-sync-btn-spin" />}
          {running === "pull"
            ? awaitingCheck
              ? t("Waiting...")
              : t("Pulling...")
            : t("Pull")}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void run("push")}
          disabled={busy || selected.size === 0}
        >
          {running === "push" && <LoadingIcon className="repo-sync-btn-spin" />}
          {running === "push"
            ? awaitingCheck
              ? t("Waiting...")
              : t("Pushing...")
            : t("Push")}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void run("sync")}
          disabled={busy || selected.size === 0}
        >
          {running === "sync" && <LoadingIcon className="repo-sync-btn-spin" />}
          {running === "sync"
            ? awaitingCheck
              ? t("Waiting...")
              : t("Syncing...")
            : t("Sync")}
        </button>
      </div>
    </ModalOverlay>
  );
}
