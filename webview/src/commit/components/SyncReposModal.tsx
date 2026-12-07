import { useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "../../shared/bridge";
import { t } from "../../shared/i18n";
import { useCommitStore } from "../../shared/store/commit-store";
import type { Commit, RepoInfo, RepoStatus } from "../../shared/types/git";
import { ModalOverlay } from "../../shared/components/Modal";
import CloseIcon from "~icons/codicon/close";
import ChevronRightIcon from "~icons/codicon/chevron-right";

// ── Repo sync modal (pull / push / sync) ─────────────────────────────────────
// 打开入口：VSCode view/title 命令 git-atlas.syncRepos → 后端广播
// showSyncReposDialog → 本组件挂载。勾选仓库后由底部「拉取 / 推送 / 同步」
// 决定动作，三者共用同一份勾选与同一张仓库表：每行显示当前分支、↑待推送、
// ↓待拉取计数，推送侧可展开懒加载待推送提交。
// 「同步」= 先拉取再推送：拉取失败的仓库不再推送，避免同一仓库叠出两条
// 失败提示；拉取被跳过的仓库（如分支尚未设置上游）仍会尝试推送。
// 禁选 = 无远程（hasRemote false，pull/push 都无从执行）；默认勾选 = 任一方向
// 有未同步提交（ahead > 0 或 behind > 0）的仓库。
// 拉取/推送期间弹窗可以关闭：请求继续在后台串行执行，结束后由后端广播
// gitStateChanged 刷新徽章，弹窗不再弹出任何提示。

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

/** 默认勾选：任一方向存在未同步提交（ahead / behind > 0）的仓库。 */
function pickDefaultSelected(
  repos: RepoInfo[],
  statuses: Record<string, RepoStatus>,
): Set<string> {
  const paths = new Set<string>();
  for (const repo of repos) {
    const s = statuses[repo.path];
    if (s?.hasRemote !== true) continue;
    const ahead = typeof s.ahead === "number" ? s.ahead : 0;
    const behind = typeof s.behind === "number" ? s.behind : 0;
    if (ahead > 0 || behind > 0) paths.add(repo.path);
  }
  return paths;
}

export function SyncReposModal() {
  const [open, setOpen] = useState(false);
  /** 供后台批次回调判断弹窗是否仍打开（state 在异步闭包里会过期）。 */
  const openRef = useRef(false);
  /** 弹窗会话号：每次打开自增，后台批次只把结果交回发起它的会话。 */
  const sessionRef = useRef(0);
  const repos = useCommitStore((s) => s.repos);
  const repoStatuses = useCommitStore((s) => s.repoStatuses);
  const fetchRepos = useCommitStore((s) => s.fetchRepos);
  const fetchRepoStatuses = useCommitStore((s) => s.fetchRepoStatuses);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [aheadCommits, setAheadCommits] = useState<AheadCache>(new Map());
  const [loadingAhead, setLoadingAhead] = useState<Set<string>>(new Set());
  /** 正在后台执行的批次；弹窗关闭时保持，重新打开可看到进度。 */
  const [running, setRunning] = useState<SyncAction | null>(null);
  const [result, setResult] = useState<SyncResult | null>(null);
  /** 用户是否手动改过勾选；fetch 完成后据此决定是否重算默认。 */
  const userTouched = useRef(false);

  const applyDefaults = useCallback(() => {
    const state = useCommitStore.getState();
    setSelected(pickDefaultSelected(state.repos, state.repoStatuses));
  }, []);

  // 打开时：先按现有 statuses 给默认勾选，再重拉。fetch 完成后若用户
  // 尚未交互，按最新 statuses 重算（打开瞬间 statuses 可能尚未就绪）。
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
  }, [fetchRepos, fetchRepoStatuses, applyDefaults]);

  useEffect(() => {
    return bridge.onEvent((event) => {
      if (event === "showSyncReposDialog") {
        void openDialog();
      }
    });
  }, [openDialog]);

  // 打开时 store 尚无 statuses → fetch 返回后补齐默认勾选。
  useEffect(() => {
    if (!open || userTouched.current || repos.length === 0) return;
    if (Object.keys(repoStatuses).length === 0) return;
    setSelected((prev) =>
      prev.size === 0 ? pickDefaultSelected(repos, repoStatuses) : prev,
    );
  }, [open, repos, repoStatuses]);

  // 关闭不打断正在执行的批次：请求留在后台跑完，结果不再提示。
  const close = useCallback(() => {
    openRef.current = false;
    setOpen(false);
  }, []);

  const toggle = useCallback((path: string) => {
    if (useCommitStore.getState().repoStatuses[path]?.hasRemote !== true) return;
    userTouched.current = true;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  // 全选只作用于可选仓库（已配置远程）。
  const selectablePaths = repos
    .filter((r) => repoStatuses[r.path]?.hasRemote === true)
    .map((r) => r.path);
  const allSelectableSelected =
    selectablePaths.length > 0 &&
    selectablePaths.every((p) => selected.has(p));
  const toggleAll = useCallback(() => {
    userTouched.current = true;
    setSelected((prev) => {
      const state = useCommitStore.getState();
      const selectable = state.repos
        .filter((r) => state.repoStatuses[r.path]?.hasRemote === true)
        .map((r) => r.path);
      const allOn =
        selectable.length > 0 && selectable.every((p) => prev.has(p));
      if (allOn) {
        const next = new Set(prev);
        for (const p of selectable) next.delete(p);
        return next;
      }
      return new Set([...prev, ...selectable]);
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

  /** 执行一批拉取 / 推送 / 同步；弹窗关闭后仍会跑完，只是不再展示结果。 */
  const run = useCallback(
    async (action: SyncAction) => {
      if (selected.size === 0 || running) return;
      const session = sessionRef.current;
      /** 结果只回填到发起本批次的、且仍打开着的弹窗会话。 */
      const stillMine = () => openRef.current && sessionRef.current === session;
      const steps: SyncStep[] = action === "sync" ? ["pull", "push"] : [action];
      setRunning(action);
      setResult(null);
      try {
        const outcome: SyncResult = {
          pulled: [],
          pushed: [],
          // 与每个步骤的 skipped 依次取交集，留下所有步骤都没处理的仓库。
          skipped: Array.from(selected),
          pullFailed: [],
          pushFailed: [],
        };
        // 每个步骤只处理上一步没有失败的仓库。
        let pending = new Set(selected);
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
        setRunning(null);
        // 批次后 ahead / behind 与徽章都会过期：清空展开缓存并刷新状态。
        setAheadCommits(new Map());
        setExpanded(new Set());
        await fetchRepoStatuses();
        if (stillMine()) {
          // 已同步完成（ahead / behind = 0）的仓库自动取消勾选。
          userTouched.current = false;
          applyDefaults();
        }
      }
    },
    [selected, running, fetchRepoStatuses, applyDefaults],
  );

  if (!open) return null;

  const busy = running !== null;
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

      <div className="new-version-prompt-help">
        {t(
          "Select repositories, then pull or push. Each action runs on the current branch of the selected repos.",
        )}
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
              checked={allSelectableSelected}
              ref={(el) => {
                if (el)
                  el.indeterminate =
                    selected.size > 0 && !allSelectableSelected;
              }}
              onChange={toggleAll}
              disabled={busy || selectablePaths.length === 0}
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
              // 无远程：禁止勾选与展开（pull / push 都无从执行）。
              const selectable = status?.hasRemote === true;
              // 有上游用徽章计数；无上游（ahead=null）在展开加载后用列表
              // 长度回填，避免一直显示 "—"。
              const aheadCount =
                typeof ahead === "number"
                  ? ahead
                  : Array.isArray(commits)
                    ? commits.length
                    : null;
              const canExpand = selectable && !!status?.branch;

              return (
                <div
                  key={repo.path}
                  className={`repo-sync-item${selectable ? "" : " repo-sync-item-disabled"}`}
                >
                  <div className="repo-sync-row repo-sync-row-repo">
                    <input
                      type="checkbox"
                      checked={checked && selectable}
                      onChange={() => toggle(repo.path)}
                      disabled={busy || !selectable}
                      aria-label={repo.name}
                    />
                    <span className="repo-sync-name">{repo.name}</span>
                    <span className="repo-sync-counts">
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
                        {status.upstream && (
                          <>
                            <span className="repo-sync-branch-arrow">→</span>
                            <span className="repo-sync-upstream">
                              {status.upstream}
                            </span>
                          </>
                        )}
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
                "Skipped (no remote or detached HEAD): {0}",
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
        <span className="new-version-prompt-spacer" />
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void run("pull")}
          disabled={busy || selected.size === 0}
        >
          {running === "pull" ? t("Pulling...") : t("Pull")}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void run("push")}
          disabled={busy || selected.size === 0}
        >
          {running === "push" ? t("Pushing...") : t("Push")}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void run("sync")}
          disabled={busy || selected.size === 0}
        >
          {running === "sync" ? t("Syncing...") : t("Sync")}
        </button>
      </div>
    </ModalOverlay>
  );
}
