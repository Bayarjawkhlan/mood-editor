// Drives the real sourcekit-lsp, swift-format and SwiftLint through the worker's requests, as a
// Mood tab would, in a two-file SwiftPM package. Each part is skipped when its tool is missing.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mountWorker, test } from 'orca/testing'
import { applyEdits } from '../src/diff.ts'
import { findExecutable, toolPath, xcrunFind } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import { trustKey } from '../src/worker/trust.ts'
import {
  type Opened,
  assertFormatsWithoutDeadline,
  assertNoChildren,
  definitionWhenIndexed,
  fixture,
  formatOnTime,
  hostFor,
  itemsOf,
  query,
  sleep,
  statusOf,
  until
} from './support.ts'

const PATH = toolPath()
const sourcekitInstalled = xcrunFind('sourcekit-lsp', PATH) !== null
const swiftFormatInstalled = xcrunFind('swift-format', PATH) !== null
const swiftlintInstalled = findExecutable('swiftlint', PATH) !== null

const AREA = ['public func area(width: Int, height: Int) -> Int {', '    return width * height', '}', ''].join('\n')

const USE = [
  'public func total(input: Any) -> Int {',
  '    let size: Int = area(width: 2, height: 3)',
  '    let wrong: Int = "three"',
  '    print(size)',
  '    return size + wrong + (input as! Int)',
  '}',
  ''
].join('\n')

const USE_FIXED = USE.replace(' + (input as! Int)', '')

// Indented by four, so swift-format keeps four without a .swift-format, whatever the tab sends.
const UGLY = 'public func  double( value:Int )->Int{\n    return value*2}\n'
const UGLY_FORMATTED = 'public func double(value: Int) -> Int {\n    return value * 2\n}\n'

function swiftPackage(): string {
  return fixture('mood-swift-', {
    'Package.swift': [
      '// swift-tools-version:5.9',
      'import PackageDescription',
      '',
      'let package = Package(name: "Shapes", targets: [.target(name: "Shapes")])',
      ''
    ].join('\n'),
    'Sources/Shapes/Area.swift': AREA,
    'Sources/Shapes/Use.swift': USE,
    'Sources/Shapes/Ugly.swift': UGLY
  })
}

const fromSwiftLint = (item: { source?: string }) => item.source === 'SwiftLint'

