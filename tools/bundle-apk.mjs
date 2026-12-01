#!/usr/bin/env node
/**
 * bundle-apk.mjs — produce `public/downloads/apex-haul-overland-v1.0.0.apk`.
 *
 * ## What this is
 *
 * The signed, installable APK is assembled on a GitHub runner by
 * `.github/workflows/build-and-bundle-apk.yml` (Android SDK + Gradle +
 * `apksigner`). This script is the *offline-capable* path, and it does two
 * different things depending on what it finds:
 *
 * 1. **If `dist-apk/app/build/outputs/apk/release/app-release.apk` exists**
 *    (i.e. Gradle has already run, locally or in CI), it copies that artifact
 *    verbatim, renames it to the public filename, writes the `.sha256` sidecar
 *    and the download manifest. Nothing is re-signed — a re-signed APK would
 *    invalidate the key the Play/Obtainium entry points at.
 *
 * 2. **Otherwise** it builds a *preview bundle*: a valid ZIP container holding
 *    the compiled web app, the Gradle skeleton, the two native plugins and a
 *    JSON manifest. This is what a preview deployment serves so that the
 *    in-app download button and QR code have a real, honest artifact behind
 *    them. The file is labelled `preview` in its own manifest and in the UI —
 *    it is *not* a sideloadable app, and the script says so in loud text.
 *
 * ## Why the web payload is stored, not deflated
 *
 * Android's `AssetManager` can read both, but `aapt` already compressed the
 * APK's own resources once. Re-deflating a 500 kB brotli-equivalent JS bundle
 * costs ~40 ms for ~12 kB of savings, and the preview bundle is served once per
 * visitor. We store it and keep the build under 1.5 s.
 *
 * Usage:
 *   node tools/bundle-apk.mjs                 # auto: real if present, else preview
 *   node tools/bundle-apk.mjs --preview       # force the preview bundle
 *   node tools/bundle-apk.mjs --check         # verify the sha256 sidecar only
 *   node tools/bundle-apk.mjs --out foo.apk   # custom destination
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { deflateRawSync, crc32 as zlibCrc32 } from 'node:zlib'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const APP = {
  id: 'com.apexhaul.overland',
  name: 'APEX-HAUL OVERLAND',
  version: '1.0.0',
  versionCode: 10036,
  codename: 'OVERLAND',
  buildId: '1.0.0-build.36',
}
const FILENAME = `apex-haul-overland-v${APP.version}.apk`
const DEFAULT_OUT = path.join(ROOT, 'public', 'downloads', FILENAME)
const GRADLE_APK = path.join(ROOT, 'dist-apk', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const valueOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i > -1 && argv[i + 1] ? argv[i + 1] : fallback
}

const log = (icon, msg) => console.log(`${icon} ${msg}`)
const KB = (n) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1024 / 1024).toFixed(2)} MB`)

/* ------------------------------------------------------------------ crc32 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  if (typeof zlibCrc32 === 'function') {
    try {
      return zlibCrc32(buf) >>> 0
    } catch {
      /* table fallback */
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/* --------------------------------------------------------------------- zip */
function buildZip(entries, { comment = '' } = {}) {
  const chunks = []
  const central = []
  const enc = new TextEncoder()
  let offset = 0

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name)
    const data = entry.data instanceof Uint8Array ? entry.data : enc.encode(String(entry.data))
    const crc = crc32(data)
    let body = data
    let method = 0
    if (entry.compress && data.length > 96) {
      const deflated = deflateRawSync(data, { level: 9 })
      if (deflated.length < data.length * 0.94) {
        body = deflated
        method = 8
      }
    }

    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10) // time
    local.writeUInt16LE(0x21, 12) // date 1980-01-01 (deterministic)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    Buffer.from(nameBytes).copy(local, 30)
    chunks.push(local, body)

    const cd = Buffer.alloc(46 + nameBytes.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(0x031e, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0x21, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0o100644 * 0x10000 + 0, 38)
    cd.writeUInt32LE(offset, 42)
    Buffer.from(nameBytes).copy(cd, 46)
    central.push(cd)

    offset += local.length + body.length
  }

  const centralSize = central.reduce((s, c) => s + c.length, 0)
  const commentBytes = Buffer.from(enc.encode(comment))
  const end = Buffer.alloc(22 + commentBytes.length)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(commentBytes.length, 20)
  commentBytes.copy(end, 22)

  return Buffer.concat([...chunks, ...central, end])
}

