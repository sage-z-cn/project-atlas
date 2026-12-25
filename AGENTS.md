# Project Atlas - VSCode Extension

One extension shipping **four** feature sets, each with its own subsystem:
- **Project Atlas** — project favorites/groups/recent management (activity bar sidebar)
- **Task Atlas** — aggregates VSCode tasks + npm scripts across the workspace (activity bar sidebar)
- **Git Atlas** — multi-repo git log, commit, merge/diff/conflict editor, push, rollback (bottom panel + activity bar)
- **Todo Atlas** — scans comment tags (TODO/FIXME/XXX/HACK/BUG/NOTE) across workspace files (bottom panel, **disabled by default** via `todoAtlas.enabled`; auto-scan also off by default)

All four subsystems render through the **same** React 19 webview app (`webview/`) and communicate over one formal request/response/event protocol (`MessageRouter`).

## Agent Working Rules

- **Never ask whether to compile, package, or install.** The user verifies changes themselves. After making edits, report what changed and the build/lint status you already ran — do not offer to run `npm run install-ext`, `npm run pack`, or any install step, and do not ask permission to do so.
- **Never question whether the user correctly verified a change.** If a change "doesn't work", take it at face value and investigate the root cause. Do not ask the user to confirm they reloaded / restarted / reinstalled, or imply the failure might be a verification mistake on their end.

## Commands

```bash
npm run compile            # TWO stages: extension bundle (out/extension.js) + webview React app (out/webview/). Run this for any full build.
npm run compile:extension  # root vite build -> out/extension.js ONLY (no webview, no typecheck)
npm run compile:webview    # cd webview && tsc --noEmit && vite build -> out/webview/ ONLY (typechecks webview)
npm run watch              # EXTENSION watch ONLY — run npm run watch:webview in a 2nd terminal for webview
npm run lint               # eslint src — extension only, does NOT lint webview/
npm test                   # vscode-test — see "Tests" below; effectively non-functional
npm run pack               # node scripts/build.js: clean build/ vsix + compile + package (build/<name>-<version>.vsix)
npm run install-ext        # node scripts/build.js --install: clean + compile + package into build/ + install + restart ext host
npm run publish            # node scripts/build.js --publish --install: clean + compile + package + publish via --packagePath + install
```

Build gotchas:
- **Never run root `vite build` in isolation** — root `vite.config.ts` has `emptyOutDir: true` and will wipe `out/` including `out/webview/`. The `compile` script orders the stages (extension first, webview second) so webview output survives. Use `npm run compile`.
- `@vscode/vsce` is **not a declared dependency** — invoked via `npx`, so first `pack`/`publish` may hit the network.
- F5 (`.vscode/launch.json`) runs `compile` as its `preLaunchTask` (the default build task in `tasks.json` is `compile`). It rebuilds both stages on every launch — slower than a watch flow, and the launch config is not wired to the watch task.
- Two different Vite majors coexist: root uses **Vite 8**, `webview/` workspace uses **Vite 7**. Don't assume they share config.

## Type checking

- **Extension code is NOT type-checked by the build.** `compile:extension` runs root `vite build`, which uses esbuild to transpile (types are stripped, never checked). There is no `tsc --noEmit` step for `src/`. The only gate is `npm run lint` (eslint). Type errors in extension code will slip through `compile` — rely on your editor or run lint.
- **Webview code IS type-checked.** `webview/package.json` build script is `tsc --noEmit && vite build`, and `webview/tsconfig.json` is strict (`noUnusedLocals`, `verbatimModuleSyntax`, `erasableSyntaxOnly`).
- Root `tsconfig.json` excludes `webview`, `vite.config.ts`, and `out` — it is not invoked by any npm script anyway.

## Tests

`npm test` is effectively non-functional: `.vscode-test.mjs` globs `out/test/**/*.test.js`, but `compile`/`compile:extension` is a single-entry vite lib build (`src/extension.ts` only) that never emits `out/test/`. The sample `src/test/extension.test.ts` exists but is not compiled. Treat the suite as stub-only; there is **no real coverage**. Quality gates are manual.

## Architecture

### Entry point
`src/extension.ts` `activate()` wires:
- `StorageService`, `ProjectService`, `FavoriteService`, `GroupService` (project data, all via `StorageService`)
- `TaskService` — **independent**: uses `globalState` directly, exposes its own `onDidChange`, NOT routed through `StorageService`
- `TodoService` — **independent**: `globalState` (global todo list) + `workspaceState` (per-workspace state), own lifecycle, pushed to `context.subscriptions`
- `setupProject(context, ...)` — Project Atlas assembly (recent + favorites React views, project handlers, event broadcasting)
- `setupTask(context, taskService)` — Task Atlas assembly (React view, task handlers, watchers, view/title commands)
- `setupTodo(context, todoService)` — Todo Atlas assembly (todo router + scan watcher + view/title commands)
- `setupGit(context)` — Git Atlas assembly (modular, independent of the project/task/todo side)

