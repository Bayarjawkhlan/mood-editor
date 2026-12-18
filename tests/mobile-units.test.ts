import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { formatterArgs, swiftFormatConfig } from '../src/worker/format.ts'
import { parseJarUri, readZipEntry } from '../src/worker/jar.ts'
import { SAVE_LINTERS, saveLintersFor, toDiagnostics } from '../src/worker/lint.ts'
import { xcodeNotice } from '../src/worker/lsp/servers.ts'
import { gradleRoot, swiftRoot, xcodeProjects } from '../src/worker/roots.ts'
import { isReadOnlyPath } from '../src/worker/workspaces.ts'

function tree(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-mobile-')))
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith('/')) {
      mkdirSync(join(root, path), { recursive: true })
      continue
    }
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const linter = (id: string) => SAVE_LINTERS.find((entry) => entry.id === id)!

test('the topmost Gradle settings file is the Kotlin root, else the nearest build file', () => {
  const root = tree({
    'android/settings.gradle.kts': '',
    'android/app/build.gradle.kts': '',
    'android/app/src/main/kotlin/App.kt': '',
    'android/build-logic/settings.gradle.kts': '',
    'android/build-logic/src/Convention.kt': '',
    'tools/lint/build.gradle': '',
    'tools/lint/src/Rule.kt': '',
    'scripts/hello.kts': ''
  })
  assert.equal(gradleRoot(root, join(root, 'android/app/src/main/kotlin/App.kt')), join(root, 'android'))
  assert.equal(gradleRoot(root, join(root, 'android/build-logic/src/Convention.kt')), join(root, 'android'))
  assert.equal(gradleRoot(root, join(root, 'tools/lint/src/Rule.kt')), join(root, 'tools/lint'))
  assert.equal(gradleRoot(root, join(root, 'scripts/hello.kts')), root)
})

test('the nearest Package.swift or Xcode project folder is the Swift root', () => {
  const root = tree({
    'ios/App.xcodeproj/': '',
    'ios/App/ContentView.swift': '',
    'ios/Packages/Kit/Package.swift': '',
    'ios/Packages/Kit/Sources/Kit/Kit.swift': '',
    'loose/main.swift': ''
  })
  assert.equal(swiftRoot(root, join(root, 'ios/App/ContentView.swift')), join(root, 'ios'))
  assert.equal(swiftRoot(root, join(root, 'ios/Packages/Kit/Sources/Kit/Kit.swift')), join(root, 'ios/Packages/Kit'))
  assert.equal(swiftRoot(root, join(root, 'loose/main.swift')), root)
})

test('an Xcode project without buildServer.json gets the notice; a package or a configured one does not', () => {
  const root = tree({
    'app/My App.xcodeproj/': '',
    'app/My App.xcworkspace/': '',
    'bare/Foo.xcodeproj/': '',
    'ready/Foo.xcodeproj/': '',
    'ready/buildServer.json': '{}',
    'pkg/Package.swift': ''
  })
  assert.deepEqual(xcodeProjects(join(root, 'app')), ['My App.xcworkspace', 'My App.xcodeproj'])
  assert.match(xcodeNotice(join(root, 'bare')) ?? '', /xcode-build-server config -project Foo\.xcodeproj -scheme <scheme>/)
  assert.match(xcodeNotice(join(root, 'bare')) ?? '', /brew install xcode-build-server/)
  assert.match(xcodeNotice(join(root, 'app')) ?? '', /-workspace 'My App\.xcworkspace'/)
  assert.equal(xcodeNotice(join(root, 'ready')), null)
  assert.equal(xcodeNotice(join(root, 'pkg')), null)
})

test("ktlint's report maps to lines and skips other files and the log line before it", () => {
  const output = [
    '13:13:54.761 [main] WARN io.github.ktlint -- Lint has found errors',
    '[',
    '  {"file": "/p/A.kt", "errors": [{"line": 3, "column": 5, "message": "Unexpected spacing", "rule": "standard:paren-spacing"}]},',
    '  {"file": "/p/B.kt", "errors": [{"line": 1, "column": 1, "message": "Elsewhere", "rule": "standard:x"}]}',
    ']'
  ].join('\n')
  const found = linter('ktlint').parse(output, '/p/A.kt', '/p')
  assert.deepEqual(found, [{ line: 3, column: 5, severity: 'warning', message: 'Unexpected spacing', code: 'standard:paren-spacing' }])
  assert.deepEqual(linter('ktlint').parse('', '/p/A.kt', '/p'), [])
})

test("SwiftLint's report maps severities and columns", () => {
  const output =
    '[{"file":"/p/A.swift","line":7,"character":null,"severity":"Error","reason":"Force cast","rule_id":"force_cast"},' +
    '{"file":"/p/A.swift","line":2,"character":5,"severity":"Warning","reason":"Short name","rule_id":"identifier_name"}]'
  const found = linter('swiftlint').parse(output, '/p/A.swift', '/p')
  assert.deepEqual(found, [
    { line: 7, column: null, severity: 'error', message: 'Force cast', code: 'force_cast' },
    { line: 2, column: 5, severity: 'warning', message: 'Short name', code: 'identifier_name' }
  ])
})

