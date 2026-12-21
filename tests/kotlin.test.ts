// Drives the real kotlin-lsp, ktfmt and ktlint through the worker's requests, as a Mood tab
// would, in a minimal Gradle Kotlin/JVM project. kotlin-lsp's first Gradle import downloads
// Gradle, the Kotlin plugin and the stdlib, so it needs the network once; later runs use
// ~/.gradle. Each part is skipped when its tool is missing.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mountWorker, test } from 'orca/testing'
import { applyEdits } from '../src/diff.ts'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import {
  type Opened,
  assertFormatsWithoutDeadline,
  assertNoChildren,
  definitionWhenIndexed,
  fixture,
  formatOnTime,
  gradleDaemons,
  hostFor,
  itemsOf,
  query,
  sleep,
  statusOf,
  stopNewGradleDaemons,
  until
} from './support.ts'

const PATH = toolPath()
const kotlinLspInstalled = findExecutable('kotlin-lsp', PATH) !== null
const ktfmtInstalled = findExecutable('ktfmt', PATH) !== null
const ktlintInstalled = findExecutable('ktlint', PATH) !== null

// Gradle import and indexing take about a minute on a warm ~/.gradle, several on a cold one.
const IMPORT_MS = 300_000

const AREA = ['package shapes', '', 'fun area(width: Int, height: Int): Int = width * height', ''].join('\n')

const USE = [
  'package shapes',
  '',
  'fun total(): Int {',
  '    val size: Int = area(2, 3)',
  '    val wrong: Int = "three"',
  '    val numbers = listOf(size)',
  '    return size + wrong + numbers.size',
  '}',
  ''
].join('\n')

const MESSY = 'package shapes\n\nfun   lint( ) : Int = 1\n'
const MESSY_FIXED = 'package shapes\n\nfun lint(): Int = 1\n'

const UGLY = 'package shapes\n\nfun   double( value:Int ):Int{\nreturn value*2 }\n'
const UGLY_FORMATTED = 'package shapes\n\nfun double(value: Int): Int {\n    return value * 2\n}\n'

function gradleProject(): string {
  return fixture('mood-kt-', {
    'settings.gradle.kts': 'rootProject.name = "shapes"\n',
    'build.gradle.kts': 'plugins {\n    kotlin("jvm") version "2.1.0"\n}\n\nrepositories {\n    mavenCentral()\n}\n',
    'src/main/kotlin/shapes/Area.kt': AREA,
    'src/main/kotlin/shapes/Use.kt': USE,
    'src/main/kotlin/shapes/Messy.kt': MESSY,
    'src/main/kotlin/shapes/Ugly.kt': UGLY
  })
}

const fromKtlint = (item: { source?: string }) => item.source === 'ktlint'