Note: `extension.ts` still defines `const refreshAll = () => {};` as a **no-op**, retained only to minimize changes to `projectCommands`/`groupCommands` signatures. Do not assume it refreshes anything.

### Key directories
- `src/models/` — `project.ts` (`ProjectItem`, `ProjectType`), `group.ts` (`GroupItem`, supports `parentId` nesting), `storage.ts` (`ProjectData`), `task.ts` (`TaskItem`, `TaskSource`, `PackageManager`), `todo.ts`
- `src/services/` — `ProjectService`, `FavoriteService`, `GroupService`, `StorageService`, `taskService.ts`, `todoService.ts`
- `src/setupProject.ts`, `src/setupTask.ts`, `src/setupTodo.ts`, `src/git/setupGit.ts` — per-subsystem assembly entry points (router + handlers + ReactViewProvider + event subscriptions)
- `src/commands/` — `projectCommands`, `groupCommands`, `aiCommands`, `gitCommands` + `gitContext.ts`; handler modules live in subfolders `gitHandlers/` (incl. `newVersionHandlers.ts` — new-version-tab backend), `projectHandlers/`, `taskHandlers/`, `todoHandlers/`
- `src/ai/` — `aiClient.ts` (shared OpenAI-compatible client: `projectAtlas.ai.*` config + chat with retry/cancel), `aiCommitService.ts` (commit message generation), `newVersionNotesService.ts` (new-version changelog generation + version bump suggestion), `aiConfigMigration.ts` (one-time `gitAtlas.aiCommit.*` → `projectAtlas.ai.*` migration, plus `projectAtlas.ai.releasePrompt` → `newVersionPrompt` migration with its own `projectAtlas.ai.promptMigrated` flag), `thinkingProviders.ts` (thinking-model support)
- `src/messages/` — `protocol.ts` (`RequestMessage`/`ResponseMessage`/`EventMessage` + `CommandType`/`EventType` unions + `ErrorCode`), `messageRouter.ts` (the router), `l10nHandler.ts` (serves the l10n bundle to webviews via a `getL10nBundle` request)
- `src/webview/` — **8 files**: `reactHtml.ts` (shared HTML shell for every React webview), `reactViewProvider.ts` (generic provider keyed by `mode`), and Git-specific managers: `gitContentProvider`, `diffEditorManager`, `mergeEditorManager`, `conflictsManager`, `pushPanel`, `rollbackPanel`. No legacy hand-built HTML providers remain.
- `src/git/` — Git Atlas core: `gitService`, `repoRegistry`, `repoScanner`, `repoPaths`, `graphLayout`, `cache`, `commitViewBadge`, `blameHoverProvider`, `types`, `setupGit`
- `src/todo/` — `scanner.ts` (comment-tag scanning used by Todo Atlas)
- `src/watchers/` — only `gitWatcher.ts`. The task cache watchers (`{.vscode/tasks.json,*/.vscode/tasks.json}`, `{package.json,*/package.json}` — root + one level only) are created inline in `setupTask.ts`; the todo scan watcher lives in `setupTodo.ts`.
- `src/utils/` — `validator`, `opener`, `scmUtils`, `projectTypeDetector`, `pathUtils`, `confirm`, `logger`
- `webview/` — **separate npm workspace** (`"workspaces": ["webview"]`), React 19 + zustand + allotment + shiki + diff/node-diff3 + @tanstack/react-virtual + unplugin-icons (SVG icons via `@iconify/json`). Builds a single non-split JS bundle to `../out/webview/assets/main.js` (no code splitting — CSP nonce only covers the entry script). Webview source is organized by feature: `recent/`, `favorites/`, `tasks/`, `todos/`, `commit/`, `conflicts/`, `push/`, `rollback/`, `panel/`, `shared/`.
- `l10n/` — runtime localization (`bundle.l10n.zh-cn.json`)
- `package.nls.json` / `package.nls.zh-cn.json` — manifest NLS bundles

### Unified webview protocol
**One protocol for all four subsystems** (Project, Task, Git, Todo). Each `setup*` creates its own `MessageRouter` instance; webviews only ever talk to their own subsystem's router.

