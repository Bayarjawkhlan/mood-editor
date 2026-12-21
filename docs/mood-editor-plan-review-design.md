# mood-editor plan review: design decisions

This is a review of `~/Documents/orca-scratch/mood-editor-plan.md` (2026-12-18), the plan for an Orca plugin that gives Orca a real code editor. A trusted worker starts language servers from PATH, and a CodeMirror 6 editor runs in an isolated frame. The review settled six gaps:

- Language servers start at the root the language defines (pnpm, Cargo, uv or Gradle workspace).
- A tab whose file the plugin can't find tells the user so and lets them pick the file.
- Mood tabs format in place before saving. Source tabs keep the save hook.
- A cap on how many language servers run at once, with least-recently-used eviction.
- Rename and quick fixes are out of scope.
- Every repo asks once before it may run its own code.

The plan's phases still apply, with the changes listed under **Changes to the plan**. The questions this review did not reach are listed under **Open threads** as recommendations, not decisions.

## Terms

| Term | Meaning | Avoid |
| --- | --- | --- |
| Mood tab | A file tab showing the mood-editor custom editor (CodeMirror in the isolated frame). | custom editor tab, frame tab |
| Source tab | Orca's own built-in editor view of a file. | default editor, Monaco tab |
| workspace | An Orca workspace: one worktree or folder that Orca lists with `workspace.list`. | project, repo |
| locate | The worker step that finds which file on disk a Mood tab shows, since the frame never gets the path. | resolve, match |
| server root | The folder a language server process is started for; one process per (server root, server). | project root |
| single-file mode | A Mood tab with syntax highlighting only and no language server, used when locate cannot decide. | fallback mode, offline mode |
| navigation intent | The path and range the worker remembers for 30 s after it calls `editor.open`, so the new Mood tab can claim them without locate. | pending open |
| trusted workspace | A workspace where mood-editor may run code the repo itself provides: its own `typescript`, ESLint config and plugins, Rust build scripts and proc macros, Gradle scripts. | safe folder, allowed project |

## Why

The request was: "review this plan and what other things are needed". The plan is solid on the Orca API facts, the hard part (finding the file path) and what to copy from mood-code. But it left a few things open that shape the worker's core:

- how big a language server's scope is
- what happens when finding the path fails
- how format on save behaves in Mood tabs
- how much memory servers may use across agent worktrees
- how edits reach files that aren't open
- whether opening a file may run the repo's code

## Locked decisions

### Server root: the root the language itself defines

Pick the topmost root the language defines inside the workspace:

| Language | Server root |
| --- | --- |
| TypeScript | the folder with `pnpm-workspace.yaml` or a root `tsconfig.json` |
| Rust | the root that `cargo locate-project --workspace` returns |
| Python | the uv workspace root |
| Kotlin | the Gradle settings root |

Fall back to the nearest marker only when none of these exists. This replaces step 4 of the plan's section 3.

| Option | User experience | Correctness | Risk | Recurring cost |
| --- | --- | --- | --- | --- |
| A. Nearest marker (the plan as written) | mixed | poor | mixed | poor |
| **B. Topmost root the language defines** | **good** | **good** | **mixed** | **good** |
| C. Always the Orca workspace folder | mixed | mixed | mixed | good |

Every server in the stack already handles a root that holds several projects:

- tsserver loads each `tsconfig.json` under one process.
- rust-analyzer reads the whole Cargo workspace.
- pyright reads one `pyproject.toml`.

So B gives one process per repo per language, and Cmd+Click works across packages.

- **A lost:** in a pnpm or NestJS monorepo it starts one TypeScript server per package (0.3–0.8 GB each), and Cmd+Click between packages fails because no single server sees both sides.
- **C lost:** it breaks when one workspace folder holds several unrelated projects, because no single root config covers them.
- **B's weakest axis is risk:** the first open in a very large monorepo indexes the whole repo, so the first errors come slower. This is a speed cost, not a break.

### Rename and code actions: out of scope

v1 has no rename and no code actions: no quick fixes, no organize imports, no "add missing import" action. The answer was "no need quick fix and renaming". This goes further than every offered option, so no row of the table is the decision.

| Option | User experience | Correctness | Risk | Recurring cost |
| --- | --- | --- | --- | --- |
| A. Worker applies the `WorkspaceEdit`: posted edits to Mood tabs, atomic disk writes elsewhere | good | good | mixed | good |
| B. Open every affected file in a tab and apply the edit there | poor | mixed | good | poor |
| C. Rename and code actions only inside the current file | poor | good | good | good |
| Chosen: neither rename nor code actions in v1 | — | — | — | — |

