/**
 * APEX-HAUL: OVERLAND — Vite configuration
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Custom `glsl-inline` plugin: imports of `*.glsl` files resolve to a parsed
 * shader-library object (`default` export = raw source, named export `programs`
 * = { programName: { vertex, fragment } } split on `#pragma PROGRAM <name>`).
 * The parser lives in vite.glsl-plugin.js so the APK bundler and the test
 * harnesses can reuse it.
 */
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { glslInline, parseShaderLibrary } from './vite.glsl-plugin.js'

export { parseShaderLibrary }

export default defineConfig(({ ssrBuild }) => ({
  plugins: [vue(), glslInline()],
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: false,
    // The Arena preview is served from a proxied *.e2b.app origin.
    allowedHosts: true,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    allowedHosts: true,
  },
  build: {
    target: 'es2022',
    assetsInlineLimit: 4096,
    chunkSizeWarningLimit: 2400,
    rollupOptions: {
      output: ssrBuild
        ? {}
        : {
            manualChunks: {
              vue: ['vue'],
            },
          },
    },
  },
  worker: {
    format: 'es',
  },
}))