- Webview → extension: `RequestMessage { type: "request", id, command, params }` → `MessageRouter` dispatches to a registered handler → `ResponseMessage { type: "response", id, success, data?, error? }`.
- Extension → webview: `messageRouter.broadcastEvent(event, data)` fans out `EventMessage { type: "event", event, data }` to **all** registered webviews.
- `CommandType` / `EventType` unions in `protocol.ts` are git-centric but the router widens `command`/`event` to `string` so project/task/todo command and event names pass through unchanged. `CommandType` also carries the new-version command group (`getNewVersionContext` … `updateNewVersionPrompt`, handled in `newVersionHandlers.ts`), and `EventType` includes `switchTab` (commit-panel tab switching, e.g. `git-atlas.newVersion` → newVersion tab).
- Entry dispatch: `<div id="root">` carries `data-mode` + extra `data-*` attrs; `webview/src/main.tsx` reads `root.dataset.mode` and mounts the matching root component. Valid modes: `panel` (git log), `merge`, `conflicts`, `commit`, `push`, `rollback`, `recent`, `tasks`, `todos`, `favorites`.

### Data flow
Project mutations go through `storage.updateData(updater)` (serialized via an internal promise queue) → `storage.onDidChange` → `setupProject` broadcasts `projectDataChanged` → React recent/favorites views refetch. Window focus and `openMode`/`workbench.list.openMode` config changes are also wired to broadcast events. TaskService and TodoService do **not** follow this path — each persists to `globalState` (Todo also uses `workspaceState`) independently and emits its own `tasksChanged`/todo events.

### Multi-repo Git support
`RepoRegistry` (`repoScanner.scanRepos`) scans each workspace root + **1 level of direct child directories by default** (bounded depth — explicit performance contract). A user-triggered deep scan persists depth 2 (`root/a/b`, i.e. three path layers including the root) for subsequent rescans. Dot-directories and `node_modules`/`.git` are skipped; each repo gets its own `GitService` + `GitWatcher`. "Current repo" is switchable; `GitHandlerContext.gitService` is a getter aliasing `registry.getCurrent()` so handlers follow repo switches.

### Git virtual filesystem
The manifest declares a `git-atlas` fileSystemProvider scheme (see `src/webview/gitContentProvider.ts`). Diff/file-content views read from `git-atlas:` URIs — this is why `editSource`-style commands check `resourceScheme == 'git-atlas'`. Don't convert these URIs to `file:` URIs.

### Storage
- Key: `projectAtlas.data`, via `vscode.globalState`
- Structure: `{ version, recentProjects[], favoriteProjects[], groups[] }`, current version **2**
- Migration v1 → v2 splits `projects[]` into `recentProjects` + `favoriteProjects`. **Triggered by shape** (absence of `recentProjects`), not a version-bump check.
- Todo data lives in its own store (version 1): global list in `globalState`, per-project state in `workspaceState` — separate from `projectAtlas.data`.
- AI config lives under `projectAtlas.ai.*` (API key in SecretStorage under `projectAtlas.ai.apiKey`); legacy `gitAtlas.aiCommit.*` settings are migrated once at activation, idempotent via the `projectAtlas.ai.migrated` globalState flag.

## Critical Constraints

### Webview HTML & CSP
`src/webview/reactHtml.ts` generates the shared HTML shell. CSP:
`default-src 'none'; style-src ${cspSource} 'unsafe-inline'; font-src ${cspSource}; img-src ${cspSource} data:; script-src 'nonce-${nonce}'`.
- `style-src` deliberately includes `'unsafe-inline'` to allow React inline styles / emotion. This is intentional — do not remove it.
- `script-src` is strict: only the nonce-tagged entry `assets/main.js`. Never add more `<script>` tags or inline handlers.

### Icons (unplugin-icons, not font CSS)
React webviews render icons as **SVG components** via `unplugin-icons` + `@iconify/json` (see `webview/vite.config.ts`, `webview/src/icons.d.ts` declaring `~icons/*`). The extension **does not load codicon/devicon font CSS** into webviews, and `dependencies` in the root manifest is empty by design — `reactHtml.ts` notes `font-src` in the CSP is only a fallback. `projectTypeDetector.ts` still returns `iconSource: "codicon" | "devicon"` + an icon name, but that is now a **data label** the webview maps to an SVG component, not a font class.

### Project Type Detection
`src/utils/projectTypeDetector.ts` — 16 typed configs + `unknown` fallback. Scans **root directory only** (`fs.readdirSync`, no recursion — a header comment explicitly forbids recursive scanning; performance critical). Detection order in `PROJECT_TYPE_CONFIGS` (first match wins): electron → react → vue → typescript → javascript → java → python → cpp → csharp → go → rust → php → ruby → swift → kotlin → dart → unknown (codicon `vscode`). `getProjectTypeIcon()` runs on every project open/add.

### Dual List Sync
When updating a project's type, update **BOTH** `recentProjects` and `favoriteProjects` by path match (`projectService.ts` does this in `recordCurrentWorkspace` and `addProject`).

