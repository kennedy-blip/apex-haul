/**
 * APEX-HAUL: OVERLAND — application entry point
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Boots the Vue 3.5 SPA, installs the global error net, registers the service
 * worker (so the 3D world, terrain tiles and the APK shell work offline on a
 * trail with zero signal) and drops the pre-paint splash once the first frame
 * of the simulator is on screen.
 */
import { createApp, nextTick } from 'vue'
import App from './App.vue'
import './style.css'

const BUILD = {
  id: '1.0.0-build.36',
  codename: 'OVERLAND',
  day: 36,
  date: '2026-12-01',
}

/**
 * Global error net. A single bad sensor callback or a WebGL context loss must
 * never take down the cockpit — the error is trapped, logged and surfaced in a
 * toast so the driver keeps control of the rig.
 */
const errorBus = []
function trapError(kind, error, info = '') {
  const entry = {
    kind,
    message: String(error?.message ?? error),
    stack: String(error?.stack ?? '').split('\n').slice(0, 6).join('\n'),
    info,
    at: new Date().toISOString(),
  }
  errorBus.push(entry)
  if (errorBus.length > 40) errorBus.shift()
  if (import.meta.env.DEV) console.error(`[apex-haul] ${kind}:`, error, info)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('apex-haul:error', { detail: entry }))
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('error', (e) => trapError('window.error', e.error ?? e.message, e.filename ?? ''))
  window.addEventListener('unhandledrejection', (e) => trapError('unhandledrejection', e.reason))
}

const app = createApp(App)

app.config.errorHandler = (err, instance, info) => trapError('vue.error', err, info)
app.config.warnHandler = (msg, instance, trace) => {
  if (import.meta.env.DEV) console.warn('[apex-haul][vue]', msg, trace)
}

app.config.globalProperties.$apex = { build: BUILD, errorBus }

app.mount('#app')

// Service worker: offline-first. Registered after paint so it never blocks boot.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((err) => trapError('sw.register', err))
  })
}

nextTick(() => {
  const splash = document.getElementById('boot-splash')
  if (splash) {
    splash.classList.add('done')
    setTimeout(() => splash.remove(), 700)
  }
  document.documentElement.dataset.booted = BUILD.id
})

export { BUILD, errorBus, trapError }
