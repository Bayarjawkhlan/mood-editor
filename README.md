# mood-editor

An Orca plugin that gives Orca a real code editor: errors and warnings on each line, a Problems
panel, hover, go to definition, find references, completion and format on save, through the
language servers on your machine.

**Status:** Phase 6, ready for a first install (TypeScript, JavaScript, Python with uv, Rust, TOML,
Kotlin, Swift, JSON, CSS, SCSS, Less, HTML, YAML and Tailwind; Problems panel, status bar item, find
references). Every part is tested against the real language servers, but not yet inside Orca: see
[First run in Orca](#first-run-in-orca) and [Known limits](#known-limits). See
`docs/mood-editor-plan-review-design.md` for the design decisions.

## Install

Needs the Orca desktop app 1.4.257 or newer with plugins turned on (Settings → Plugins → **Turn on
plugins**). The editor runs in an isolated frame, so browser clients open these files in Source.
Install the language servers you want from [Toolchain](#toolchain); a missing one shows its install
command in the tab.

From Git:

```sh
orca plugin install https://github.com/Bayarjawkhlan/mood-editor --approve <fingerprint>
```

Run it once without `--approve`: Orca stops with `approval_required`, lists the access the plugin
asks for (it runs its own worker and opens files in your workspaces) and prints the command again
with the fingerprint, which is bound to this version and its files. Orca installs the newest
`vX.Y.Z` tag, or else the default branch; add `@<tag-or-branch>` after the repository
(`Bayarjawkhlan/mood-editor@main`) to pick another. `orca plugin update` keeps it current.

From a folder, for development:

```sh
git clone https://github.com/Bayarjawkhlan/mood-editor && cd mood-editor
orca plugin dev load .                     # prints the --approve command to re-run
orca plugin dev load . --approve <fingerprint>
orca plugin logs local.mood-editor         # the worker's log
orca plugin dev unload .                   # remove it again
```

A development folder loads as `local.mood-editor` and takes over from an installed copy. Settings →
Plugins → **Development folders…** does the same without a terminal. `editor/dist` is committed, so
neither way needs `pnpm install` or a build.

## What a Mood tab does

- Errors and warnings from TypeScript, plus ESLint or oxlint when the project uses them.
- Python errors from pyright (wrong imports, type errors) and Ruff's lint warnings.
- Rust errors from rust-analyzer and clippy's warnings, in a trusted repo; clippy reruns each
  time the file is saved. TOML (`Cargo.toml`, `pyproject.toml`) errors from Taplo.
- Kotlin errors from JetBrains' kotlin-lsp and Swift errors from sourcekit-lsp, both in a trusted
  repo. ktlint (Kotlin) and SwiftLint (Swift) run when the tab opens and each time the file is
  saved, trusted or not.
- JSON, JSONC, CSS, SCSS, Less, HTML and YAML errors from `vscode-json-language-server`,
  `vscode-css-language-server`, `vscode-html-language-server` (it checks the CSS and JavaScript
  inside a page, not the markup) and `yaml-language-server`, which in a trusted repo also fetches
  schemas from the JSON Schema Store for files it recognises (GitHub workflows, compose files).
- Tailwind class completion and hover in CSS, HTML, TypeScript and JavaScript files, in a trusted
  repo that has a `tailwind.config.*` or `tailwindcss` in a `package.json`. Its suggestions join the
  main server's in one list, and its lint findings show with the others.
- An Xcode project without a `buildServer.json` gets a notice with the command that writes one.
- While a server is still working, the status line says so (rust-analyzer: `indexing 40%`).
- Hover cards, signature help, and completion with auto-imports.
- Shift+F12 lists the references to the symbol at the cursor under the editor: each file, the line
  number and the line's text, with the symbol marked. Clicking one moves to it, in this tab or in
  its own tab (or a read-only peek outside the workspace). Escape or **Close** hides the list.
- Cmd+Click or F12 goes to a definition. A file in the same workspace opens in its own tab at the
  definition; a file outside it (a global TypeScript lib, pyright's typeshed stubs, a crate in
  `~/.cargo/registry/src`, Rust's standard library, a Swift SDK interface, or a Kotlin library's
  sources jar in `~/.gradle/caches`, for example) opens in a read-only peek. A peek shows only a
  file that this tab's own definition or references answer named, and reads only the lines around
  the target.
  Files in `node_modules`, `.venv`, `site-packages`, Python's stdlib, TypeScript's `lib.*.d.ts`,
  `~/.cargo/registry/src`, `~/.cargo/git/checkouts`, the toolchain's `lib/rustlib/src`,
  `~/.gradle/caches`, `~/.m2/repository`, SwiftPM checkouts (`.build/checkouts`, DerivedData's
  `SourcePackages/checkouts`), Xcode's SDKs and toolchains, and files outside the workspace open
  read-only.
- Format on save: Python with `ruff format`; Rust with `rustfmt`; TOML with `taplo fmt`; Kotlin
  with `ktfmt`; Swift with `swift-format`; TypeScript with the project's oxfmt, Biome or Prettier,
  or the language server.
- When the file changes on disk while you type, both sets of changes are merged line by line;
  where they touch the same lines, your typing wins.
- Code colours are the [Ocean theme](https://github.com/Bayarjawkhlan/orca-ocean-theme)'s, dark and
  light, with brackets coloured by depth (not in TOML, Kotlin or Swift). They stay Ocean's under
  another Orca theme, because Orca gives a plugin editor the app's colours but not the code colours.
- Each tab is highlighted from its first paint, before the language server answers, and its
  overlays (peeks, hover cards, the completion list, the search panel, the references list) take
  Orca's app colours.

## Problems panel and status bar

The **Problems** panel in the right sidebar lists errors, warnings and info for the focused
workspace, grouped by file with counts; **All workspaces** widens it. Clicking a problem opens its
file at that line. It covers:

- every file open in a Mood tab, from all of its servers and linters;
- files a server reports on its own without a tab. Of the servers here only rust-analyzer does so:
  in a trusted repo, cargo check (clippy) reports the whole workspace after each save.

TypeScript, pyright and the rest report only open files. Asking them to check the whole project
(tsserver's project-wide check, pyright's `workspace` diagnostic mode) costs minutes of CPU on a
large repo, so the panel does not. A problem's file must be inside an Orca workspace to open.

The status bar item shows the focused workspace's language servers (`TS ✓ · Py indexing ·
Rust ✗`); hovering it lists each with its details, and pressing it restarts them. Orca has no
command that opens a plugin's panel, so the item cannot open the Problems panel; the panel has its
own restart button and says which servers are missing.

## How it works

The editor tab is CodeMirror 6 in an isolated frame. Orca never tells that frame which file it
shows, so the plugin's worker finds the file by its content: the frame sends a hash and size, and
the worker looks for the one file with that content, starting with the focused workspace. When it
can't decide, the tab stays in single-file mode (highlighting only), says why, and offers
**Choose file…**; the choice sticks to the tab. Files over 2 MB or 50,000 lines stay in
single-file mode.

The worker starts one language server per server root and language. For TypeScript the root is
the topmost folder with `pnpm-workspace.yaml`, a `tsconfig.json` or `package.json` workspaces,
so a monorepo gets one server. For Python it is the uv workspace root (a `pyproject.toml` with
`[tool.uv.workspace]`), else the nearest `pyproject.toml`, `pyrightconfig.json` or `setup.py`.
JSON, CSS, HTML and YAML use the Orca workspace folder, and Tailwind the same root as TypeScript.
For Rust it is the cargo workspace (`cargo locate-project --workspace` on the nearest
`Cargo.toml`, run from outside the repo so its `rust-toolchain.toml` picks nothing), else the
nearest `Cargo.toml`; for TOML, the Orca workspace folder. For Kotlin it is the
Gradle build: the topmost folder with `settings.gradle(.kts)`, else the nearest
`build.gradle(.kts)`. For Swift it is the nearest folder with a `Package.swift`, an `.xcodeproj`
or an `.xcworkspace`.
A crashed server restarts after 1 s, 5 s and 30 s, then gives up
and says so in the status line; one that has not answered `initialize` within 60 s counts as
crashed. Each server runs in its own process group, which is stopped with it (tsserver included),
and when the worker stops every group is signalled within about a second.

## Trust

A repository's own tools run code from that repository, so the first Mood tab in a repo asks
"Allow this repo to run its own tools?". The answer is stored per repository (git worktrees of
one repo share it). Until you allow it, the tab uses the global TypeScript only, with no ESLint,
oxlint or project formatter. For Python, pyright gets `python.pythonPath` set to the project's
`.venv/bin/python` (and so runs it to read `sys.path`) only once you allow it; before that it reads
the venv's `site-packages` as plain search paths, and Ruff runs from PATH with
`--untrusted-workspace`.
rust-analyzer, kotlin-lsp and sourcekit-lsp do not start until you allow it. rust-analyzer runs
`cargo metadata` and `rustc -vV` in the repo, so the repo's `rust-toolchain.toml` picks which
binaries run (it can name a toolchain folder inside the repo) and its `.cargo/config.toml` can wrap
`rustc`; once allowed, build scripts, proc macros and clippy run too. kotlin-lsp's Gradle import
runs the build scripts (with import off it analyses nothing), SwiftPM compiles and runs
`Package.swift`, and a `buildServer.json` names a program to start. Until then a Rust, Kotlin or
Swift tab has highlighting, rustfmt, ktfmt or swift-format, and ktlint or SwiftLint, none of which
runs the repo's code: rustfmt runs from outside the repo (rustup picks its toolchain by the working
folder) and is handed the repo's `rustfmt.toml`, and SwiftLint waits for trust when the repo's
`.swiftlint.yml` names a `parent_config` or `child_config` URL, which SwiftLint would download.
The Tailwind server loads the project's Tailwind config and `tailwindcss` package, so it starts only
in a trusted repo. The JSON, CSS, HTML and YAML servers run no project code, but a file can name a
schema URL (`$schema`, a `# yaml-language-server: $schema=` line); until you allow the repo, those
URLs and the YAML schema store are not fetched, and schemas load from disk only.
A changed answer restarts every server of the repo, idle ones included, and a server is never
reused under the other answer.
The question is asked from the Mood tab itself: the tab is the plugin's own code, so the worker
takes its **Allow** as the answer, and anything that could run script in that frame could answer
too. Run **Mood Editor: Ask again which repos may run their own tools** to be asked again.

## Format on save

Python files format with `ruff format`: the project's `.venv/bin/ruff` in a trusted repo, else
`ruff` from PATH, with the project's Ruff config either way.

Rust files format with `rustfmt --emit stdout --edition <edition>`, the edition read from the
package's `Cargo.toml` (or its workspace's, when it inherits it), as `cargo fmt` would pass it;
`rustfmt.toml` is found from the file's folder upwards. Without `rustfmt`, rust-analyzer formats.
TOML files format with `taplo fmt -` and the nearest `.taplo.toml`, else through Taplo's server.

Kotlin files format with `ktfmt --kotlinlang-style` (four spaces, the style ktlint checks), with
the project's `.editorconfig` applied; without `ktfmt`, kotlin-lsp formats. Swift files format with
`xcrun swift-format format` and the nearest `.swift-format`; without one, swift-format keeps the
file's own indentation instead of its default of two spaces.

For TypeScript, the formatter comes from the config file nearest the file: `.oxfmtrc.json` or `oxfmt.config.*` for oxfmt,
`biome.json(c)` for Biome, a Prettier config (or `prettier` in `package.json`) for Prettier. The
binary must be in the project's `node_modules/.bin`. With no config, the language server formats.
JSON, CSS, SCSS, Less, HTML and YAML follow the same rule: oxfmt and Prettier format all of them,
Biome JSON and CSS, and otherwise their language server does. Lockfiles (`package-lock.json`,
`pnpm-lock.yaml`, `Cargo.lock` and the like) are never formatted.
Mood tabs format when Orca saves them; other editors' saves are formatted through the
`editor.save.before` hook when no Mood tab has the file open. A Mood tab tells the worker when it
closes; one that has not checked in for 45 s no longer counts as open.
Only a Mood tab can ask for trust, so the first Source save that skips the project's formatter in a
repo you have not answered for shows a desktop notification saying so; the log names every one.

## Settings and commands

| Setting | Default | |
| --- | --- | --- |
| Server cap | 6 | Language servers running at once; the least recently used one stops first, and its tabs say so until you type in one or click its status line. Servers that gave up do not count. |
| Format on save | on | |
| Extra PATH | empty | Folders searched before PATH, separated by `:`, commas or new lines. |

Commands: **Mood Editor: Restart language servers**, **Mood Editor: Ask again which repos may
run their own tools**.

## Toolchain

The plugin starts tools from PATH and never downloads them. Orca starts plugin workers without
a login shell, so the worker adds nvm's default Node, `~/Library/pnpm/bin`, `~/.local/bin`,
`~/.cargo/bin` and Homebrew to PATH itself.

| Tool | Install |
| --- | --- |
| Node (for the npm servers) | nvm's default Node, Homebrew's `node`, or any Node on PATH |
| TypeScript, JavaScript | `npm i -g typescript-language-server typescript@6` |
| ESLint | `npm i -g vscode-langservers-extracted` (the project brings `eslint`) |
| oxlint | the project's `oxlint`, or `npm i -g oxlint` |
| Formatters | the project's own `oxfmt`, `@biomejs/biome` or `prettier` |
| Python | `npm i -g pyright` (pyright-langserver), with the project's `.venv` from `uv sync` |
| uv | `curl -LsSf https://astral.sh/uv/install.sh \| sh` (or `brew install uv`) |
| Ruff | `uv tool install ruff`, or the project's own `ruff` in `.venv` |
| rustup | `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \| sh` |
| Rust | `rustup component add rust-analyzer clippy rustfmt rust-src` |
| TOML | `brew install taplo` |
| Kotlin | `brew install JetBrains/utils/kotlin-lsp` |
| JDK for Gradle import | `brew install --cask zulu@17` (any JDK 17 or newer) |
| ktfmt, ktlint | `brew install ktfmt ktlint` |
| Swift | Xcode (`xcrun sourcekit-lsp`, `xcrun swift-format`) |
| SwiftLint | `brew install swiftlint` |
| Xcode projects | `brew install xcode-build-server`, then `xcode-build-server config` in the project |
| JSON, CSS, SCSS, Less, HTML | `npm i -g vscode-langservers-extracted` |
| YAML | `npm i -g yaml-language-server` |
| Tailwind | `npm i -g @tailwindcss/language-server` (with the project's `tailwindcss`; for Tailwind 4 without it, the server's bundled copy) |
| Running the tests | `npm i -g eslint oxlint prettier` as well: the tests link them into their fixture projects |

A test skips the part whose tool is missing and prints `skipped` with the reason.

`typescript@6` is the fallback when a project has no `typescript` of its own; TypeScript 7 ships
no `tsserver.js`.

kotlin-lsp runs on the JetBrains Runtime it ships with. Gradle import runs on `JAVA_HOME`, or else
the JDK `/usr/libexec/java_home` finds (17 first, then 21, then any newer). The first import of a
project downloads Gradle, its plugins and the dependencies, and leaves a Gradle daemon running, as
IntelliJ does; `gradle --stop` stops it.

`~/.cargo/bin/rust-analyzer` is rustup's proxy, which exists even when the component is not
installed; the tab then says to run `rustup component add rust-analyzer`. `rust-src` is what
Cmd+Click into the standard library opens.

## Known limits

- No rename, and no code actions or quick fixes.
- Local workspaces only. A file on an SSH host or a paired machine opens in single-file mode (highlighting only), as do files over 2 MB or 50,000 lines.
- The Orca desktop app only: browser clients open these files in Source.
- Only one plugin can claim a file extension; another editor plugin for `.ts`, `.py` and the rest
  clashes with this one.
- A Mood tab has 700 ms to format before Orca saves (Orca waits 1 s for the tab). A formatter past
  that is skipped and the file saves as typed; the next save tries again. ktfmt starts a JVM, about
  0.4 s on an idle Mac, so a busy machine can miss it. A Source tab's save hook has 1.6 s.
- The Problems panel lists open files only, except rust-analyzer's workspace-wide clippy run.
- Rust, Kotlin, Swift and Tailwind need the repo to be trusted, and a Kotlin project's first Gradle import
  needs the network and takes minutes.
- All of it is tested against the real language servers through Orca's test host, not inside the
  Orca window. These still need a person in Orca (the checklist below covers them):
  - Phase 0: a type error in a `.tsx` file is underlined within 2 s and hover shows it; how long
    locating takes in a large repo (`locate (...) in N ms` in the log).
  - Phase 1: format on save inside Orca's 1 s flush wait, and undo after it; Cmd+Click opening
    another file in its own tab; completion with auto-import; the trust prompt, once per repo.
  - Phase 2: a wrong import and a type error in a uv project; Cmd+Click into an installed package
    opens a read-only peek.
  - Phase 3: in `mood-code/apps/desktop/src-tauri`, Cmd+Click into a `tauri` crate item and a
    clippy warning after a save.
  - Phase 4: an Android Kotlin file and an iOS Swift file show errors and Cmd+Click works; the
    Xcode `buildServer.json` notice.
  - Phase 5: clicking a problem in the Problems panel, the status bar item and its restart, the
    references list, Orca's theme colours in light and dark, Tailwind completion.
  - Phase 6: an install from Git into a fresh Orca profile.
  - Review fixes: two Mood tabs of one file typing in turn (no `upload` lines in the log); a
    paste of over 64 KiB; Prettier formatting a CRLF file; closing a Mood tab and then saving the
    file from a Source tab (it formats); with more worktrees open than the server cap, a stopped
    tab stays stopped until you type or click its status line; quitting Orca leaves no
    `tsserver` or language server running (`pgrep -fl language-server`).

## First run in Orca

About 10 minutes. Keep `orca plugin logs local.mood-editor` open in a terminal; each step that
fails leaves a line there.

1. Load: `orca plugin dev load ~/Documents/projects/mood-editor`, then re-run the command it prints
   with `--approve <fingerprint>`.
2. TypeScript, in mood-code: open a `.tsx` file and pick the **Mood Editor** tab beside Source. It is
   highlighted at once. Answer **Allow** to the trust question. Type `const n: number = 'x'`: a red
   underline within 2 s, and hover shows the message. Cmd+Click an import from another file: it
   opens in its own tab. Shift+F12 on a symbol lists its references. Break the indentation and press
   Cmd+S: it saves formatted, and Cmd+Z undoes the format.
3. Problems panel (right sidebar): the error from step 2 is listed, and clicking it jumps to the
   line. The **Mood** status bar item shows `TS ✓`; pressing it restarts the servers.
4. Python, in a uv project: `import nothere` and `x: int = "a"` both show. Cmd+Click an installed
   package's import opens a read-only peek. Cmd+S formats with Ruff.
5. Rust, in `mood-code/apps/desktop/src-tauri`: allow the repo; the status line shows
   `indexing N%`. Cmd+Click a `tauri::` item opens a peek into `~/.cargo/registry`. Write
   `if v.len() == 0 {}` and save: clippy's `len_zero` warning appears. In `Cargo.toml`, a broken
   table header is a Taplo error.
6. Kotlin, in an Android project: before you allow the repo, ktlint warns about `fun   f( )`; after
   you allow it, the first Gradle import takes minutes, then `val s: Int = "x"` is an error and
   Cmd+Click works. Cmd+S formats with ktfmt.
7. Swift, in an iOS project: without a `buildServer.json` the tab shows the command that writes one.
   Run it, allow the repo, and `let s: Int = "x"` is an error; Cmd+Click works; Cmd+S formats with
   swift-format.
8. JSON, CSS, YAML: a trailing comma in `package.json`, `colr: red` in a `.css` file and an unknown
   key in `.github/workflows/*.yml` (in a trusted repo, since the schema comes from the schema
   store) each show a problem. In a Tailwind project, `class="bg-` offers
   completions.
9. Switch Orca between light and dark: the tab, hover cards and completion list follow.
10. Remove it: `orca plugin dev unload ~/Documents/projects/mood-editor`.

## Develop

```sh
pnpm install
pnpm build            # bundles src/editor into editor/dist (committed: Orca does not build)
pnpm typecheck
pnpm test             # orca plugin test .
orca plugin validate .
orca plugin check .   # renders the Problems panel and checks each editor entry
orca plugin dev watch .   # loads the folder into Orca, streams logs, reloads on save
```

Run `pnpm watch` beside `orca plugin dev watch .` while editing the frame code.

An install from Git copies every tracked file, and Orca has no ignore list for installs, so keep
build output, caches and fixtures out of Git. `tests/ship.test.ts` holds the tracked files to
Orca's limits (2,000 files, 50 MiB, 10 MiB per entry, 1 MiB per transpiled `.ts`) and checks that
the worker and the panel import nothing from npm. The plugin is 85 files and 3.2 MiB today.

`editor/dist/main.js.map` (1.5 MiB) ships on purpose. The bundle is minified, so without the map a
frame error in an installed copy points at `main.js:1`; with it, DevTools (`orca plugin dev
inspect`) shows the line in `src/editor`. It holds no source text and no absolute paths.