test('a finding with a column covers the word there; one without covers the line', () => {
  const text = 'let a = 1\n    return x as! Int\n'
  const items = toDiagnostics(
    [
      { line: 2, column: 14, severity: 'error', message: 'Force cast', code: 'force_cast' },
      { line: 2, column: null, severity: 'warning', message: 'Whole line' },
      { line: 9, column: 3, severity: 'warning', message: 'Past the end' }
    ],
    text,
    'SwiftLint'
  )
  assert.deepEqual(items[0].range, { start: { line: 1, character: 13 }, end: { line: 1, character: 15 } })
  assert.equal(items[0].source, 'SwiftLint')
  assert.equal(items[0].code, 'force_cast')
  assert.deepEqual(items[1].range, { start: { line: 1, character: 4 }, end: { line: 1, character: 20 } })
  assert.deepEqual(items[2].range, { start: { line: 8, character: 0 }, end: { line: 8, character: 0 } })
})

test('save linters pick files by extension and neither waits for trust', () => {
  const context = (file: string) => ({ workspaceRoot: '/p', root: '/p', file, path: '', trusted: false })
  assert.deepEqual(saveLintersFor(context('/p/A.kt')).map((entry) => entry.id), ['ktlint'])
  assert.deepEqual(saveLintersFor(context('/p/build.gradle.kts')).map((entry) => entry.id), ['ktlint'])
  assert.deepEqual(saveLintersFor(context('/p/A.swift')).map((entry) => entry.id), ['swiftlint'])
  assert.deepEqual(saveLintersFor(context('/p/a.ts')), [])
})

test('ktfmt and swift-format read stdin with the file path for their config', () => {
  assert.deepEqual(formatterArgs({ kind: 'ktfmt', bin: 'ktfmt', cwd: '/' }, '/p/A.kt'), [
    '--kotlinlang-style',
    '--enable-editorconfig',
    '--stdin-name=/p/A.kt',
    '-'
  ])
  assert.deepEqual(formatterArgs({ kind: 'swift-format', bin: 'xcrun', cwd: '/' }, '/p/A.swift'), [
    'swift-format',
    'format',
    '--assume-filename',
    '/p/A.swift',
    '-'
  ])
  const config = swiftFormatConfig({ tabSize: 4, insertSpaces: true })
  assert.deepEqual(JSON.parse(config), { version: 1, indentation: { spaces: 4 }, tabWidth: 4 })
  assert.deepEqual(formatterArgs({ kind: 'swift-format', bin: 'xcrun', cwd: '/', config }, '/p/A.swift').slice(4, 6), [
    '--configuration',
    config
  ])
})

test('Gradle and Maven caches, SwiftPM checkouts and Xcode toolchains are read-only', () => {
  const home = { id: 'h', path: '/Users/me' }
  const xcode = { id: 'x', path: '/Applications/Xcode.app' }
  assert.equal(
    isReadOnlyPath('/Users/me/.gradle/caches/modules-2/files-2.1/org.jetbrains.kotlin/kotlin-stdlib/2.1.0/x/Collections.kt', home),
    true
  )
  assert.equal(isReadOnlyPath('/Users/me/.m2/repository/com/squareup/okio/okio/3.9.0/Okio.kt', home), true)
  assert.equal(isReadOnlyPath('/Users/me/code/kit/.build/checkouts/swift-collections/Sources/Deque.swift', home), true)
  assert.equal(
    isReadOnlyPath('/Users/me/Library/Developer/Xcode/DerivedData/App-abc/SourcePackages/checkouts/Alamofire/Source/AF.swift', home),
    true
  )
  assert.equal(
    isReadOnlyPath('/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS.sdk/x.swiftinterface', xcode),
    true
  )
  assert.equal(isReadOnlyPath('/Users/me/Library/Developer/Toolchains/swift-6.2.xctoolchain/usr/lib/swift/x.swift', home), true)
  assert.equal(isReadOnlyPath('/Users/me/code/app/src/main/kotlin/App.kt', home), false)
  assert.equal(isReadOnlyPath('/Users/me/code/app/.gradle/config.properties', home), false)
})

test('a jar URI names the jar and the entry, and the entry reads back', async () => {
  assert.deepEqual(parseJarUri('jar:///Users/me/.gradle/caches/x/kotlin-stdlib-2.1.0-sources.jar!/commonMain/kotlin/Collections.kt'), {
    jar: '/Users/me/.gradle/caches/x/kotlin-stdlib-2.1.0-sources.jar',
    entry: 'commonMain/kotlin/Collections.kt'
  })
  assert.deepEqual(parseJarUri('jar:file:///tmp/My%20Lib.jar!/a/B.kt'), { jar: '/tmp/My Lib.jar', entry: 'a/B.kt' })
  assert.equal(parseJarUri('file:///tmp/a.kt'), null)

  const root = tree({ 'src/kotlin/collections/List.kt': `package kotlin.collections\n\n${'// padding\n'.repeat(200)}fun listOf() = 1\n` })
  writeFileSync(join(root, 'src/Stored.kt'), 'stored\n')
  const jar = join(root, 'lib-sources.jar')
  execFileSync('zip', ['-q', '-r', jar, 'kotlin'], { cwd: join(root, 'src') })
  execFileSync('zip', ['-q', '-0', jar, 'Stored.kt'], { cwd: join(root, 'src') })
  const deflated = await readZipEntry(jar, 'kotlin/collections/List.kt')
  assert.match(deflated?.toString('utf8') ?? '', /fun listOf\(\) = 1/)
  assert.equal((await readZipEntry(jar, 'Stored.kt'))?.toString('utf8'), 'stored\n')
  assert.equal(await readZipEntry(jar, 'kotlin/Missing.kt'), null)
})
