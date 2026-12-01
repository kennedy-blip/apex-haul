/* eslint-disable no-restricted-globals */
/**
 * APEX-HAUL: OVERLAND — service worker
 *
 * ## Strategy
 *
 * | Request                     | Strategy                                    |
 * | --------------------------- | ------------------------------------------- |
 * | navigations (HTML)          | network-first, 3 s timeout → cached shell   |
 * | `/assets/*` (hashed)        | cache-first, immutable                      |
 * | `/downloads/*` (the APK)    | network-only, Range passthrough             |
 * | `/api/*` (Go dispatch)      | network-only, never cached                  |
 * | everything else (fonts/…)   | stale-while-revalidate                      |
 *
 * The hashed asset filenames are content-addressed by Vite, so cache-first is
 * safe forever. The HTML shell is *not* content-addressed: it must go to the
 * network first or a deploy would never reach a returning driver — hence the
 * network-first rule with a 3-second grace period for a bad trail connection.
 *
 * ## Precache
 *
 * `PRECACHE` is generated at build time by `tools/precache-manifest.mjs` and
 * injected below. If it is empty (a raw `vite build` without the tool) the SW
 * still works: it warms the shell on first navigation instead.
 *
 * ## Why no Workbox
 *
 * Workbox adds ~22 kB gzip and a build plugin for behaviour this file expresses
 * in 150 readable lines. The whole point of the app is that it runs offline from
 * a cold cache in a dead zone — the SW should be auditable by the person
 * shipping it.
 */

const VERSION = '1.0.0'
const BUILD_ID = '1.0.0-build.36'
const CACHE_SHELL = `apex-shell-${BUILD_ID}`
const CACHE_ASSETS = `apex-assets-${BUILD_ID}`
const CACHE_RUNTIME = `apex-runtime-${BUILD_ID}`
const CURRENT_CACHES = new Set([CACHE_SHELL, CACHE_ASSETS, CACHE_RUNTIME])

/** Injected by tools/precache-manifest.mjs — argv-safe, no eval. */
const PRECACHE = self.__APEX_PRECACHE__ || {
  assets: [],
  shell: ['./', './index.html'],
  generatedAt: null,
}

const NAV_TIMEOUT_MS = 3000
const MAX_RUNTIME_ENTRIES = 90

/* ------------------------------------------------------------------ install */
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shell = await caches.open(CACHE_SHELL)
      // `addAll` rejects the whole batch on one 404; add individually so a
      // missing optional file cannot block activation.
      await Promise.all(
        PRECACHE.shell.map(async (url) => {
          try {
            await shell.add(new Request(url, { cache: 'reload' }))
          } catch {
            /* the shell entry is optional */
          }
        }),
      )
      const assets = await caches.open(CACHE_ASSETS)
      await Promise.all(
        PRECACHE.assets.map(async (url) => {
          try {
            await assets.add(new Request(url, { cache: 'reload' }))
          } catch {
            /* a single missing chunk must not abort the install */
          }
        }),
      )
      await self.skipWaiting()
      broadcast({ type: 'installed', buildId: BUILD_ID, cached: PRECACHE.assets.length + PRECACHE.shell.length })
    })(),
  )
})

/* ----------------------------------------------------------------- activate */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(
        keys.filter((key) => key.startsWith('apex-') && !CURRENT_CACHES.has(key)).map((key) => caches.delete(key)),
      )
      await self.clients.claim()
      broadcast({ type: 'activated', buildId: BUILD_ID })
    })(),
  )
})

/* ------------------------------------------------------------------ helpers */
function isAsset(url) {
  return url.pathname.includes('/assets/')
}

function isDownload(url) {
  return url.pathname.includes('/downloads/')
}

function isApi(url) {
  return url.pathname.includes('/api/')
}

function isNavigation(request) {
  return request.mode === 'navigate' || (request.method === 'GET' && request.headers.get('accept')?.includes('text/html'))
}