### Vite externals (extension bundle)
`out/extension.js` is a single CJS bundle. Externals (in root `vite.config.ts`): `vscode`, `/^node:/`, `path`, `fs`, `crypto`, `child_process`, `os`, `stream`, `util`, `zlib`.

## Patterns

### Service Layer (Project data)
```typescript
// All project mutations go through storage.updateData() (serialized queue)
await this.storage.updateData((data) => ({
  ...data,
  recentProjects: data.recentProjects.map(p => /* transform */),
}));
```
TaskService/TodoService do NOT follow this — each persists to `globalState` independently.

### Webview Communication
```typescript
// Extension -> Webview (broadcast to all registered webviews)
messageRouter.broadcastEvent("projectDataChanged", {});
// Webview -> Extension (formal request/response)
postMessage({ type: "request", id, command: "getRecentProjects", params: {} });
```

### Command Registration
```typescript
// In commands/*.ts — register("commandName", handlerFn)
// Command ID becomes: <namespace>.commandName  (project-atlas.* | task-atlas.* | todo-atlas.* | git-atlas.*)
```

### Dialogs in git webviews (webview-internal only)
Git panels never open native VS Code input/selection UI — no host `showQuickPick` / `showInputBox`, no `git.checkout`. Every prompt, picker and confirm is a webview dialog:
```typescript
const name = await requestPrompt({ title, confirmLabel, onSubmit }); // shared PromptDialog (null = cancel)
const ok = await requestConfirm({ title, message, confirmLabel });   // shared ConfirmDialog
```
- Both resolve through stores (`shared/store/prompt-store.ts`, `confirm-store.ts`); `<GlobalPromptDialog />` / `<GlobalConfirmDialog />` are mounted in the panel App and the commit App.
- Branch checkout decision lives in `shared/utils/branchCheckout.ts` (used by the branch tree and the repo-chip switcher `RepoBranchPopover`); upstream selection is the shared `UpstreamPickerDialog`.
- The branch right-click menu is one component for both hosts — `shared/components/BranchContextMenu.tsx`. The sidebar passes its store data and the panel error banner as props; the popover passes its own branch list, `repoPath`, its error bar and a reload callback (`onChanged`), and registers the menu element via `rootRef` so clicks inside it do not dismiss the popover. Add a menu item there, never in a host.
- The repo-chip switcher's list is the sidebar branch tree in popover form: it reuses the sidebar's tree builder (`shared/utils/branchTree.ts`) and stroke icons (`shared/components/BranchIcons.tsx`), and follows the same "group by directory" preference (`loadBranchGroupByDirectory`). Change the list's look in one place — BranchTree — and mirror it in `RepoBranchPopover.css`.
- A host-side entry point that needs a webview dialog focuses the view and broadcasts an event; if the view may not be mounted yet, stash the request on the host and let the webview drain it on mount (`showBranchSwitcher` + `consumePendingBranchSwitcher`, same shape as `focusCommit` + `consumePendingFocus`).
- Toast notifications (`showInfoNotification`) and host fallback confirms are the remaining native surfaces.

## Common Pitfalls

- **Localization: NLS vs L10n — different systems, do not mix.**
  - `package.json` `%key%` placeholders → **NLS**: `package.nls.json` (English default), `package.nls.zh-cn.json` (Chinese). Command titles, view names, config descriptions belong here.
  - `vscode.l10n.t("string")` runtime strings → **L10n**: `l10n/bundle.l10n.zh-cn.json`. Key is the English source, value is the Chinese translation. Only `zh-cn` exists (no `bundle.l10n.json` — English is the source string). Webviews fetch this bundle at runtime via the `getL10nBundle` request handled by `src/messages/l10nHandler.ts`.
  - **Never** put `command.*` NLS keys in the l10n bundle, and **never** put runtime strings in the NLS files.
- The commit panel has **three tabs** (commit / stash / newVersion). New-version-tab state lives in `webview/src/shared/store/new-version-store.ts`, separate from `commit-store`. (A fourth "release" tab for remote Release publishing is planned in `.docs/release-publish.md` but not yet implemented.)
- Quality gates are manual only: **no CI, no pre-commit hooks, no formatter**. Run `npm run lint` yourself; there is no webview lint. There is no typecheck gate for extension code (see "Type checking").
- `.codegraph/`, `.opencode/`, `.slim/`, `.docs/`, `.sisyphus/`, `screenshot/`, and `build/` are tooling/build artifacts or internal dirs — not part of the extension runtime. `.vscodeignore` excludes `.docs/`, `.sisyphus/`, `screenshot/`, `AGENTS.md`, source maps, and `**/*.ts` from the packaged `.vsix`.
- README is current (documents `projectAtlas.*` / `taskAtlas.*` / `todoAtlas.*` / `gitAtlas.*` config namespaces and all features including AI commit). Trust the README and the manifest together.
