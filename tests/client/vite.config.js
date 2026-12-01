/**
 * Test-only Vite config: bundles the real Vue app into a single ES module that
 * jsdom can import. Never used by the app build (`vite.config.js`), never
 * shipped.
 *
 *   npx vite build --config tests/client/vite.config.js
 *   node tests/dom.test.mjs
 */
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { glslInline } from '../../vite.glsl-plugin.js'

export default defineConfig({
  root: new URL('../..', import.meta.url).pathname,
  plugins: [vue(), glslInline()],
  build: {
    target: 'es2022',
    outDir: 'tests/client/dist',
    emptyOutDir: true,
    minify: false,
    cssCodeSplit: false,
    lib: {
      entry: 'tests/client/entry.js',
      formats: ['es'],
      fileName: () => 'client.js',
    },
  },
})