/** Trim the runtime cache so a long session cannot fill the quota. */
async function trimRuntime(cache) {
  const keys = await cache.keys()
  if (keys.length <= MAX_RUNTIME_ENTRIES) return
  for (const key of keys.slice(0, keys.length - MAX_RUNTIME_ENTRIES)) {
    await cache.delete(key)
  }
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE_SHELL)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), NAV_TIMEOUT_MS)
  try {
    const response = await fetch(request, { signal: controller.signal })
    if (response.ok) {
      cache.put(request, response.clone()).catch(() => {})
      // A fresh shell means the client should learn about it.
      broadcast({ type: 'shell-updated', buildId: BUILD_ID })
    }
    return response
  } catch {
    const cached = (await cache.match(request)) || (await cache.match('./index.html')) || (await cache.match('./'))
    if (cached) return cached
    return new Response(
      `<!doctype html><meta charset="utf-8"><title>APEX-HAUL OVERLAND</title>
       <body style="background:#070B14;color:#E8F1FA;font:14px/1.6 ui-monospace,monospace;padding:12vh 8vw">
       <h1 style="color:#00F0FF">OFFLINE</h1>
       <p>The cockpit shell is not cached yet. Reconnect once and reload — after that the
       whole simulator runs without a network, for the rest of its life.</p>`,
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    )
  } finally {
    clearTimeout(timer)
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok || response.type === 'opaque') {
    cache.put(request, response.clone()).catch(() => {})
  }
  return response
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_RUNTIME)
  const cached = await cache.match(request)
  const network = fetch(request)
    .then(async (response) => {
      if (response.ok) {
        await cache.put(request, response.clone())
        await trimRuntime(cache)
      }
      return response
    })
    .catch(() => null)
  return cached || (await network) || Response.error()
}

function broadcast(message) {
  self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then((clients) => {
    for (const client of clients) {
      client.postMessage(message)
    }
  })
}

/* -------------------------------------------------------------------- fetch */
self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  let url
  try {
    url = new URL(request.url)
  } catch {
    return
  }
  if (url.origin !== self.location.origin && !isAsset(url)) return

  if (isDownload(url)) {
    // The APK is 600 kB–40 MB and must never be shadowed by a stale cache.
    return
  }
  if (isApi(url)) {
    // Dispatch plans are live economics; a cached quote is a lie.
    return
  }
  if (isNavigation(request)) {
    event.respondWith(networkFirst(request))
    return
  }
  if (isAsset(url)) {
    event.respondWith(cacheFirst(request, CACHE_ASSETS))
    return
  }
  event.respondWith(staleWhileRevalidate(request))
})

/* ---------------------------------------------------------------- messaging */
self.addEventListener('message', (event) => {
  const data = event.data || {}
  if (data.type === 'skip-waiting') {
    self.skipWaiting()
    return
  }
  if (data.type === 'get-version') {
    event.source?.postMessage({
      type: 'version',
      buildId: BUILD_ID,
      version: VERSION,
      precached: PRECACHE.assets.length,
      generatedAt: PRECACHE.generatedAt,
    })
    return
  }
  if (data.type === 'clear-caches') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('apex-')).map((k) => caches.delete(k)))),
    )
  }
})

/* ------------------------------------------------------------------ sync */
self.addEventListener('sync', (event) => {
  if (event.tag !== 'apex-sync-queue') return
  event.waitUntil(
    (async () => {
      // The IndexedDB vault lives in the page, not here: ask a client to flush.
      const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' })
      for (const client of clients) client.postMessage({ type: 'flush-sync-queue' })
      broadcast({ type: 'sync-requested', buildId: BUILD_ID })
    })(),
  )
})

/* ------------------------------------------------------- push / notification */
self.addEventListener('push', (event) => {
  let payload = { title: 'APEX-HAUL OVERLAND', body: 'Convoy update available.' }
  try {
    if (event.data) payload = { ...payload, ...event.data.json() }
  } catch {
    if (event.data) payload.body = event.data.text()
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: payload.tag || 'apex-dispatch',
      data: { url: payload.url || './' },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = event.notification.data?.url || './'
  event.waitUntil(
    self.clients.matchAll({ type: 'window' }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus()
      }
      return self.clients.openWindow(target)
    }),
  )
})
