import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type { TaskItem, TaskSource, PackageManager } from "../models/task";
import { toForwardSlash } from "../utils/pathUtils";

/** Glob exclude pattern for findFiles */
const EXCLUDE_PATTERN = "**/{node_modules,.git,dist,out,build,.vscode-test}/**";

/** workspaceState key: in-flight Task Atlas runs, used to re-attach after extension reload.
 *  Workspace-scoped because terminals live in the window that owns the workspace —
 *  globalState would let multiple windows clobber each other's records. */
const RUNNING_STORAGE_KEY = "taskAtlas.runningTasks";

/** Delay before re-reading terminal.state.busy when a shell-end event arrives while
 *  the terminal still reports busy (state update and event ordering is not guaranteed). */
const SHELL_END_BUSY_RETRY_MS = 200;

/** Persisted running-task record (survives extension-host reload in the same window). */
interface PersistedRunningTask {
  taskId: string;
  kind: "terminal" | "execution";
  /** Exact terminal name at creation — primary re-match key after reload. */
  terminalName?: string;
  /** VS Code task name/label/script — used to re-match taskExecutions. */
  taskName?: string;
  cwd?: string;
  startedAt: number;
}

/** Values substituted for `${...}` references in a sub-project task definition. */
interface TaskVariables {
  /** Directory owning the tasks.json — what `${workspaceFolder}` means there. */
  workspaceFolder: string;
  /** Working directory the task will start in. */
  cwd: string;
}

/** Execution options resolved from a task definition's `options` block. */
interface TaskExecutionOptions {
  cwd: string;
  env?: { [key: string]: string };
  /** Custom shell executable (tasks.json `options.shell.executable`). */
  executable?: string;
  /** Args for the custom shell (tasks.json `options.shell.args`). */
  shellArgs?: string[];
}

/**
 * Parse JSONC (JSON with `//` / `/* *\/` comments and trailing commas).
 * String-aware: `//` inside string literals (e.g. "http://...") is preserved,
 * unlike naive regex stripping which corrupts such files.
 */
function parseJsonc(text: string): any {
  let out = "";
  let pendingComma = false;
  let i = 0;
  const n = text.length;

  const emit = (ch: string) => {
    if (pendingComma) {
      out += ",";
      pendingComma = false;
    }
    out += ch;
  };

  while (i < n) {
    const ch = text[i];

    // String literal: copy verbatim (comments/commas inside are preserved)
    if (ch === '"') {
      emit(ch);
      i++;
      while (i < n && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < n) {
          emit(text[i]);
          emit(text[i + 1]);
          i += 2;
        } else {
          emit(text[i]);
          i++;
        }
      }
      if (i < n) {
        emit('"');
        i++;
      }
      continue;
    }

    // Line comment: skip to end of line (newline itself is kept)
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Block comment: skip through */
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i = Math.min(i + 2, n);
      continue;
    }

    // Commas are held back and dropped before a closer (trailing comma)
    if (ch === ",") {
      pendingComma = true;
      i++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      pendingComma = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (!pendingComma) {
        out += ch;
      }
      i++;
      continue;
    }

    emit(ch);
    i++;
  }

  return JSON.parse(out);
}

export class TaskService {
  /** Running npm scripts / sub-project terminal tasks: taskId → Terminal */
  private runningTerminals = new Map<string, vscode.Terminal>();
  /** Running vscode tasks started via executeTask: taskId → TaskExecution */
  private runningExecutions = new Map<string, vscode.TaskExecution>();
  /** Metadata for persist/reconcile; kept in sync with the two maps above. */
  private runningMeta = new Map<string, PersistedRunningTask>();
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;
  /** Persisted task order: map of task id to its ordinal position */
  private taskOrder = new Map<string, number>();
  private _memento: vscode.Memento | undefined;
  /** Workspace-scoped store for running-task records (RUNNING_STORAGE_KEY). */
  private _workspaceMemento: vscode.Memento | undefined;
  /** Cached task list; invalidated by file watchers via invalidateCache() */
  private cachedTasks: TaskItem[] | undefined;
  /** Detected package manager per task: taskId → PackageManager */
  private taskPackageManager = new Map<string, PackageManager>();
  /** In-flight workspace scan; concurrent getTasks() callers share one scan. */
  private scanInFlight: Promise<TaskItem[]> | undefined;
  /** Generation the in-flight scan belongs to; mismatch means it predates an invalidateCache(). */
  private scanInFlightGen = 0;
  /** Bumped by invalidateCache() so a scan started before invalidation is not applied. */
  private scanGeneration = 0;

  /**
   * Invalidate the task cache. Called when file watchers detect changes.
   */
  invalidateCache(): void {
    this.cachedTasks = undefined;
    this.scanGeneration++;
    this.taskPackageManager.clear();
  }