Nothing in v1 writes a file other than the one being saved. This removes the hardest part of Phase 5: Source tabs with unsaved edits that the worker can't see.

- **A lost:** the feature itself was dropped, so A's disk writes are not needed.
- **B lost:** a large rename opens a tab for every file and runs locate for each one.
- **C lost:** single-file rename and code actions were dropped along with the rest.

Consequences:

- Phase 5's exit check ("renaming a TypeScript symbol updates every file that uses it") no longer applies and needs a new one (see Changes to the plan).
- Auto-import from completion still works if completion applies the item's `additionalTextEdits`. Those edits touch only the current file.

### Trust: ask once for every repo

The first time a file opens in a repo, the Mood tab asks whether mood-editor may run the repo's own code.

| Option | User experience | Correctness | Risk | Recurring cost |
| --- | --- | --- | --- | --- |
| A. Trust every local workspace | good | good | poor | good |
| B. Trust a list of folders, ask elsewhere | mixed | good | good | good |
| **C. Ask once for every repo, wherever it lives** | **mixed** | **good** | **good** | **good** |

How it works:

- **Until the user answers, and after "no"**, the repo still gets limited features:
  - errors from the global `typescript` and pyright
  - rust-analyzer with build scripts and proc macros off
  - no ESLint
  - no Gradle sync for kotlin-lsp
- **Saving the answer.** Keep it in the plugin's private `storage`, keyed by the repo's git common directory. That way every agent worktree of one repo shares one answer, which fits "once per repo". This key is an inference, not something decided in the review.
- **The weakest axis is user experience.** The user's own repos ask once too, and until the first answer, errors come from the global tools, which can disagree with the repo's versions.

Why the others lost:

- **A lost:** opening any file in a cloned repo would run its code, with no prompt.
- **B was recommended and not chosen.** It never asks for folders on the list, but a list is one more setting to keep right, and it guesses where repos live.

## Routine choices

- **When locate can't decide** (Q2, B): the Mood tab goes into single-file mode and shows a thin bar: "Language features off: can't tell which file this is".
  - The bar has a **Choose file…** button that lists the tied candidates, or a path search in the focused workspace when there are none.
  - The choice sticks to that tab and counts as a navigation intent for it.
  - This covers new empty files and the same file in several agent worktrees.
- **Format on save** (Q3, B):
  - **Mood tabs:** a Mood tab asks the worker for formatting edits before it saves and applies them in CodeMirror as small edits, so the cursor, scroll and undo stay put.
  - **Source tabs:** the `editor.save.before` hook skips paths that a Mood tab has open and formats only Source tab saves.
  - **One formatter:** both paths call one worker formatter module that returns edits, so their output is identical.
- **How many servers may run** (Q4, B): idle timeouts as in the plan, plus a cap on live servers.
  - The cap is a plugin setting, default 6.
  - When a new server would pass the cap, the worker stops the least recently used server that has no visible Mood tab. Its tabs start it again when they get focus.
  - The status shows "indexing" while a server restarts.

## Verified facts

These were checked against `orca plugin types` from Orca 1.4.313 on 2026-12-18.

- **No path in the frame.** The frame host API has no method or event that gives a tab's file path. Locate stays necessary.
- **Settings and storage exist:**
  - `settings.get` and `settings.set` read and write settings the plugin owns. Use these for the server cap, format on save and turning a language on or off.
  - `storage.get`, `storage.set` and `storage.delete` give a private JSON store. Use it for trust answers.
- **Events.** The frame can subscribe to `workspace.created`, `workspace.removed`, `workspace.changed`, `agent.status.changed` and `editor.typography.changed`.
  - `agent.status.changed` (an agent finished or is working) is a useful moment to re-check open files for changes on disk, on top of file watching.
  - `workspace.removed` is the moment to stop that worktree's servers right away.
- **Theme.** The frame theme gives only `colorScheme: "light" | "dark"`. Full color sync with Orca's editor theme is not available through this API. Ship a light and a dark CodeMirror theme and switch on `colorScheme`.

## Changes to the plan

1. **Section 3, step 4:** use the server root rule above in place of "nearest marker".
2. **Section 3:** add the single-file bar and **Choose file…** (Phase 0 can stay without it; add it in Phase 1).
3. **Section 4, Server lifecycle:**
   - Add the server cap with least-recently-used eviction.
   - Stop a workspace's servers on `workspace.removed`.
