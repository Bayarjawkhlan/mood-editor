import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  cargoEdition,
  projectTypescript,
  pythonRoot,
  pythonVenv,
  rustRoot,
  sitePackages,
  typescriptRoot
} from '../src/worker/roots.ts'

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'mood-roots-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

test('a pnpm monorepo gets one root for every package', () => {
  const root = tree({
    'pnpm-workspace.yaml': 'packages: [apps/*]',
    'apps/api/package.json': '{}',
    'apps/api/tsconfig.json': '{}',
    'apps/api/src/main.ts': ''
  })
  assert.equal(typescriptRoot(root, join(root, 'apps/api/src/main.ts')), root)
})

test('a root tsconfig makes the workspace folder the root', () => {
  const root = tree({ 'tsconfig.json': '{}', 'packages/a/package.json': '{}', 'packages/a/index.ts': '' })
  assert.equal(typescriptRoot(root, join(root, 'packages/a/index.ts')), root)
})

test('unrelated projects in one folder each get their own root', () => {
  const root = tree({ 'one/package.json': '{}', 'one/a.ts': '', 'two/tsconfig.json': '{}', 'two/b.ts': '' })
  assert.equal(typescriptRoot(root, join(root, 'one/a.ts')), join(root, 'one'))
  assert.equal(typescriptRoot(root, join(root, 'two/b.ts')), join(root, 'two'))
})

test('the nearest project typescript wins', () => {
  const root = tree({
    'node_modules/typescript/lib/tsserver.js': '',
    'apps/web/node_modules/typescript/lib/tsserver.js': '',
    'apps/web/src/main.ts': ''
  })
  assert.equal(projectTypescript(root, join(root, 'apps/web/src/main.ts')), join(root, 'apps/web/node_modules/typescript/lib'))
})

const CARGO_WORKSPACE = '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n\n[workspace.package]\nedition = "2021"\n'

function crate(name: string, edition: string): string {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\n${edition}\n\n[dependencies]\n`
}

test('a cargo workspace gets one Rust root for every member', () => {
  const root = tree({
    'Cargo.toml': CARGO_WORKSPACE,
    'crates/core/Cargo.toml': crate('core', 'edition.workspace = true'),
    'crates/core/src/lib.rs': '',
    'crates/app/Cargo.toml': crate('app', 'edition = "2024"'),
    'crates/app/src/main.rs': ''
  })
  assert.equal(rustRoot(root, join(root, 'crates/core/src/lib.rs')), root)
  assert.equal(rustRoot(root, join(root, 'crates/app/src/main.rs')), root)
})

test('without cargo the nearest Cargo.toml is the Rust root', () => {
  const root = tree({ 'Cargo.toml': CARGO_WORKSPACE, 'crates/core/Cargo.toml': crate('core', ''), 'crates/core/src/lib.rs': '' })
  assert.equal(rustRoot(root, join(root, 'crates/core/src/lib.rs'), '/nowhere'), join(root, 'crates/core'))
  const loose = tree({ 'scratch/a.rs': '' })
  assert.equal(rustRoot(loose, join(loose, 'scratch/a.rs'), '/nowhere'), loose)
})

test("rustfmt gets the package's edition, inherited from the workspace when it says so", () => {
  const root = tree({
    'Cargo.toml': CARGO_WORKSPACE,
    'crates/core/Cargo.toml': crate('core', 'edition.workspace = true'),
    'crates/app/Cargo.toml': crate('app', 'edition = "2024"'),
    'crates/old/Cargo.toml': crate('old', ''),
    'crates/table/Cargo.toml': crate('table', 'edition = { workspace = true }')
  })
  assert.equal(cargoEdition(join(root, 'crates/core/src/lib.rs'), root), '2021')
  assert.equal(cargoEdition(join(root, 'crates/app/src/main.rs'), root), '2024')
  assert.equal(cargoEdition(join(root, 'crates/old/src/lib.rs'), root), '2015')
  assert.equal(cargoEdition(join(root, 'crates/table/src/lib.rs'), root), '2021')
  assert.equal(cargoEdition(join(root, 'loose.rs'), join(root, 'crates')), null)
})

const UV_WORKSPACE = '[project]\nname = "mono"\n\n[tool.uv.workspace]\nmembers = ["packages/*"]\n'

test('a uv workspace gets one Python root for every member', () => {
  const root = tree({
    'pyproject.toml': UV_WORKSPACE,
    'packages/core/pyproject.toml': '[project]\nname = "core"\n',
    'packages/core/src/core/a.py': ''
  })
  assert.equal(pythonRoot(root, join(root, 'packages/core/src/core/a.py')), root)
})

test('without a uv workspace the nearest Python project marker is the root', () => {
  const root = tree({
    'services/api/pyproject.toml': '[project]\nname = "api"\n',
    'services/api/app/main.py': '',
    'scripts/pyrightconfig.json': '{}',
    'scripts/tool.py': '',
    'loose/x.py': ''
  })
  assert.equal(pythonRoot(root, join(root, 'services/api/app/main.py')), join(root, 'services/api'))
  assert.equal(pythonRoot(root, join(root, 'scripts/tool.py')), join(root, 'scripts'))
  assert.equal(pythonRoot(root, join(root, 'loose/x.py')), root)
})

test('a file in a virtualenv belongs to the project around it', () => {
  const root = tree({
    'pyproject.toml': '[project]\nname = "app"\n',
    '.venv/pyvenv.cfg': 'home = /usr/bin\n',
    '.venv/bin/python': '',
    '.venv/lib/python3.13/site-packages/pkg/pyproject.toml': '',
    '.venv/lib/python3.13/site-packages/pkg/__init__.py': ''
  })
  assert.equal(pythonRoot(root, join(root, '.venv/lib/python3.13/site-packages/pkg/__init__.py')), root)
  assert.equal(pythonVenv(root, root), join(root, '.venv'))
  assert.deepEqual(sitePackages(join(root, '.venv')), [join(root, '.venv/lib/python3.13/site-packages')])
})

test('a member without its own venv uses the one above it', () => {
  const root = tree({ '.venv/bin/python': '', 'packages/core/pyproject.toml': '' })
  assert.equal(pythonVenv(root, join(root, 'packages/core')), join(root, '.venv'))
  assert.equal(pythonVenv(join(root, 'packages'), join(root, 'packages/core')), null)
})
