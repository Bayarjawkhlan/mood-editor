import { context, build } from 'esbuild'

const options = {
  entryPoints: ['src/editor/main.ts'],
  outfile: 'editor/dist/main.js',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  sourcemap: 'linked',
  legalComments: 'none',
  logLevel: 'info'
}

if (process.argv.includes('--watch')) {
  await (await context(options)).watch()
} else {
  await build(options)
}
