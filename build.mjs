import { build } from 'esbuild'

await Promise.all([
  build({
    entryPoints: ['src/index.js'],
    outfile: 'lib/index.js',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    external: ['node:*'],
  }),
  build({
    entryPoints: ['src/client/index.jsx'],
    outfile: 'lib/client.js',
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    jsx: 'automatic',
    sourcemap: true,
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    banner: {
      js: "window.__ModuleLoader__.load({ id: 'dsh-skill-picker', factory: (require) => { var module = { exports: {} }; var exports = module.exports;",
    },
    footer: {
      js: 'return module.exports; } });',
    },
  }),
])
