#!/usr/bin/env node
/**
 * precache-manifest.mjs — inject the built asset list into `dist/sw.js`.
 *
 * The service worker ships with `const PRECACHE = self.__APEX_PRECACHE__ || {…}`
 * so a raw `vite build` still functions. This tool rewrites that line with the
 * real, hashed file list so the *first* visit installs the entire cockpit into
 * the cache — which is the whole point of an off-road simulator: the mountain
 * has no signal.
 *
 * Run it as the last step of `npm run build`:
 *
 *   vite build && node tools/precache-manifest.mjs
 *
 * The output is deterministic (sorted) so two builds of the same source produce
 * a byte-identical `sw.js`, which keeps CDN cache validation cheap.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, 'dist')

const log = (icon, msg) => console.log(`${icon} ${msg}`)
const KB = (n) => `${(n / 1024).toFixed(1)} kB`

async function walk(dir, base = dir) {
  const out = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full, base)))
    else if (entry.isFile()) out.push({ full, rel: path.relative(base, full).split(path.sep).join('/') })
  }
  return out
}

async function main() {
  try {
    await fs.access(DIST)
  } catch {
    console.error('✖ dist/ is missing — run `npx vite build` first')
    process.exit(1)
  }

  const files = await walk(DIST)

  /* ---------------------------------------------------------- classify */
  // Hashed build assets are cache-first forever.
  const assets = files
    .filter((f) => f.rel.startsWith('assets/') && /\.(js|css|woff2?|png|jpe?g|webp|svg|glsl|wasm)$/.test(f.rel))
    .map((f) => `./${f.rel}`)
    .sort()

  // The shell: index.html only. sw.js, downloads and api are never precached.
  const shell = files.filter((f) => f.rel === 'index.html').map((f) => `./${f.rel}`)

  // Icons + webmanifest ride along with the shell.
  const extras = files
    .filter((f) => /^(icons\/|manifest\.webmanifest$|favicon\.ico$)/.test(f.rel))
    .map((f) => `./${f.rel}`)
    .sort()

  const precache = {
    assets: [...assets, ...extras],
    shell,
    generatedAt: new Date().toISOString(),
    buildId: JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0',
  }

  /* ------------------------------------------------------- inject into sw */
  const swFile = path.join(DIST, 'sw.js')
  let sw
  try {
    sw = await fs.readFile(swFile, 'utf8')
  } catch {
    // `public/sw.js` is copied verbatim by Vite; if it is missing the build is
    // genuinely broken, so say so instead of writing a half-configured worker.
    console.error('✖ dist/sw.js missing — is public/sw.js tracked?')
    process.exit(1)
  }

  const injected = sw.replace(
    /const PRECACHE = self\.__APEX_PRECACHE__ \|\| \{[\s\S]*?\n\}/,
    `const PRECACHE = ${JSON.stringify(precache, null, 2)}`,
  )
  if (injected === sw) {
    log('⚠️', 'PRECACHE marker not found in sw.js — nothing injected')
  } else {
    await fs.writeFile(swFile, injected, 'utf8')
  }

  const size = Buffer.byteLength(injected)
  const digest = createHash('sha256').update(injected).digest('hex').slice(0, 16)
  log('🧩', `precache: ${precache.assets.length} assets + ${shell.length} shell entries`)
  log('💾', `dist/sw.js ${KB(size)} sha256 ${digest}…`)

  // Write the list out too: tests/smoke.mjs asserts every entry resolves.
  const manifestFile = path.join(DIST, 'precache-manifest.json')
  await fs.writeFile(manifestFile, `${JSON.stringify(precache, null, 2)}\n`)
  log('📄', `dist/precache-manifest.json (${precache.assets.length + shell.length} entries)`)
}

main().catch((err) => {
  console.error('✖ precache manifest failed:', err)
  process.exit(1)
})