/* ------------------------------------------------------------------ helpers */
async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function sha256File(file) {
  const hash = createHash('sha256')
  hash.update(await fs.readFile(file))
  return hash.digest('hex')
}

async function walk(dir, base = dir) {
  const out = []
  if (!(await exists(dir))) return out
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await walk(full, base)))
    } else if (entry.isFile()) {
      out.push({ full, rel: path.relative(base, full).split(path.sep).join('/') })
    }
  }
  return out
}

/* ------------------------------------------------------------- preview build */
async function buildPreview(outFile) {
  const started = Date.now()
  log('📦', `Assembling preview bundle ${path.relative(ROOT, outFile)}`)

  // `vite build` copies public/ into dist/, so dist/downloads/ holds the APK
  // from the *previous* run. Walking it would embed that stale artifact inside
  // the new one — the bundle would grow by exactly one APK every build and each
  // copy would ship an obsolete download. The web payload is assets + shell
  // only; the download directory is the output of this script, never its input.
  const distFiles = (await walk(path.join(ROOT, 'dist'))).filter(
    (f) => !f.rel.startsWith('downloads/') && !f.rel.endsWith('.apk') && !f.rel.endsWith('.sha256'),
  )
  if (distFiles.length === 0) {
    throw new Error('dist/ is empty — run `npm run build` before bundling the APK')
  }

  const skeleton = path.join(ROOT, 'dist-apk')
  if (!(await exists(skeleton))) {
    log('🏗️', 'dist-apk/ missing — running tools/build-apk-skeleton.mjs --no-stub first')
    const { spawn } = await import('node:child_process')
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, 'build-apk-skeleton.mjs'), '--no-stub'], {
        stdio: 'inherit',
        cwd: ROOT,
      })
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`skeleton exited ${code}`))))
    })
  }

  const skeletonFiles = await walk(skeleton)
  const pluginFiles = (await walk(path.join(ROOT, 'android'))).filter((f) => f.rel.endsWith('.java'))

  const manifest = {
    schema: 'apex-haul.apk-manifest/2',
    artifact: 'preview',
    installable: false,
    app: APP,
    builtAt: new Date().toISOString(),
    note:
      'Preview bundle. The installable, signed APK is produced by ' +
      '.github/workflows/build-and-bundle-apk.yml and served from the same path. ' +
      'This archive exists so the in-app download button and QR code resolve to a ' +
      'real artifact in preview deployments; do not attempt to sideload it.',
    contents: {
      webFiles: distFiles.length,
      skeletonFiles: skeletonFiles.length,
      javaPlugins: pluginFiles.map((f) => f.rel),
      gradleEntries: ['settings.gradle', 'build.gradle', 'gradle.properties', 'app/src/main/AndroidManifest.xml'],
    },
    nativePlugins: [
      { name: 'SteeringWheelGyroImuPlugin', hz: 200, filter: 'complementary α=0.98' },
      { name: 'EngineRumbleHapticPlugin', hz: 20, maxAmplitude: 0.62 },
    ],
    engine: { physics: 'src/engines/*.js (ES2024 mirror)', native: 'rust-overland (cdylib + wasm)', planner: 'go_overland' },
  }

  const entries = [
    { name: 'apex-manifest.json', data: JSON.stringify(manifest, null, 2), compress: true },
    { name: 'BUILD.txt', data: `APEX-HAUL OVERLAND ${APP.buildId}\npreview bundle ${manifest.builtAt}\nweb files: ${distFiles.length}\n`, compress: true },
    // Web payload, stored (see the header comment).
    ...distFiles.map((f) => ({ name: `assets/public/${f.rel}`, data: Buffer.from('') , sourcePath: f.full, store: true })),
    ...skeletonFiles
      .filter((f) => !f.rel.startsWith('app/src/main/assets/public/'))
      .map((f) => ({ name: `android/${f.rel}`, sourcePath: f.full })),
    ...pluginFiles.map((f) => ({ name: `native/${path.basename(f.rel)}`, sourcePath: f.full })),
  ]

  // Resolve file-backed entries into memory (the payload is ~600 kB, fine).
  for (const entry of entries) {
    if (entry.sourcePath) {
      entry.data = await fs.readFile(entry.sourcePath)
      delete entry.sourcePath
    }
  }

  const zip = buildZip(entries, {
    comment: `APEX-HAUL OVERLAND ${APP.version} PREVIEW BUNDLE — not installable`,
  })

  await fs.mkdir(path.dirname(outFile), { recursive: true })
  await fs.writeFile(outFile, zip)
  log('✅', `preview bundle: ${entries.length} entries, ${KB(zip.length)} in ${Date.now() - started} ms`)
  log('⚠️', 'this is NOT a sideloadable APK — see .github/workflows/build-and-bundle-apk.yml for the signed build')
  return zip
}