  /**
   * Discover tasks from the workspace root and one directory level deep only.
   * Scans .vscode/tasks.json and package.json at those two levels, caches results.
   * Concurrent callers share a single in-flight scan (Task Atlas has 3 webviews).
   */
  async getTasks(): Promise<TaskItem[]> {
    if (this.cachedTasks) {
      return this.cachedTasks;
    }
    if (this.scanInFlight && this.scanInFlightGen === this.scanGeneration) {
      return this.scanInFlight;
    }

    const generation = this.scanGeneration;
    const thisScan = this.scanWorkspaceTasks()
      .then((tasks) => {
        // Drop results from a scan that started before invalidateCache().
        if (generation === this.scanGeneration) {
          this.taskPackageManager.clear();
          for (const t of tasks) {
            this.taskPackageManager.set(t.id, t.packageManager);
          }
          this.cachedTasks = tasks;
        }
        return tasks;
      })
      .finally(() => {
        // Guard: a newer scan may already be registered (this one predates an invalidation).
        if (this.scanInFlight === thisScan) {
          this.scanInFlight = undefined;
        }
      });
    this.scanInFlight = thisScan;
    this.scanInFlightGen = generation;
    return thisScan;
  }

  private async scanWorkspaceTasks(): Promise<TaskItem[]> {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      return [];
    }

    const tasks: TaskItem[] = [];
    const visited = new Set<string>();

    for (const folder of workspaceFolders) {
      const workspaceRoot = folder.uri.fsPath;

      // Only scan workspace root and one level deep (e.g. /package.json, /projectA/package.json)
      const pkgPattern = new vscode.RelativePattern(
        folder,
        "{package.json,*/package.json}",
      );
      const pkgFiles = await vscode.workspace.findFiles(pkgPattern, EXCLUDE_PATTERN);

      const tasksPattern = new vscode.RelativePattern(
        folder,
        "{.vscode/tasks.json,*/.vscode/tasks.json}",
      );
      const tasksFiles = await vscode.workspace.findFiles(tasksPattern, EXCLUDE_PATTERN);

      // Deduplicate all file URIs
      for (const uri of tasksFiles) {
        const key = uri.fsPath;
        if (visited.has(key)) { continue; }
        visited.add(key);

        const { tasks: vscodeTasks, npmScripts } = this.parseVscodeTasks(uri, workspaceRoot);
        tasks.push(...vscodeTasks);

        // Check if the same directory has a package.json to exclude deduped npm scripts
        const vscodeDir = path.dirname(uri.fsPath);
        const projectDir = path.dirname(vscodeDir);
        const siblingPkg = pkgFiles.find(p => path.dirname(p.fsPath) === projectDir);
        if (siblingPkg && !visited.has(siblingPkg.fsPath + ":npm")) {
          visited.add(siblingPkg.fsPath + ":npm");
          // Build exclude set from tasks.json declarations:
          // - npmScripts: type:"npm" tasks already collected by their "script" property
          // - all task labels: non-npm tasks that shadow same-named scripts by convention
          const dedupExclude = new Set(npmScripts);
          for (const vt of vscodeTasks) {
            dedupExclude.add(vt.name);
          }
          const npmTasks = this.parseNpmScripts(siblingPkg, workspaceRoot, dedupExclude);
          tasks.push(...npmTasks);
        }
      }

      // Process remaining package.json files not handled above
      for (const uri of pkgFiles) {
        const key = uri.fsPath + ":npm";
        if (visited.has(key)) { continue; }
        visited.add(key);

        const npmTasks = this.parseNpmScripts(uri, workspaceRoot, new Set());
        tasks.push(...npmTasks);
      }
    }

    // Apply persisted order
    if (this.taskOrder.size > 0) {
      tasks.sort((a, b) => {
        const oa = this.taskOrder.get(a.id);
        const ob = this.taskOrder.get(b.id);
        if (oa !== undefined && ob !== undefined) { return oa - ob; }
        if (oa !== undefined) { return -1; }
        if (ob !== undefined) { return 1; }
        return 0;
      });
    }

