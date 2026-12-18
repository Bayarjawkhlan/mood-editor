/** @jsxImportSource orca */
import {
  Badge,
  Callout,
  Collapsible,
  EmptyState,
  IconButton,
  List,
  ListItem,
  Row,
  Skeleton,
  Stack,
  Switch,
  Text,
  atom,
  on,
  plugin,
  read,
  set,
  type IconName,
  type PanelContext
} from 'orca'
import type { DiagnosticItem, ProblemCounts, ProblemFile, ProblemsResult, ProblemsScope, Severity } from '../protocol.ts'

const allWorkspaces = atom('allWorkspaces', false, { persist: 'plugin' })
const result = atom<ProblemsResult | null>(null)
const failure = atom<string | null>(null)

const ICONS: Record<Severity, IconName> = { error: 'error', warning: 'warning', info: 'info', hint: 'info' }

// A label prop holds at most 1 KiB, and tsserver's messages can run to many lines.
const MAX_TITLE = 300

let asked = 0

async function refresh(scope: ProblemsScope = read(allWorkspaces) ? 'all' : 'workspace'): Promise<void> {
  const ask = ++asked
  try {
    const answer = await plugin.request('problems', { scope })
    if (ask === asked) {
      set(result, answer)
      set(failure, null)
    }
  } catch (error) {
    if (ask === asked) {
      set(failure, error instanceof Error ? error.message : String(error))
    }
  }
}

function openProblem(file: ProblemFile, item: DiagnosticItem): Promise<unknown> {
  return plugin.request('problems.open', { path: file.path, range: item.range }).catch((error: unknown) => {
    set(failure, error instanceof Error ? error.message : String(error))
  })
}

async function restart(): Promise<void> {
  await plugin.request('restart', {})
  await refresh()
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('problems.changed', () => void refresh()),
    on('workspace.changed', () => void refresh())
  )
  void refresh()
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

function summary(counts: ProblemCounts): string {
  const parts = [plural(counts.error, 'error'), plural(counts.warning, 'warning')]
  if (counts.info > 0) {
    parts.push(`${counts.info} info`)
  }
  return parts.join(', ')
}

function titleOf(item: DiagnosticItem): string {
  const line = item.message.split('\n')[0]
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line
}

function placeOf(item: DiagnosticItem): string {
  const where = `Line ${item.range.start.line + 1}, column ${item.range.start.character + 1}`
  const by = [item.source, item.code].filter(Boolean).join(' ')
  return by ? `${where} · ${by}` : where
}

function FileProblems({ file }: { file: ProblemFile }) {
  return (
    <Collapsible title={file.label} description={summary(file.counts)} defaultOpen>
      <List label={file.label}>
        {file.items.map((item, index) => (
          <ListItem
            key={`${index}`}
            title={titleOf(item)}
            description={placeOf(item)}
            icon={ICONS[item.severity]}
            onPress={() => openProblem(file, item)}
          />
        ))}
      </List>
    </Collapsible>
  )
}

export default function Problems() {
  const data = read(result)
  const all = read(allWorkspaces)
  const error = read(failure)
  const down = (data?.servers ?? []).filter((server) => server.state === 'failed' || server.state === 'missing')
  const where = all ? 'all workspaces' : (data?.workspace?.name ?? 'this workspace')
  return (
    <Stack gap="sm">
      <Row justify="between">
        <Row gap="xs">
          <Badge tone={data && data.counts.error > 0 ? 'danger' : 'neutral'}>{plural(data?.counts.error ?? 0, 'error')}</Badge>
          <Badge tone={data && data.counts.warning > 0 ? 'warning' : 'neutral'}>
            {plural(data?.counts.warning ?? 0, 'warning')}
          </Badge>
        </Row>
        <IconButton icon="refresh" label="Restart language servers" variant="ghost" onPress={restart} />
      </Row>
      <Switch
        label="All workspaces"
        checked={all}
        onChange={(next) => {
          set(allWorkspaces, next)
          void refresh(next ? 'all' : 'workspace')
        }}
      />
      {error ? (
        <Callout tone="danger" title="Could not read the problems">
          <Text size="sm">{error}</Text>
        </Callout>
      ) : null}
      {down.length > 0 ? (
        <Callout tone="warning" title="Some language servers are not running">
          {down.map((server) => (
            <Text key={`${server.id}:${server.root}`} size="sm">
              {server.name}: {server.detail ?? server.state}
            </Text>
          ))}
        </Callout>
      ) : null}
      {data === null ? (
        error ? null : <Skeleton lines={3} label="Loading problems" />
      ) : data.files.length === 0 ? (
        <EmptyState icon="check" title={`No problems in ${where}`} description="Open files in Mood tabs to check them." />
      ) : (
        data.files.map((file) => <FileProblems key={file.path} file={file} />)
      )}
      {data?.truncated ? (
        <Text muted size="xs">
          Only the first {data.files.reduce((sum, file) => sum + file.items.length, 0)} problems are listed.
        </Text>
      ) : null}
      <Text muted size="xs">
        Lists the files open in Mood tabs, plus the files rust-analyzer's cargo check reports in a trusted repo.
      </Text>
    </Stack>
  )
}