test('Kotlin untrusted: no kotlin-lsp and no Gradle, but ktlint on open and ktfmt on save', async () => {
  const root = gradleProject()
  const daemons = gradleDaemons()
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const messy = (await worker.request('open', query(MESSY), { panel: 'kotlin' })) as Opened
    assert.equal(messy.mode, 'language')
    assert.equal(messy.path, join(root, 'src/main/kotlin/shapes/Messy.kt'))
    assert.equal(messy.root, root)
    assert.equal(messy.languageId, 'kotlin')
    assert.equal(messy.trust, 'ask')
    assert.equal(statusOf(worker, messy.fileId, 'kotlin-lsp')?.state, 'untrusted')

    if (ktlintInstalled) {
      const items = await until(() => {
        const all = itemsOf(worker, messy.fileId).filter(fromKtlint)
        return all.length > 0 ? all : null
      }, 60_000)
      const signature = items.find((item) => item.code === 'standard:function-signature')
      assert.ok(signature, JSON.stringify(items))
      assert.equal(signature.severity, 'warning')
      assert.equal(signature.range.start.line, 2)
      assert.equal(statusOf(worker, messy.fileId, 'ktlint')?.state, 'ready')
    } else {
      console.log('skipped ktlint: ktlint is not on PATH')
    }

    if (ktfmtInstalled) {
      const ugly = (await worker.request('open', query(UGLY), { panel: 'kotlin' })) as Opened
      const formatted = (await formatOnTime(worker, () =>
        worker.request('format', {
          fileId: ugly.fileId,
          options: { tabSize: 2, insertSpaces: true }
        })
      )) as { edits: never[]; by?: string; skipped?: string } | null
      if (formatted) {
        assert.equal(formatted.by, 'ktfmt', formatted.skipped)
        assert.equal(applyEdits(UGLY, formatted.edits), UGLY_FORMATTED)
      }
      await worker.request('close', { fileId: ugly.fileId })
      const saved = await formatOnTime(worker, () =>
        worker.hooks.fire('editor.save.before', {
          workspaceId: 'w1',
          path: 'src/main/kotlin/shapes/Ugly.kt',
          text: UGLY
        })
      )
      if (saved) {
        assert.equal(saved.kind === 'continue' ? saved.event.text : '', UGLY_FORMATTED)
      }
      if (!formatted || !saved) {
        const file = join(root, 'src/main/kotlin/shapes/Ugly.kt')
        const request = { workspaceRoot: root, root, file, text: UGLY, trusted: false, path: PATH }
        await assertFormatsWithoutDeadline(request, 'ktfmt', UGLY_FORMATTED)
      }
    } else {
      console.log('skipped ktfmt: ktfmt is not on PATH')
    }

    await sleep(3000)
    assert.deepEqual([...gradleDaemons().keys()].filter((pid) => !daemons.has(pid)), [], 'no Gradle daemon started')
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-4000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

test('allowing the repo starts kotlin-lsp: Gradle import, type error, definitions across files and into the stdlib jar', async () => {
  if (!kotlinLspInstalled) {
    console.log('skipped: kotlin-lsp is not on PATH')
    return
  }
  const root = gradleProject()
  const daemons = gradleDaemons()
  const host = hostFor(root)
  const worker = await mountWorker(main, { host })
  const started = Date.now()
  try {
    const use = (await worker.request('open', query(USE), { panel: 'kotlin' })) as Opened
    await worker.request('trust', { fileId: use.fileId, allow: true })
    const typeError = await until(
      () => itemsOf(worker, use.fileId).find((item) => /type mismatch/i.test(item.message)),
      IMPORT_MS
    )
    console.log(`kotlin-lsp type error after ${Math.round((Date.now() - started) / 1000)} s`)
    assert.equal(typeError.severity, 'error')
    assert.equal(typeError.range.start.line, 4)
    const mismatches = itemsOf(worker, use.fileId).filter((item) => /type mismatch/i.test(item.message))
    assert.equal(mismatches.length, 1, 'a pushed and a pulled copy of one error count once')

    const progress = worker.posts.flatMap((entry) =>
      entry.event === 'status' && (entry.payload as { progress?: string }).progress
        ? [(entry.payload as { progress: string }).progress]
        : []
    )
    console.log(`progress seen: ${[...new Set(progress)].slice(0, 8).join(', ') || 'none'}`)

    // Cmd+Click on `area` lands in the other file, which opens as a tab.
    const intoArea = await definitionWhenIndexed(worker, use.fileId, 3, 21)
    assert.equal(fileURLToPath(intoArea.uri), join(root, 'src/main/kotlin/shapes/Area.kt'))
    assert.deepEqual(await worker.request('navigate', { fileId: use.fileId, uri: intoArea.uri, range: intoArea.range }), {
      opened: 'tab'
    })
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'w1', path: 'src/main/kotlin/shapes/Area.kt' }])

    // `listOf` is in the stdlib's sources jar in ~/.gradle/caches: a read-only peek into the jar.
    const intoStdlib = await definitionWhenIndexed(worker, use.fileId, 5, 20)
    assert.match(intoStdlib.uri, /^jar:.*kotlin-stdlib-[^/]*-sources\.jar!\//)
    const peek = (await worker.request('navigate', { fileId: use.fileId, uri: intoStdlib.uri, range: intoStdlib.range })) as {
      opened: string
      text: string
      path: string
    }
    assert.equal(peek.opened, 'peek')
    assert.match(peek.text, /fun <T> listOf\(/)
    console.log(`stdlib definition: ${peek.path}`)

    if (ktlintInstalled) {
      const messy = (await worker.request('open', query(MESSY), { panel: 'kotlin' })) as Opened
      await until(() => itemsOf(worker, messy.fileId).some((item) => item.code === 'standard:function-signature'), 60_000)
      writeFileSync(join(root, 'src/main/kotlin/shapes/Messy.kt'), MESSY_FIXED)
      await until(() => !itemsOf(worker, messy.fileId).some((item) => item.code === 'standard:function-signature'), 60_000)
    }
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-6000))
    throw error
  } finally {
    await worker.deactivate()
    await assertNoChildren()
    const stopped = stopNewGradleDaemons(daemons)
    console.log(`stopped ${stopped.length} Gradle daemon(s) the import started`)
  }
  await sleep(2000)
  assert.deepEqual([...gradleDaemons().keys()].filter((pid) => !daemons.has(pid)), [], 'no Gradle daemon is left running')
})
