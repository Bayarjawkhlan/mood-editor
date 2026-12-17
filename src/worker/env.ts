import { accessSync, constants, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

// Orca starts the worker without a login shell, so version managers and Homebrew are often
// missing from PATH. These are the places the toolchain in the README installs to.
export function toolPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const dirs = [
    ...(env.PATH ?? '').split(delimiter),
    nvmBin(home),
    join(home, 'Library/pnpm/bin'),
    join(home, '.local/bin'),
    join(home, '.cargo/bin'),
    join(home, '.bun/bin'),
    join(home, '.volta/bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ]
  const seen = new Set<string>()
  return dirs.filter((dir): dir is string => !!dir && !seen.has(dir) && !!seen.add(dir)).join(delimiter)
}

// The extra PATH setting: entries split by `:`, commas or new lines, `~` for the home folder,
// searched before everything else.
export function withExtraPath(path: string, extra: string, home = homedir()): string {
  const dirs = extra
    .split(/[\n,:]+/)
    .map((dir) => dir.trim())
    .filter(Boolean)
    .map((dir) => (dir === '~' ? home : dir.startsWith('~/') ? join(home, dir.slice(2)) : dir))
  const seen = new Set<string>()
  return [...dirs, ...path.split(delimiter)].filter((dir) => !!dir && !seen.has(dir) && !!seen.add(dir)).join(delimiter)
}

export function findExecutable(name: string, path: string): string | null {
  for (const dir of path.split(delimiter)) {
    if (!dir) {
      continue
    }
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // not in this directory
    }
  }
  return null
}

function nvmBin(home: string): string | undefined {
  const versions = join(home, '.nvm/versions/node')
  let installed: string[]
  try {
    installed = readdirSync(versions).filter((name) => /^v\d+\.\d+\.\d+$/.test(name))
  } catch {
    return undefined
  }
  if (installed.length === 0) {
    return undefined
  }
  const wanted = nvmDefault(home)
  const match = wanted ? installed.filter((name) => name === wanted || name.startsWith(`${wanted}.`)) : []
  const pick = newest(match.length > 0 ? match : installed)
  return join(versions, pick, 'bin')
}

function nvmDefault(home: string): string | undefined {
  try {
    const alias = readFileSync(join(home, '.nvm/alias/default'), 'utf8').trim()
    return /^v?\d/.test(alias) ? (alias.startsWith('v') ? alias : `v${alias}`) : undefined
  } catch {
    return undefined
  }
}

function newest(names: string[]): string {
  const key = (name: string) => name.slice(1).split('.').map(Number)
  return [...names].sort((a, b) => {
    const [x, y] = [key(a), key(b)]
    for (let i = 0; i < 3; i++) {
      if (x[i] !== y[i]) {
        return y[i] - x[i]
      }
    }
    return 0
  })[0]
}
