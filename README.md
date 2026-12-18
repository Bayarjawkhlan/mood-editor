# mood-editor

An Orca plugin that gives Orca a real code editor: errors and warnings on each line, hover,
go to definition, completion and format on save, through the language servers on your machine.

**Status:** Phase 4 (TypeScript, JavaScript, Python with uv, Rust, TOML, Kotlin and Swift). See `docs/mood-editor-plan-review-design.md`
for the design decisions.

## What a Mood tab does

- Errors and warnings from TypeScript, plus ESLint or oxlint when the project uses them.
- Python errors from pyright (wrong imports, type errors) and Ruff's lint warnings.
- Rust errors from rust-analyzer and, in a trusted repo, clippy's warnings; clippy reruns each
  time the file is saved. TOML (`Cargo.toml`, `pyproject.toml`) errors from Taplo.
- Kotlin errors from JetBrains' kotlin-lsp and Swift errors from sourcekit-lsp, both in a trusted
  repo. ktlint (Kotlin) and SwiftLint (Swift) run when the tab opens and each time the file is
  saved, trusted or not.
- An Xcode project without a `buildServer.json` gets a notice with the command that writes one.
- While a server is still working, the status line says so (rust-analyzer: `indexing 40%`).
- Hover cards, signature help, and completion with auto-imports.
- Cmd+Click or F12 goes to a definition. A file in the same workspace opens in its own tab at the
  definition; a file outside it (a global TypeScript lib, pyright's typeshed stubs, a crate in
  `~/.cargo/registry/src`, Rust's standard library, a Swift SDK interface, or a Kotlin library's
  sources jar in `~/.gradle/caches`, for example) opens in a read-only peek.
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
For Rust it is the cargo workspace (`cargo locate-project --workspace`, run from the file's
folder), else the nearest `Cargo.toml`; for TOML, the Orca workspace folder. For Kotlin it is the
Gradle build: the topmost folder with `settings.gradle(.kts)`, else the nearest
`build.gradle(.kts)`. For Swift it is the nearest folder with a `Package.swift`, an `.xcodeproj`
or an `.xcworkspace`.
A crashed server restarts after 1 s, 5 s and 30 s, then gives up
and says so in the status line.

## Trust

A repository's own tools run code from that repository, so the first Mood tab in a repo asks
"Allow this repo to run its own tools?". The answer is stored per repository (git worktrees of
one repo share it). Until you allow it, the tab uses the global TypeScript only, with no ESLint,
oxlint or project formatter. For Python, pyright gets `python.pythonPath` set to the project's
`.venv/bin/python` (and so runs it to read `sys.path`) only once you allow it; before that it reads
the venv's `site-packages` as plain search paths, and Ruff runs from PATH with
`--untrusted-workspace`. rust-analyzer starts with build scripts, proc macros and clippy off
(all three compile and run the repo's code), and restarts with them on once you allow it; until
then, code that macros generate shows no types and only rust-analyzer's own errors appear.
`cargo metadata` still runs, so the repo's `.cargo/config.toml` and `rust-toolchain.toml` apply.
kotlin-lsp and sourcekit-lsp do not start until you allow it: kotlin-lsp's Gradle import runs the
build scripts (with import off it analyses nothing), SwiftPM compiles and runs `Package.swift`,
and a `buildServer.json` names a program to start. Until then a Kotlin or Swift tab has
highlighting, ktfmt or swift-format, and ktlint or SwiftLint, none of which runs the repo's code.
Run **Mood Editor: Ask again
which repos may run their own tools** to be asked again.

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
Mood tabs format when Orca saves them; other editors' saves are formatted through the
`editor.save.before` hook when no Mood tab has the file open.

## Settings and commands

| Setting | Default | |
| --- | --- | --- |
| Server cap | 6 | Language servers running at once; the least recently used one stops first. |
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
| TypeScript, JavaScript | `npm i -g typescript-language-server typescript@6` |
| ESLint | `npm i -g vscode-langservers-extracted` (the project brings `eslint`) |
| oxlint | the project's `oxlint`, or `npm i -g oxlint` |
| Formatters | the project's own `oxfmt`, `@biomejs/biome` or `prettier` |
| Python | `npm i -g pyright` (pyright-langserver), with the project's `.venv` from `uv sync` |
| Ruff | `uv tool install ruff`, or the project's own `ruff` in `.venv` |
| Rust | `rustup component add rust-analyzer clippy rustfmt rust-src` |
| TOML | `brew install taplo` |
| Kotlin | `brew install JetBrains/utils/kotlin-lsp`, and a JDK 17 or newer for Gradle |
| ktfmt, ktlint | `brew install ktfmt ktlint` |
| Swift | Xcode (`xcrun sourcekit-lsp`, `xcrun swift-format`) |
| SwiftLint | `brew install swiftlint` |
| Xcode projects | `brew install xcode-build-server`, then `xcode-build-server config` in the project |

`typescript@6` is the fallback when a project has no `typescript` of its own; TypeScript 7 ships
no `tsserver.js`.

kotlin-lsp runs on the JetBrains Runtime it ships with. Gradle import runs on `JAVA_HOME`, or else
the JDK `/usr/libexec/java_home` finds (17 first, then 21, then any newer). The first import of a
project downloads Gradle, its plugins and the dependencies, and leaves a Gradle daemon running, as
IntelliJ does; `gradle --stop` stops it.

`~/.cargo/bin/rust-analyzer` is rustup's proxy, which exists even when the component is not
installed; the tab then says to run `rustup component add rust-analyzer`. `rust-src` is what
Cmd+Click into the standard library opens.

## Develop

```sh
pnpm install
pnpm build            # bundles src/editor into editor/dist (committed: Orca does not build)
pnpm typecheck
pnpm test             # orca plugin test .
orca plugin validate .
orca plugin dev watch .   # loads the folder into Orca, streams logs, reloads on save
```

Run `pnpm watch` beside `orca plugin dev watch .` while editing the frame code.