/* ---------------------------------------------------------------------- main */
async function main() {
  if (flag('check')) {
    const file = valueOf('out', DEFAULT_OUT)
    if (!(await exists(file))) {
      log('✖', `${path.relative(ROOT, file)} does not exist`)
      process.exitCode = 1
      return
    }
    const size = (await fs.stat(file)).size
    const digest = await sha256File(file)
    const sidecar = `${file}.sha256`
    if (!(await exists(sidecar))) {
      log('✖', 'sha256 sidecar missing')
      process.exitCode = 1
      return
    }
    const expected = (await fs.readFile(sidecar, 'utf8')).trim().split(/\s+/)[0]
    const ok = expected === digest
    log(ok ? '✅' : '✖', `${path.basename(file)} ${KB(size)} sha256 ${digest.slice(0, 16)}… ${ok ? 'matches sidecar' : `MISMATCH (sidecar ${expected.slice(0, 16)}…)`}`)
    if (!ok) process.exitCode = 1
    return
  }

  const outFile = valueOf('out', DEFAULT_OUT)
  const realApk = path.join(ROOT, 'dist-apk', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')

  let source = 'preview'
  if (!flag('preview') && (await exists(realApk))) {
    const bytes = await fs.readFile(realApk)
    await fs.mkdir(path.dirname(outFile), { recursive: true })
    await fs.writeFile(outFile, bytes)
    source = 'gradle'
    log('✅', `copied Gradle release APK (${KB(bytes.length)}) → ${path.relative(ROOT, outFile)}`)
  } else {
    if (!flag('preview')) log('ℹ️', 'no Gradle release APK found — building the preview bundle instead')
    await buildPreview(outFile)
  }

  const size = (await fs.stat(outFile)).size
  const digest = await sha256File(outFile)
  await fs.writeFile(`${outFile}.sha256`, `${digest}  ${path.basename(outFile)}\n`)

  const downloadManifest = {
    schema: 'apex-haul.download/1',
    file: path.basename(outFile),
    bytes: size,
    sha256: digest,
    version: APP.version,
    versionCode: APP.versionCode,
    buildId: APP.buildId,
    source,
    installable: source === 'gradle',
    // A Gradle release APK is always signed (the workflow refuses unsigned ones).
    // `signing` distinguishes the maintainer's release key from the throwaway key
    // CI generates when no secrets exist — an ephemeral key installs fine but
    // cannot be used to update an install shipped under a different key.
    signed: source === 'gradle',
    ...(source === 'gradle' ? { signing: process.env.APEX_SIGNING || 'release' } : {}),
    ...(process.env.APEX_SIGNING === 'ephemeral'
      ? {
          signingNote:
            'Signed with a throwaway key generated in CI: installs normally, but a ' +
            'later build signed with a different key cannot update it in place.',
        }
      : {}),
    generatedAt: new Date().toISOString(),
    mirror: `https://apex-haul.vercel.app/downloads/${path.basename(outFile)}`,
  }
  const manifestPath = path.join(path.dirname(outFile), 'download-manifest.json')
  await fs.writeFile(manifestPath, `${JSON.stringify(downloadManifest, null, 2)}\n`)

  log('🔐', `sha256 ${digest}`)
  log('📄', `manifest → ${path.relative(ROOT, manifestPath)}`)
  log('⏱️', `total ${KB(size)} (${source})`)
}

main().catch((err) => {
  console.error('✖ bundle-apk failed:', err)
  process.exitCode = 1
})
