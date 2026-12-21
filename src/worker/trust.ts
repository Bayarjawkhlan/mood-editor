import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export type TrustAnswer = 'allow' | 'deny'

type Storage = {
  get(key: string): Promise<unknown>
  set(key: string, value: Record<string, TrustAnswer>): Promise<void>
}

const STORAGE_KEY = 'trust'

// Every worktree of a repo shares its git common dir, so one answer covers all agent worktrees.
// A folder outside git is its own key.
export function trustKey(folder: string): string {
  return gitCommonDir(folder) ?? folder
}

export function gitCommonDir(folder: string): string | null {
  for (let dir = folder; ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git')
    const kind = kindOf(dotGit)
    if (kind === 'dir') {
      return dotGit
    }
    if (kind === 'file') {
      return worktreeCommonDir(dotGit, dir)
    }
    if (dirname(dir) === dir) {
      return null
    }
  }
}

// A linked worktree's .git file names its private git dir, whose `commondir` points back at
// the main repo's .git.
function worktreeCommonDir(dotGitFile: string, dir: string): string | null {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitFile, 'utf8'))
    if (!match) {
      return null
    }
    const gitDir = resolve(dir, match[1].trim())
    try {
      const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
      return isAbsolute(common) ? common : resolve(gitDir, common)
    } catch {
      return gitDir
    }
  } catch {
    return null
  }
}

function kindOf(path: string): 'dir' | 'file' | null {
  try {
    const stat = statSync(path)
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null
  } catch {
    return null
  }
}

export class TrustStore {
  // Writes read the stored answers and write them back, so they run one at a time.
  private writes: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: Storage) {}

  async get(key: string): Promise<TrustAnswer | null> {
    await this.writes
    const answers = await this.all()
    return answers[key] ?? null
  }

  set(key: string, answer: TrustAnswer): Promise<void> {
    return this.write(async () => {
      const answers = await this.all()
      await this.storage.set(STORAGE_KEY, { ...answers, [key]: answer })
    })
  }

  clear(): Promise<void> {
    return this.write(() => this.storage.set(STORAGE_KEY, {}))
  }

  private write(task: () => Promise<void>): Promise<void> {
    const next = this.writes.then(task)
    this.writes = next.catch(() => {})
    return next
  }

  private async all(): Promise<Record<string, TrustAnswer>> {
    const value = await this.storage.get(STORAGE_KEY).catch(() => null)
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {}
    }
    const answers: Record<string, TrustAnswer> = {}
    for (const [key, answer] of Object.entries(value)) {
      if (answer === 'allow' || answer === 'deny') {
        answers[key] = answer
      }
    }
    return answers
  }
}