test('Swift untrusted: no sourcekit-lsp, but SwiftLint on open and swift-format on save', async () => {
  const root = swiftPackage()
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const use = (await worker.request('open', query(USE), { panel: 'swift' })) as Opened
    assert.equal(use.mode, 'language')
    assert.equal(use.path, join(root, 'Sources/Shapes/Use.swift'))
    assert.equal(use.root, root)
    assert.equal(use.languageId, 'swift')
    assert.equal(use.trust, 'ask')
    assert.equal(use.notice, undefined, 'a SwiftPM package needs no buildServer.json')
    assert.equal(statusOf(worker, use.fileId, 'sourcekit-lsp')?.state, 'untrusted')

    if (swiftlintInstalled) {
      const cast = await until(() => itemsOf(worker, use.fileId).find(fromSwiftLint), 30_000)
      assert.equal(cast.code, 'force_cast')
      assert.equal(cast.severity, 'error')
      assert.deepEqual(cast.range.start, { line: 4, character: 33 })
    } else {
      console.log('skipped SwiftLint: swiftlint is not on PATH')
    }

    if (swiftFormatInstalled) {
      const ugly = (await worker.request('open', query(UGLY), { panel: 'swift' })) as Opened
      const formatted = (await formatOnTime(worker, () =>
        worker.request('format', {
          fileId: ugly.fileId,
          options: { tabSize: 2, insertSpaces: true }
        })
      )) as { edits: never[]; by?: string; skipped?: string } | null
      if (formatted) {
        assert.equal(formatted.by, 'swift-format', formatted.skipped)
        assert.equal(applyEdits(UGLY, formatted.edits), UGLY_FORMATTED)
      }
      await worker.request('close', { fileId: ugly.fileId })
      const saved = await formatOnTime(worker, () =>
        worker.hooks.fire('editor.save.before', { workspaceId: 'w1', path: 'Sources/Shapes/Ugly.swift', text: UGLY })
      )
      if (saved) {
        assert.equal(saved.kind === 'continue' ? saved.event.text : '', UGLY_FORMATTED)
      }
      if (!formatted || !saved) {
        const file = join(root, 'Sources/Shapes/Ugly.swift')
        const request = { workspaceRoot: root, root, file, text: UGLY, trusted: false, path: PATH }
        await assertFormatsWithoutDeadline(request, 'swift-format', UGLY_FORMATTED)
      }
    } else {
      console.log('skipped swift-format: xcrun swift-format is not installed')
    }

    // Long enough for sourcekit-lsp to report the type error, had it started.
    await sleep(5000)
    assert.ok(!itemsOf(worker, use.fileId).some((item) => /cannot convert/i.test(item.message)))
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-4000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

test('allowing the repo starts sourcekit-lsp: type error, definitions across files and into the SDK, SwiftLint reruns on save', async () => {
  if (!sourcekitInstalled) {
    console.log('skipped: sourcekit-lsp is not installed (Xcode)')
    return
  }
  const root = swiftPackage()
  const host = hostFor(root)
  const worker = await mountWorker(main, { host })
  try {
    const use = (await worker.request('open', query(USE), { panel: 'swift' })) as Opened
    await worker.request('trust', { fileId: use.fileId, allow: true })
    const typeError = await until(() => itemsOf(worker, use.fileId).find((item) => /cannot convert/i.test(item.message)))
    assert.equal(typeError.severity, 'error')
    assert.equal(typeError.range.start.line, 2)

    // Cmd+Click on `area` lands in the other file, which opens as a tab.
    const intoArea = await definitionWhenIndexed(worker, use.fileId, 1, 22)
    assert.equal(fileURLToPath(intoArea.uri), join(root, 'Sources/Shapes/Area.swift'))
    assert.deepEqual(await worker.request('navigate', { fileId: use.fileId, uri: intoArea.uri, range: intoArea.range }), {
      opened: 'tab'
    })
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'w1', path: 'Sources/Shapes/Area.swift' }])

    // `print` is in the Swift module's generated interface, outside the workspace: a read-only peek.
    const intoSdk = await definitionWhenIndexed(worker, use.fileId, 3, 5)
    const peek = (await worker.request('navigate', { fileId: use.fileId, uri: intoSdk.uri, range: intoSdk.range })) as {
      opened: string
      text: string
      path: string
    }
    assert.equal(peek.opened, 'peek')
    assert.match(peek.text, /func print\(/)
    console.log(`SDK definition: ${peek.path}`)

    if (swiftlintInstalled) {
      await until(() => itemsOf(worker, use.fileId).some(fromSwiftLint), 30_000)
      writeFileSync(join(root, 'Sources/Shapes/Use.swift'), USE_FIXED)
      await until(() => !itemsOf(worker, use.fileId).some((item) => item.code === 'force_cast'), 30_000)
    }
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-6000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

test('an Xcode project without buildServer.json shows the notice with the command to run', async () => {
  const root = fixture('mood-xcode-', {
    'Foo.xcodeproj/': '',
    'Foo/ContentView.swift': 'import SwiftUI\n\nstruct ContentView: View {\n    var body: some View { Text("Hi") }\n}\n'
  })
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const view = (await worker.request('open', query('import SwiftUI\n\nstruct ContentView: View {\n    var body: some View { Text("Hi") }\n}\n'), {
      panel: 'swift'
    })) as Opened
    assert.equal(view.mode, 'language')
    assert.equal(view.root, root)
    assert.match(view.notice ?? '', /no buildServer\.json/)
    assert.match(view.notice ?? '', /brew install xcode-build-server && xcode-build-server config -project Foo\.xcodeproj -scheme <scheme>/)

    writeFileSync(join(root, 'buildServer.json'), '{}')
    await worker.request('close', { fileId: view.fileId })
    const again = (await worker.request('open', query('import SwiftUI\n\nstruct ContentView: View {\n    var body: some View { Text("Hi") }\n}\n'), {
      panel: 'swift'
    })) as Opened
    assert.equal(again.notice, undefined)
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

test('trust for a Swift package is stored per repo, so a trusted one starts sourcekit-lsp at once', async () => {
  if (!sourcekitInstalled) {
    console.log('skipped: sourcekit-lsp is not installed (Xcode)')
    return
  }
  const root = swiftPackage()
  const worker = await mountWorker(main, { host: hostFor(root, { trust: { [trustKey(root)]: 'allow' } }) })
  try {
    const area = (await worker.request('open', query(AREA), { panel: 'swift' })) as Opened
    assert.equal(area.trust, 'allow')
    await until(() => statusOf(worker, area.fileId, 'sourcekit-lsp')?.state === 'ready', 60_000)
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})