    return tasks;
  }

  /**
   * Whether a task is currently running. Prunes dead handles so a disposed
   * terminal / ended execution never keeps showing as "running".
   */
  isRunning(taskId: string): boolean {
    const term = this.runningTerminals.get(taskId);
    if (term) {
      if (this.isTerminalAlive(term)) {
        return true;
      }
      this.runningTerminals.delete(taskId);
      this.runningMeta.delete(taskId);
      this.persistRunning();
    }
    const exec = this.runningExecutions.get(taskId);
    if (exec) {
      if (vscode.tasks.taskExecutions.includes(exec)) {
        return true;
      }
      this.runningExecutions.delete(taskId);
      this.runningMeta.delete(taskId);
      this.persistRunning();
    }
    return false;
  }

  /**
   * Execute a task. For vscode tasks, use vscode.tasks.executeTask.
   * For npm scripts, run in integrated terminal with correct cwd.
   * If already running, asks whether to re-run (stop + start again).
   */
  async runTask(taskId: string): Promise<void> {
    const { source, relativeDir, name } = this.parseTaskId(taskId);

    if (this.isRunning(taskId)) {
      const displayName = this.getTaskDisplayName(taskId, name);
      const rerun = vscode.l10n.t("Re-run");
      const result = await vscode.window.showWarningMessage(
        vscode.l10n.t("Task '{0}' is already running. Re-run it?", displayName),
        { modal: true },
        rerun,
      );
      if (result !== rerun) {
        // Clear webview optimistic "running" state via refresh.
        this._onDidChange.fire();
        return;
      }
      this.stopTask(taskId);
    }

    this.addRecentRun(taskId);

    if (source === "npm") {
      const cwd = this.resolveCwd(relativeDir);
      await this.runNpmScript(taskId, name, cwd, relativeDir);
    } else if (source === "vscode") {
      const cwd = this.resolveCwd(relativeDir);
      await this.runVscodeTask(taskId, name, cwd, relativeDir);
    }
  }

  /**
   * Stop a running task by its ID.
   */
  stopTask(taskId: string): void {
    const terminal = this.runningTerminals.get(taskId);
    if (terminal) {
      terminal.dispose();
      this.runningTerminals.delete(taskId);
      this.runningMeta.delete(taskId);
      this.persistRunning();
      this._onDidChange.fire();
      return;
    }
    const execution = this.runningExecutions.get(taskId);
    if (execution) {
      execution.terminate();
      this.runningExecutions.delete(taskId);
      this.runningMeta.delete(taskId);
      this.persistRunning();
      this._onDidChange.fire();
    }
  }

  /**
   * Get all currently running task IDs (prunes dead handles first).
   */
  getRunningTaskIds(): string[] {
    for (const id of [...this.runningTerminals.keys()]) {
      this.isRunning(id);
    }
    for (const id of [...this.runningExecutions.keys()]) {
      this.isRunning(id);
    }
    return [...this.runningTerminals.keys(), ...this.runningExecutions.keys()];
  }

  /**
   * Re-attach running state after extension reload / window focus.
   * Matches persisted records against live terminals and task executions.
   * Each live terminal / execution is consumed by at most one record, so
   * same-named entries never both attach to the first match.
   */
  async reconcileRunning(): Promise<void> {
    const persisted =
      this._workspaceMemento?.get<PersistedRunningTask[]>(RUNNING_STORAGE_KEY, []) ?? [];

    // Drop in-memory handles that are no longer alive.
    for (const id of [...this.runningTerminals.keys()]) {
      const term = this.runningTerminals.get(id);
      if (!term || !this.isTerminalAlive(term)) {
        this.runningTerminals.delete(id);
        this.runningMeta.delete(id);
      }
    }
    for (const id of [...this.runningExecutions.keys()]) {
      const exec = this.runningExecutions.get(id);
      if (!exec || !vscode.tasks.taskExecutions.includes(exec)) {
        this.runningExecutions.delete(id);
        this.runningMeta.delete(id);
      }
    }

    // Restore terminal-backed tasks by exact terminal name.
    const terminalCandidates = [...vscode.window.terminals];
    const executionCandidates = [...vscode.tasks.taskExecutions];
    for (const entry of persisted) {
      if (this.runningTerminals.has(entry.taskId) || this.runningExecutions.has(entry.taskId)) {
        continue;
      }
      if (entry.kind === "terminal" && entry.terminalName) {
        const idx = terminalCandidates.findIndex((t) => t.name === entry.terminalName);
        if (idx < 0) {
          continue;
        }
        const term = terminalCandidates.splice(idx, 1)[0];
        // busy === undefined means no busy signal is available — trust the name match.
        if (this.readTerminalBusy(term) !== false) {
          this.attachTerminalListeners(entry.taskId, term);
          this.runningTerminals.set(entry.taskId, term);
          this.runningMeta.set(entry.taskId, entry);
        }
      } else if (entry.kind === "execution" && entry.taskName) {
        const idx = executionCandidates.findIndex((e) => {
          const t = e.task;
          return (
            t.name === entry.taskName ||
            t.definition?.label === entry.taskName ||
            t.definition?.script === entry.taskName
          );
        });
        if (idx < 0) {
          continue;
        }
        const exec = executionCandidates.splice(idx, 1)[0];
        this.attachExecutionListeners(entry.taskId, exec);
        this.runningExecutions.set(entry.taskId, exec);
        this.runningMeta.set(entry.taskId, entry);
      }
    }

    this.persistRunning();
  }

  dispose(): void {
    // Do NOT dispose terminals / terminate executions on deactivate.
    // Long-running dev servers must survive extension reload; persisted meta
    // lets reconcileRunning() re-attach to the same terminals afterwards.
    this.runningTerminals.clear();
    this.runningExecutions.clear();
    this.runningMeta.clear();
  }

  /**
   * Restore task order from memento storage.
   */
  initStorage(memento: vscode.Memento): void {
    this._memento = memento;
    const saved = memento.get<Record<string, number>>("taskAtlas.order", {});
    for (const [id, order] of Object.entries(saved)) {
      this.taskOrder.set(id, order);
    }
  }

  /**
   * Provide the workspace-scoped store used for running-task records.
   */
  initWorkspaceStorage(memento: vscode.Memento): void {
    this._workspaceMemento = memento;
  }

  // --- Running-state helpers ---

  private isTerminalAlive(term: vscode.Terminal): boolean {
    return vscode.window.terminals.includes(term);
  }

  /**
   * Terminal busy signal, available only when the runtime exposes it via shell
   * integration; undefined on stable TerminalState versions. Callers must treat
   * undefined as "unknown" and fall back to name-based heuristics.
   */
  private readTerminalBusy(term: vscode.Terminal): boolean | undefined {
    return (term.state as { busy?: boolean }).busy;
  }

  private getTaskDisplayName(taskId: string, fallback: string): string {
    const cached = this.cachedTasks?.find((t) => t.id === taskId);
    if (cached) {
      return cached.relativeDir
        ? `${cached.relativeDir} · ${cached.name}`
        : cached.name;
    }
    const { relativeDir } = this.parseTaskId(taskId);
    return relativeDir ? `${relativeDir} · ${fallback}` : fallback;
  }

  /** Readable, unique terminal name used for persist/reconcile matching. */
  private buildTerminalName(relativeDir: string, label: string): string {
    return relativeDir ? `${relativeDir} - ${label}` : label;
  }

  private trackTerminal(
    taskId: string,
    terminal: vscode.Terminal,
    meta: Omit<PersistedRunningTask, "taskId" | "kind" | "startedAt">,
  ): void {
    this.runningTerminals.set(taskId, terminal);
    this.runningMeta.set(taskId, {
      taskId,
      kind: "terminal",
      startedAt: Date.now(),
      ...meta,
    });
    this.persistRunning();
    this._onDidChange.fire();
    this.attachTerminalListeners(taskId, terminal);
  }

  /**
   * Close / shell-end listeners for a tracked terminal. Also used when
   * re-attaching after extension reload (listeners die with the old host).
   */
  private attachTerminalListeners(taskId: string, terminal: vscode.Terminal): void {
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const cleanup = (): void => {
      if (done) {
        return;
      }
      done = true;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      if (this.runningTerminals.get(taskId) === terminal) {
        this.runningTerminals.delete(taskId);
        this.runningMeta.delete(taskId);
        this.persistRunning();
        this._onDidChange.fire();
      }
      closeDisposable.dispose();
      shellEndDisposable.dispose();
    };

    const closeDisposable = vscode.window.onDidCloseTerminal((closed) => {
      if (closed === terminal) {
        cleanup();
      }
    });

    const shellEndDisposable = vscode.window.onDidEndTerminalShellExecution((e) => {
      if (e.terminal !== terminal) {
        return;
      }
      // Only clear when the terminal is actually idle (busy === undefined means no
      // busy signal — treat as idle). Spurious shell-end events on a runtime that
      // does report busy must not flip a still-running long task off.
      if (!this.readTerminalBusy(terminal)) {
        cleanup();
        return;
      }
      // busy may lag the event (state update ordering is not guaranteed);
      // re-check once so a finite task is not stuck showing as running.
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (!this.readTerminalBusy(terminal)) {
          cleanup();
        }
      }, SHELL_END_BUSY_RETRY_MS);
    });
  }

  private trackExecution(
    taskId: string,
    execution: vscode.TaskExecution,
    taskName: string,
  ): void {
    this.runningExecutions.set(taskId, execution);
    this.runningMeta.set(taskId, {
      taskId,
      kind: "execution",
      taskName,
      startedAt: Date.now(),
    });
    this.persistRunning();
    this._onDidChange.fire();
    this.attachExecutionListeners(taskId, execution);
  }

  /** onDidEndTask listener; re-attached after extension reload via reconcile. */
  private attachExecutionListeners(taskId: string, execution: vscode.TaskExecution): void {
    const disposable = vscode.tasks.onDidEndTask((e) => {
      if (e.execution === execution) {
        if (this.runningExecutions.get(taskId) === execution) {
          this.runningExecutions.delete(taskId);
          this.runningMeta.delete(taskId);
          this.persistRunning();
          this._onDidChange.fire();
        }
        disposable.dispose();
      }
    });
  }

  private persistRunning(): void {
    if (!this._workspaceMemento) {
      return;
    }
    const list = [...this.runningMeta.values()];
    void this._workspaceMemento.update(RUNNING_STORAGE_KEY, list);
  }

  /**
   * Reorder a task relative to a target task.
   */
  async reorder(dragId: string, targetId: string, position?: string): Promise<void> {
    const tasks = await this.getTasks();
    const dragIdx = tasks.findIndex(t => t.id === dragId);
    const targetIdx = tasks.findIndex(t => t.id === targetId);
    if (dragIdx === -1 || targetIdx === -1) { return; }

    // Remove dragged item
    const [dragged] = tasks.splice(dragIdx, 1);

    // Find new target index (may have shifted after splice)
    let newIdx = tasks.findIndex(t => t.id === targetId);
    if (position === "after") { newIdx++; }

    tasks.splice(newIdx, 0, dragged);

    // Update order map
    tasks.forEach((t, i) => this.taskOrder.set(t.id, i));
    this.persistOrder();
    // Invalidate cache so next getTasks() picks up new order
    this.cachedTasks = undefined;
    this._onDidChange.fire();
  }

  // --- Package Manager Detection ---

  /** Lock file names used to infer the package manager of a directory. */
  private static readonly LOCK_FILES: ReadonlyArray<{ manager: PackageManager; files: readonly string[] }> = [
    { manager: "npm", files: ["package-lock.json"] },
    { manager: "pnpm", files: ["pnpm-lock.yaml"] },
    { manager: "yarn", files: ["yarn.lock"] },
    { manager: "bun", files: ["bun.lockb", "bun.lock"] },
  ];

  /**
   * Detect the package manager for a directory.
   * Priority: the explicit "packageManager" field in package.json (corepack
   * standard), then the most recently modified lock file, then npm. Comparing
   * lock file mtimes handles workspaces mid-migration where several lock
   * files coexist — a leftover lock file stays older than the one in active use.
   */
  private detectPackageManager(cwd: string, pkg?: { packageManager?: unknown }): PackageManager {
    const declared = this.readPackageManagerField(pkg, cwd);
    if (declared) { return declared; }

    let best: { manager: PackageManager; mtimeMs: number } | undefined;
    for (const { manager, files } of TaskService.LOCK_FILES) {
      for (const file of files) {
        let mtimeMs: number;
        try {
          mtimeMs = fs.statSync(path.join(cwd, file)).mtimeMs;
        } catch {
          continue;
        }
        if (!best || mtimeMs > best.mtimeMs) {
          best = { manager, mtimeMs };
        }
      }
    }
    return best?.manager ?? "npm";
  }

  /**
   * Read the corepack "packageManager" field ("pnpm@9.1.0" style).
   * Accepts an already-parsed package.json to avoid a re-read.
   */
  private readPackageManagerField(
    pkg: { packageManager?: unknown } | undefined,
    cwd: string,
  ): PackageManager | undefined {
    let value = pkg?.packageManager;
    if (value === undefined) {
      try {
        value = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf-8"))?.packageManager;
      } catch {
        return undefined;
      }
    }
    if (typeof value !== "string" || value.length === 0) { return undefined; }
    const name = value.split("@")[0] as PackageManager;
    return TaskService.LOCK_FILES.some((entry) => entry.manager === name) ? name : undefined;
  }

  // --- Recent Runs ---

  getRecentRunIds(): string[] {
    return this._memento?.get<string[]>("taskAtlas.recentRuns", []) || [];
  }

  addRecentRun(taskId: string): void {
    const ids = this.getRecentRunIds().filter(id => id !== taskId);
    ids.unshift(taskId);
    const max = vscode.workspace.getConfiguration("taskAtlas").get<number>("maxRecentRuns", 5);
    this._memento?.update("taskAtlas.recentRuns", ids.slice(0, max));
    this._onDidChange.fire();
  }

  removeRecentRun(taskId: string): void {
    const ids = this.getRecentRunIds().filter(id => id !== taskId);
    this._memento?.update("taskAtlas.recentRuns", ids);
    this._onDidChange.fire();
  }

  // --- Pinned Tasks ---

  getPinnedIds(): string[] {
    return this._memento?.get<string[]>("taskAtlas.pinned", []) || [];
  }

  pin(taskId: string): void {
    const ids = this.getPinnedIds();
    if (!ids.includes(taskId)) {
      ids.push(taskId);
      this._memento?.update("taskAtlas.pinned", ids);
    }
    this._onDidChange.fire();
  }

  unpin(taskId: string): void {
    const ids = this.getPinnedIds().filter(id => id !== taskId);
    this._memento?.update("taskAtlas.pinned", ids);
    this._onDidChange.fire();
  }

  // --- Config Getters ---

  getShowRecentRuns(): boolean {
    return vscode.workspace.getConfiguration("taskAtlas").get<boolean>("showRecentRuns", true);
  }

  getMaxRecentRuns(): number {
    return vscode.workspace.getConfiguration("taskAtlas").get<number>("maxRecentRuns", 5);
  }

  getShowPinned(): boolean {
    return vscode.workspace.getConfiguration("taskAtlas").get<boolean>("showPinned", true);
  }

  // --- Private ---

  /**
   * Parse a .vscode/tasks.json file.
   * @param fileUri URI of the discovered tasks.json
   * @param workspaceRoot Absolute path of the workspace folder root
   */
  private parseVscodeTasks(
    fileUri: vscode.Uri,
    workspaceRoot: string,
  ): { tasks: TaskItem[]; npmScripts: Set<string> } {
    const fsPath = fileUri.fsPath;
    if (!fs.existsSync(fsPath)) {
      return { tasks: [], npmScripts: new Set() };
    }

    try {
      const content = fs.readFileSync(fsPath, "utf-8");
      const parsed = parseJsonc(content);
      const tasksArray = parsed.tasks || parsed;
      if (!Array.isArray(tasksArray)) {
        return { tasks: [], npmScripts: new Set() };
      }

      // .vscode/tasks.json → cwd is the parent of .vscode/
      const cwd = path.dirname(path.dirname(fsPath));
      const relativeDir = toForwardSlash(path.relative(workspaceRoot, cwd));

      const tasks: TaskItem[] = [];
      const npmScripts = new Set<string>();

      for (const t of tasksArray) {
        // For type:"npm" tasks, label may be omitted — use script name as fallback
        const label = t.label || (t.type === "npm" ? t.script : undefined);
        if (!label) { continue; }
        const group = t.group && typeof t.group === "object" && t.group.kind
          ? this.groupLabel(t.group.kind)
          : typeof t.group === "string"
            ? this.groupLabel(t.group)
            : undefined;

        if (t.type === "npm") {
          npmScripts.add(t.script || label);
        }

        const id = relativeDir
          ? `vscode::${relativeDir}::${label}`
          : `vscode::${label}`;

        tasks.push({
          id,
          name: label,
          source: "vscode" as TaskSource,
          group,
          cwd,
          relativeDir,
          packageManager: "npm" as PackageManager,
          taskType: t.type || "shell",
        });
      }
      return { tasks, npmScripts };
    } catch {
      return { tasks: [], npmScripts: new Set() };
    }
  }

  /**
   * Parse npm scripts from a package.json file.
   * @param fileUri URI of the discovered package.json
   * @param workspaceRoot Absolute path of the workspace folder root
   * @param exclude Set of script names to skip (already declared in tasks.json)
   */
  private parseNpmScripts(
    fileUri: vscode.Uri,
    workspaceRoot: string,
    exclude: Set<string>,
  ): TaskItem[] {
    const fsPath = fileUri.fsPath;
    if (!fs.existsSync(fsPath)) {
      return [];
    }

    try {
      const content = fs.readFileSync(fsPath, "utf-8");
      const pkg = JSON.parse(content);
      const scripts = pkg.scripts;
      if (!scripts || typeof scripts !== "object") {
        return [];
      }

      const cwd = path.dirname(fsPath);
      const relativeDir = toForwardSlash(path.relative(workspaceRoot, cwd));
      const packageManager = this.detectPackageManager(cwd, pkg);

      return Object.keys(scripts)
        .filter((name) => !exclude.has(name))
        .map((name) => {
          const id = relativeDir
            ? `npm::${relativeDir}::${name}`
            : `npm::${name}`;
          return {
            id,
            name,
            source: "npm" as TaskSource,
            group: vscode.l10n.t("npm Scripts"),
            cwd,
            relativeDir,
            packageManager,
            taskType: "npm",
          };
        });
    } catch {
      return [];
    }
  }

  private groupLabel(kind: string): string {
    const labels: Record<string, string> = {
      build: "Build",
      test: "Test",
    };
    return labels[kind] || kind;
  }

  /**
   * Parse a task ID into its components.
   * "npm::build" → { source: "npm", relativeDir: "", name: "build" }
   * "npm::packages/app::build" → { source: "npm", relativeDir: "packages/app", name: "build" }
   */
  private parseTaskId(taskId: string): { source: TaskSource; relativeDir: string; name: string } {
    const parts = taskId.split("::");
    const source = parts[0] as TaskSource;
    const name = parts[parts.length - 1];
    const relativeDir = parts.length > 2 ? parts.slice(1, -1).join("::") : "";
    return { source, relativeDir, name };
  }

  /**
   * Resolve a relativeDir back to an absolute path using workspace folders.
   */
  private resolveCwd(relativeDir: string): string {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      return "";
    }
    if (!relativeDir) {
      return workspaceFolders[0].uri.fsPath;
    }
    return path.join(workspaceFolders[0].uri.fsPath, relativeDir);
  }

  private async runNpmScript(
    taskId: string,
    scriptName: string,
    cwd: string,
    relativeDir = "",
  ): Promise<void> {
    if (!cwd) {
      return;
    }

    const pm = this.taskPackageManager.get(taskId) || "npm";
    const runCmd = pm === "npm" ? `npm run ${scriptName}`
      : pm === "pnpm" ? `pnpm run ${scriptName}`
      : pm === "yarn" ? `yarn ${scriptName}`
      : `bun run ${scriptName}`;

    const terminalName = this.buildTerminalName(relativeDir, `${pm}: ${scriptName}`);
    const terminal = vscode.window.createTerminal({
      name: terminalName,
      cwd,
    });
    terminal.show(true);
    terminal.sendText(runCmd);

    this.trackTerminal(taskId, terminal, {
      terminalName,
      cwd,
    });
  }

  private async runVscodeTask(taskId: string, name: string, cwd: string, relativeDir: string): Promise<void> {
    // First try VS Code's built-in task discovery (works for root-level tasks)
    const allTasks = await vscode.tasks.fetchTasks();
    // Match by name AND scope to avoid wrong task in monorepos with duplicate labels
    const target = allTasks.find((t) => {
      // type:"npm" tasks often omit label — VS Code may name them after the script
      const nameMatch = t.name === name
        || t.definition?.label === name
        || (t.definition?.type === "npm" && t.definition?.script === name);
      if (!nameMatch) { return false; }
      // If task has a WorkspaceFolder scope, verify it matches the expected cwd
      if (t.scope && typeof t.scope === "object" && "uri" in t.scope) {
        return (t.scope as vscode.WorkspaceFolder).uri.fsPath === cwd;
      }
      // Tasks without a specific scope (Workspace/Global) only match root-level requests
      return !relativeDir;
    });

    if (target) {
      const execution = await vscode.tasks.executeTask(target);
      this.trackExecution(taskId, execution, target.name || name);
      return;
    }

    // Fallback for sub-project tasks: read tasks.json and run command in terminal
    if (relativeDir) {
      await this.runSubProjectTask(taskId, name, cwd, relativeDir);
      return;
    }

    vscode.window.showWarningMessage(
      vscode.l10n.t("Task '{0}' not found.", name)
    );
    this._onDidChange.fire();
  }

  /**
   * Execute a task from a sub-project's .vscode/tasks.json.
   * VS Code's fetchTasks() only discovers root-level tasks, so sub-project
   * tasks are rebuilt here and invoked through executeTask(). Rebuilding a
   * Task instead of typing a joined command line into a terminal is what makes
   * `${...}` references and paths containing spaces work: VS Code quotes each
   * argument for the active shell, and process args stay a real array.
   */
  private async runSubProjectTask(
    taskId: string,
    name: string,
    projectDir: string,
    relativeDir = "",
  ): Promise<void> {
    const tasksJsonPath = path.join(projectDir, ".vscode", "tasks.json");
    if (!fs.existsSync(tasksJsonPath)) {
      vscode.window.showWarningMessage(
        vscode.l10n.t("Task '{0}' not found.", name)
      );
      return;
    }

    try {
      const content = fs.readFileSync(tasksJsonPath, "utf-8");
      const parsed = parseJsonc(content);
      const tasksArray = parsed.tasks || parsed;

      if (!Array.isArray(tasksArray)) {
        vscode.window.showWarningMessage(
          vscode.l10n.t("Task '{0}' not found.", name)
        );
        return;
      }

      // Match by label, or by script for type:"npm" tasks that omit label.
      // Discovery (parseVscodeTasks) uses the same name resolution — without
      // this fallback, nested npm tasks like { type:"npm", script:"build" }
      // fail with "Task not found" when the workspace root is a parent folder.
      const taskDef = tasksArray.find((t: any) => {
        const defName = t.label || (t.type === "npm" ? t.script : undefined);
        return defName === name;
      });
      if (!taskDef) {
        vscode.window.showWarningMessage(
          vscode.l10n.t("Task '{0}' not found.", name)
        );
        return;
      }

      // VS Code only loads root-level tasks.json, so a sub-project file is
      // written for the case where its own directory IS the workspace folder:
      // `${workspaceFolder}` must resolve to projectDir, not the outer root.
      const variables: TaskVariables = { workspaceFolder: projectDir, cwd: projectDir };
      let taskCwd = this.resolveTaskCwd(taskDef, projectDir, variables);
      variables.cwd = taskCwd;

      // Resolve the command to execute
      let command: string;
      let runLabel = name;
      if (taskDef.type === "npm") {
        // npm tasks should run from the project directory containing package.json
        // If taskDef.path is set, cwd is relative to the workspace folder
        if (taskDef.path) {
          taskCwd = path.resolve(
            projectDir,
            this.resolveTaskVariables(String(taskDef.path), variables),
          );
        }
        // Detect from the project dir — vscode-sourced tasks hardcode "npm" in
        // parseVscodeTasks, so the scan-time map is unreliable here.
        const pm = this.detectPackageManager(taskCwd);
        const scriptName = taskDef.script || taskDef.label;
        command = pm === "npm" ? `npm run ${scriptName}`
          : pm === "pnpm" ? `pnpm run ${scriptName}`
          : pm === "yarn" ? `yarn ${scriptName}`
          : `bun run ${scriptName}`;
        runLabel = `${pm}: ${scriptName}`;
      } else {
        command = this.resolveTaskVariables(String(taskDef.command ?? ""), variables);
      }

      if (!command) {
        vscode.window.showWarningMessage(
          vscode.l10n.t("Task '{0}' has no executable command.", name)
        );
        return;
      }

      // npm scripts keep running in a terminal: package-manager binaries are
      // shell shims (npm.cmd on Windows) whose output is meant to be watched.
      if (taskDef.type === "npm") {
        const terminalName = this.buildTerminalName(relativeDir, runLabel);
        const terminal = vscode.window.createTerminal({
          name: terminalName,
          cwd: taskCwd,
        });
        terminal.show(true);
        terminal.sendText(command);

        this.trackTerminal(taskId, terminal, {
          terminalName,
          cwd: taskCwd,
        });
        return;
      }

      const args = Array.isArray(taskDef.args)
        ? taskDef.args.map((arg: unknown) => this.resolveTaskVariables(String(arg), variables))
        : [];
      const options = this.buildExecutionOptions(taskDef, taskCwd, variables);
      const execution = taskDef.type === "process"
        ? new vscode.ProcessExecution(command, args, { cwd: options.cwd, env: options.env })
        : args.length > 0
          ? new vscode.ShellExecution(command, args, {
            cwd: options.cwd,
            env: options.env,
            executable: options.executable,
            shellArgs: options.shellArgs,
          })
          // Shell tasks may put the whole command line in `command`; the
          // single-string overload hands it to the shell verbatim.
          : new vscode.ShellExecution(command, {
            cwd: options.cwd,
            env: options.env,
            executable: options.executable,
            shellArgs: options.shellArgs,
          });

      const scope = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(projectDir))
        ?? vscode.TaskScope.Workspace;
      const task = new vscode.Task(
        { type: String(taskDef.type ?? "shell"), label: name },
        scope,
        name,
        "Task Atlas",
        execution,
      );

      try {
        const started = await vscode.tasks.executeTask(task);
        this.trackExecution(taskId, started, name);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.showWarningMessage(
          vscode.l10n.t("Failed to run task '{0}': {1}", name, message)
        );
      }
    } catch {
      vscode.window.showWarningMessage(
        vscode.l10n.t("Task '{0}' not found.", name)
      );
    }
  }

  /**
   * Resolve `options.cwd` of a task definition. Relative values are resolved
   * against the directory owning tasks.json, matching VS Code semantics.
   */
  private resolveTaskCwd(
    taskDef: any,
    projectDir: string,
    variables: TaskVariables,
  ): string {
    const raw = typeof taskDef.options?.cwd === "string" ? taskDef.options.cwd : "";
    if (!raw) {
      return projectDir;
    }
    const resolved = this.resolveTaskVariables(raw, variables);
    return path.isAbsolute(resolved) ? resolved : path.resolve(projectDir, resolved);
  }

  /**
   * Execution options shared by ProcessExecution and ShellExecution.
   * `options.env`, `options.shell.executable` and `options.shell.args` are
   * carried over from the task definition.
   */
  private buildExecutionOptions(
    taskDef: any,
    cwd: string,
    variables: TaskVariables,
  ): TaskExecutionOptions {
    const options: TaskExecutionOptions = { cwd };

    const env = taskDef.options?.env;
    if (env && typeof env === "object") {
      const resolvedEnv: { [key: string]: string } = {};
      for (const [key, value] of Object.entries(env)) {
        if (typeof value === "string") {
          resolvedEnv[key] = this.resolveTaskVariables(value, variables);
        }
      }
      if (Object.keys(resolvedEnv).length > 0) {
        options.env = resolvedEnv;
      }
    }

    const shell = taskDef.options?.shell;
    const executable = typeof shell === "string"
      ? shell
      : typeof shell?.executable === "string"
        ? shell.executable
        : "";
    if (executable) {
      options.executable = this.resolveTaskVariables(executable, variables);
      if (Array.isArray(shell?.args)) {
        options.shellArgs = shell.args.map(
          (arg: unknown) => this.resolveTaskVariables(String(arg), variables),
        );
      }
    }

    return options;
  }

  /**
   * Substitute `${...}` references the way VS Code does for tasks.
   * Editor-bound and prompt variables (`${file}`, `${input:...}`) have no
   * meaning for a background task, so they are left untouched.
   */
  private resolveTaskVariables(value: string, variables: TaskVariables): string {
    return value.replace(/\$\{([^{}]+)\}/g, (match, expression: string) => {
      const separator = expression.indexOf(":");
      const name = separator < 0 ? expression : expression.slice(0, separator);
      const argument = separator < 0 ? "" : expression.slice(separator + 1);

      switch (name) {
        case "workspaceFolder":
        case "workspaceRoot":
          return variables.workspaceFolder;
        case "workspaceFolderBasename":
          return path.basename(variables.workspaceFolder);
        case "cwd":
          return variables.cwd;
        case "userHome":
          return os.homedir();
        case "pathSeparator":
          return path.sep;
        case "execPath":
          return process.execPath;
        case "env":
          return argument ? process.env[argument] ?? "" : match;
        case "config": {
          const configured = argument
            ? vscode.workspace.getConfiguration().get<unknown>(argument)
            : undefined;
          return configured === undefined ? match : String(configured);
        }
        default:
          return match;
      }
    });
  }

  private persistOrder(): void {
    if (!this._memento) { return; }
    const obj: Record<string, number> = {};
    for (const [id, order] of this.taskOrder) {
      obj[id] = order;
    }
    this._memento.update("taskAtlas.order", obj);
  }
}
