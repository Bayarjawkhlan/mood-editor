import { existsSync, realpathSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { findExecutable } from '../env.ts'
import { projectTypescript, typescriptRoot } from '../roots.ts'

export type ServerDef = {
  id: string
  name: string
  command: string
  args: string[]
  install: string
  extensions: Record<string, string>
  root(workspaceRoot: string, file: string): string
  initializationOptions(workspaceRoot: string, file: string, path: string): unknown
}

const typescript: ServerDef = {
  id: 'typescript',
  name: 'typescript-language-server',
  command: 'typescript-language-server',
  args: ['--stdio'],
  install: 'npm i -g typescript-language-server typescript@6',
  extensions: {
    '.ts': 'typescript',
    '.mts': 'typescript',
    '.cts': 'typescript',
    '.tsx': 'typescriptreact',
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.jsx': 'javascriptreact'
  },
  root: typescriptRoot,
  initializationOptions(workspaceRoot, file, path) {
    const project = projectTypescript(workspaceRoot, file)
    const fallback = globalTsserver(path)
    return {
      hostInfo: 'mood-editor',
      tsserver: {
        ...(project ? { path: join(project, 'tsserver.js') } : {}),
        ...(fallback ? { fallbackPath: fallback } : {})
      }
    }
  }
}

export const SERVERS: ServerDef[] = [typescript]

export function serverFor(file: string): { def: ServerDef; languageId: string } | null {
  const extension = extname(file)
  for (const def of SERVERS) {
    const languageId = def.extensions[extension]
    if (languageId) {
      return { def, languageId }
    }
  }
  return null
}

export function extensionsForHint(hint: string): Set<string> {
  const def = SERVERS.find((server) => server.id === hint) ?? typescript
  return new Set(Object.keys(def.extensions))
}

// TypeScript 7 ships no tsserver.js, so the fallback is the TypeScript installed beside the
// language server itself (the README installs typescript@6 globally for this).
function globalTsserver(path: string): string | null {
  const cli = findExecutable('typescript-language-server', path)
  if (!cli) {
    return null
  }
  try {
    const packageDir = dirname(dirname(realpathSync(cli)))
    const candidate = join(dirname(packageDir), 'typescript/lib/tsserver.js')
    return existsSync(candidate) ? candidate : null
  } catch {
    return null
  }
}
