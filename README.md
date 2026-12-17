# mood-editor

An Orca plugin that gives Orca a real code editor: errors and warnings on each line, hover,
go to definition, completion and format on save, through the language servers on your machine.

**Status:** Phase 0 (TypeScript and JavaScript; errors and warnings only). See
`docs/mood-editor-plan-review-design.md` for the design decisions.

## How it works

The editor tab is CodeMirror 6 in an isolated frame. Orca never tells that frame which file it
shows, so the plugin's worker finds the file by its content: the frame sends a hash and size, and
the worker looks for the one file with that content, starting with the focused workspace. When it
can't decide, the tab stays in single-file mode (highlighting only) and says why.

The worker starts one language server per server root and language. For TypeScript the root is
the topmost folder with `pnpm-workspace.yaml`, a `tsconfig.json` or `package.json` workspaces,
so a monorepo gets one server. At most 6 servers run at once; the least recently used one stops
first.

## Toolchain

The plugin starts tools from PATH and never downloads them. Orca starts plugin workers without
a login shell, so the worker adds nvm's default Node, `~/Library/pnpm/bin`, `~/.local/bin`,
`~/.cargo/bin` and Homebrew to PATH itself.

| Language | Install |
| --- | --- |
| TypeScript, JavaScript | `npm i -g typescript-language-server typescript@6` |

`typescript@6` is the fallback when a project has no `typescript` of its own; TypeScript 7 ships
no `tsserver.js`.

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
