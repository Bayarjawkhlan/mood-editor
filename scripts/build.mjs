import { context, build } from 'esbuild'

const options = {
  entryPoints: ['src/editor/main.ts'],
  outfile: 'editor/dist/main.js',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'react',
  define: { 'process.env.NODE_ENV': '"production"' },
  minify: true,
  sourcemap: 'linked',
  sourcesContent: false,
  legalComments: 'none',
  logLevel: 'info'
}

if (process.argv.includes('--watch')) {
  await (await context(options)).watch()
} else {
  await build(options)
}