4. **Section 4:** add a "Trust" subsection with the ask-once prompt and the limited features an untrusted repo gets.
5. **Phase 1:** split format on save into the Mood tab path (edits in CodeMirror) and the Source tab path (hook), behind one formatter.
6. **Phase 5:**
   - Remove "rename across files" and "quick fixes (code actions)".
   - Replace the exit check, for example: "Find references on a NestJS service lists its uses in every app of the monorepo, and the Problems panel shows the workspace's errors."
7. **Section 8 Decisions:** add rows for server root, trust, rename and code actions out of scope, and the server cap.

## Risks

- **Slow first open.** A topmost server root in a very large monorepo slows the first diagnostics while the whole repo indexes.
- **Wrong file picked.** If the user picks the wrong candidate in **Choose file…**, the tab shows that file's errors. It is a visible choice, not a hidden guess.
- **Double formatting.** The save hook must know exactly which paths a Mood tab owns. If that bookkeeping drifts, a Mood tab save could be formatted twice, or a Source tab save not at all.
- **Cold start after eviction.** Going back to a worktree whose server was stopped means a cold start. rust-analyzer can take 30 s or more on a Tauri app.
- **Trust prompts and global tools.** Every repo, the user's own included, shows one trust prompt. Until it's answered, the global tools' versions can disagree with the repo's own.
- **No IDE refactors.** With no rename or code actions, mood-editor stays short of a full IDE for refactoring. That work stays in Cursor.

## Deferred

The trust storage key (git common directory) is an inference. Revisit it if worktrees of one repo should be trusted separately.

## Open threads

The review ended before these came up. Each is a gap in the plan, with a recommendation, not a decision.

- **Server crashes and orphan processes:**
  - **Problem:** the plan kills servers in `deactivate()` but says nothing about a server that crashes, or about servers left running when Orca itself crashes.
  - **Recommendation:**
    - Restart a crashed server with backoff (1 s, 5 s, 30 s, then give up and show it in the status).
    - Start each server in its own process group.
    - Have each server watch the worker's PID and exit when the worker is gone. Most servers accept a parent process id in `initialize`.
- **ESLint and oxlint wiring:**
  - **Problem:** the plan says "oxlint or ESLint errors" without saying how they are wired in.
  - **Recommendation:**
    - Run `vscode-eslint-language-server` (from `vscode-langservers-extracted`, already on the install list) as a second server beside tsserver.
    - Use oxlint's own language server (`oxc_language_server`) when the project uses oxlint.
    - Both are repo code, so both need trust.
- **Syntax highlighting per language:**
  - **Problem:** CodeMirror has official Lezer grammars for TypeScript, Python, Rust, JSON, CSS, HTML and YAML, but not for Swift, Kotlin or TOML.
  - **Recommendation:**
    - Use `@codemirror/legacy-modes` for Swift, Kotlin (the `clike` mode) and TOML.
    - Add LSP semantic tokens later if they look poor.
    - Load each grammar on demand to stay under the size limit.
- **Theme:** see Verified facts. Theme sync is light/dark only and should move from Phase 5 to Phase 0, since a white editor in a dark Orca is the first thing anyone sees.
- **Settings:** declare the plugin's settings from day one:
  - server cap
  - format on save on or off
  - languages turned on
  - extra PATH entries
- **Test strategy:**
  - **Problem:** the plan names `tests/` but no strategy.
  - **Recommendation, in three layers:**
    1. vitest unit tests for LSP framing, project TypeScript lookup, server root detection and locate scoring (ported from mood-code's Rust tests where they exist).
    2. One integration test per server that spawns the real binary on a fixture project and checks one diagnostic. Skip it when the binary is missing.
    3. `orca plugin test` for the editor–worker bridge, modelled on PHPantom's `tests/editor/bridge.test.ts`.
- **Large files:**
  - **Problem:** nothing in the plan guards against big generated files.
  - **Recommendation:** above about 2 MB or 50k lines, open in single-file mode with a note, since minified bundles and lockfiles would stall the server and CodeMirror.
- **Keybindings inside the frame:**
  - **Problem:** Cmd+S, Cmd+F, Cmd+P and Cmd+Shift+F must either reach Orca or be handled in the frame.
  - **Recommendation:** list which ones CodeMirror keeps and confirm in Phase 0 that the others still reach Orca from an isolated frame.
- **Release scope:** consider shipping a TypeScript-only release after Phase 1's exit check, before the other languages, so daily use starts after about one week instead of three.
- **Phase 0 threshold:** the plan measures locate time but sets no target. Suggest a target of under 300 ms in the focused workspace for a repo the size of mood-code. If it misses, stop, as the plan already says.
