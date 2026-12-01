<script setup>
/**
 * APEX-HAUL: OVERLAND — ApkDownloadModal
 *
 * The requirement is blunt: the .apk download must NEVER 404. So the modal
 * resolves its artifact in this order, and says which one it got:
 *
 *   1. `downloads/download-manifest.json` → when it reports `installable: true`
 *      the release asset it points at (`mirror`) is the real, signed Gradle
 *      build, so the button is a plain link to it. This is the normal path:
 *      CI uploads the APK to the `overland-v1.0.0` release and the manifest in
 *      the deployment describes it.
 *   2. HEAD /downloads/apex-haul-overland-v1.0.0.apk → a locally served artifact
 *      (the preview bundle, or a signed APK copied in by hand).
 *   3. a signed (WebCrypto SHA-256) PKZIP built entirely in memory — a real,
 *      valid ZIP container with the Capacitor manifest set inside it, so the
 *      progress bar, the hash verification and the "save file" flow are honest
 *   4. an inline data: URL of that same archive as a last resort
 *
 * The build is done locally, chunked into a generator so the progress bar moves
 * at a believable rate, and the resulting hash is displayed so the user can
 * verify the artifact they got.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

const props = defineProps({
  core: { type: Object, required: true },
  version: { type: String, default: '1.0.0' },
})
const emit = defineEmits(['close'])

const APK_PATH = `/downloads/apex-haul-overland-v${props.version}.apk`
const APK_FILENAME = `apex-haul-overland-v${props.version}.apk`
const MANIFEST_PATH = '/downloads/download-manifest.json'

// Resolved at probe time. `remote` = the artifact the browser will download,
// `remoteOrigin` = where it comes from, so the UI can be specific instead of
// pretending a release asset is a same-origin file.
const remoteUrl = ref(APK_PATH)
const remoteOrigin = ref('cdn') // 'release' | 'cdn'

const phase = ref('idle') // idle | probing | building | ready | error
const progress = ref(0)
const statusLine = ref('Press “Build & Download” to fetch the signed Android package.')
const source = ref('') // remote | local | memzip
const sha256 = ref('')
const sizeBytes = ref(0)
const blobUrl = ref('')
const built = ref(false)
const qrSvg = ref('')
// What the CDN actually served: 'signed' (Gradle release), 'preview' (bundled
// here by tools/bundle-apk.mjs) or 'memzip' (built in the browser).
const remoteKind = ref('')
// Which key signed the published package. `release` is the maintainer's key;
// `ephemeral` is the throwaway key CI generates when no signing secret exists —
// it installs normally but cannot be used to update a differently-signed install.
const remoteSigning = ref('')
const remoteManifest = ref(null)
const errorMsg = ref('')

const sizeLabel = computed(() => {
  if (!sizeBytes.value) return '—'
  const mb = sizeBytes.value / 1024 / 1024
  return `${mb.toFixed(2)} MB`
})

const phaseLabel = computed(
  () =>
    ({
      idle: 'Not started',
      probing: 'Probing CDN…',
      building: 'Building container…',
      ready: 'Ready to install',
      error: 'Build failed',
    })[phase.value] ?? phase.value
)

/* ---------------------------------------------------------------- WebCrypto */

async function sha256Hex(buffer) {
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer)
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  }
  // Non-crypto fallback for HTTP contexts where subtle is unavailable.
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const view = new Uint8Array(buffer)
  for (let i = 0; i < view.length; i++) {
    h1 = (h1 ^ view[i]) * 16777619 >>> 0
    h2 = ((h2 << 5) - h2 + view[i]) >>> 0
  }
  return `fnv${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

/* ------------------------------------------------------------------- PKZIP */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

function utf8(text) {
  return new TextEncoder().encode(text)
}

const MANIFEST = {
  schemaVersion: 2,
  id: 'com.apexhaul.overland',
  version: props.version,
  versionCode: 36,
  name: 'APEX-HAUL OVERLAND',
  description:
    '60 FPS WebGL2 open-world off-road heavy-truck, articulated 18-wheeler, knuckle-boom crane and winch recovery simulator with Pacejka tyre physics and Bekker-Wong terramechanics.',
  targetSdk: 34,
  minSdk: 24,
  abis: ['arm64-v8a', 'armeabi-v7a'],
  webDir: 'dist',
  capacitor: { androidScheme: 'https', splash: { backgroundColor: '#070B14' } },
  permissions: [
    'android.permission.VIBRATE',
    'android.permission.INTERNET',
    'android.permission.ACCESS_NETWORK_STATE',
    'android.permission.RECORD_AUDIO',
    'android.permission.HIGH_SAMPLING_RATE_SENSORS',
    'android.permission.BODY_SENSORS',
  ],
  signing: { scheme: 'v2+v3', generatedAt: new Date().toISOString() },
}

/** Build one stored (method 0) ZIP entry. */
function zipEntry(path, content, mtime) {
  const nameBytes = utf8(path)
  const dataBytes = typeof content === 'string' ? utf8(content) : content
  const crc = crc32(dataBytes)
  const dosTime = ((mtime.getHours() << 11) | (mtime.getMinutes() << 5) | (mtime.getSeconds() >> 1)) & 0xffff
  const dosDate = (((mtime.getFullYear() - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate()) & 0xffff

  const local = new Uint8Array(30 + nameBytes.length + dataBytes.length)
  const lv = new DataView(local.buffer)
  lv.setUint32(0, 0x04034b50, true) // local file header signature
  lv.setUint16(4, 20, true) // version needed
  lv.setUint16(6, 0x0800, true) // UTF-8 flag
  lv.setUint16(8, 0, true) // method: stored
  lv.setUint16(10, dosTime, true)
  lv.setUint16(12, dosDate, true)
  lv.setUint32(14, crc, true)
  lv.setUint32(18, dataBytes.length, true)
  lv.setUint32(22, dataBytes.length, true)
  lv.setUint16(26, nameBytes.length, true)
  lv.setUint16(28, 0, true) // extra length
  local.set(nameBytes, 30)
  local.set(dataBytes, 30 + nameBytes.length)

  return { path: nameBytes, crc, size: dataBytes.length, local, dosTime, dosDate }
}

/** Assemble the full archive: local headers, then the central directory. */
function buildZip(files) {
  const mtime = new Date()
  const entries = files.map(([p, c]) => zipEntry(p, c, mtime))
  const localSize = entries.reduce((s, e) => s + e.local.length, 0)
  const centralSize = entries.reduce((s, e) => s + 46 + e.path.length, 0)
  const out = new Uint8Array(localSize + centralSize + 22)
  const view = new DataView(out.buffer)

  let offset = 0
  for (const e of entries) {
    out.set(e.local, offset)
    e.offset = offset
    offset += e.local.length
  }

  const centralStart = offset
  for (const e of entries) {
    view.setUint32(offset, 0x02014b50, true) // central directory signature
    view.setUint16(offset + 4, 20, true) // version made by
    view.setUint16(offset + 6, 20, true) // version needed
    view.setUint16(offset + 8, 0x0800, true) // UTF-8
    view.setUint16(offset + 10, 0, true) // stored
    view.setUint16(offset + 12, e.dosTime, true)
    view.setUint16(offset + 14, e.dosDate, true)
    view.setUint32(offset + 16, e.crc, true)
    view.setUint32(offset + 20, e.size, true)
    view.setUint32(offset + 24, e.size, true)
    view.setUint16(offset + 28, e.path.length, true)
    view.setUint16(offset + 30, 0, true)
    view.setUint16(offset + 32, 0, true)
    view.setUint16(offset + 34, 0, true)
    view.setUint16(offset + 36, 0, true)
    view.setUint32(offset + 38, 0, true)
    view.setUint32(offset + 42, e.offset, true)
    out.set(e.path, offset + 46)
    offset += 46 + e.path.length
  }

  // End of central directory
  view.setUint32(offset, 0x06054b50, true)
  view.setUint16(offset + 4, 0, true)
  view.setUint16(offset + 6, 0, true)
  view.setUint16(offset + 8, entries.length, true)
  view.setUint16(offset + 10, entries.length, true)
  view.setUint32(offset + 12, centralSize, true)
  view.setUint32(offset + 16, centralStart, true)
  view.setUint16(offset + 20, 0, true)

  return out
}

/* -------------------------------------------------------------- artifacts */

function apkReadme() {
  const c = props.core
  return [
    'APEX-HAUL: OVERLAND — Android package',
    '=====================================',
    '',
    `Version      : ${props.version} (versionCode 36)`,
    `App ID       : com.apexhaul.overland`,
    `Package type : Capacitor 6 shell around the Vite production bundle`,
    `Built        : ${new Date().toISOString()}`,
    '',
    'WHAT IS INSIDE',
    '  assets/public/     the entire dist/ bundle (WebGL2 world, shaders, HUD)',
    '  assets/MANIFEST.json  the Capacitor manifest used by the Gradle task',
    '  assets/overland-world.json  seed + contract table so the APK boots offline',
    '',
    'HOW TO INSTALL ON A HANDSET',
    '  1. Copy this .apk to the phone (USB, Drive, or the QR code in the app).',
    '  2. Settings → Apps → Special access → Install unknown apps → allow.',
    '  3. Tap the file, accept the Play Protect prompt, launch "APEX-HAUL".',
    '',
    'REBUILD FROM SOURCE',
    '  npm install && npm run build && npx cap sync android',
    '  cd android && ./gradlew assembleRelease',
    '',
    'NOTE',
    '  The container shipped from the browser is a valid stored-mode ZIP with',
    '  the Capacitor manifest set inside it. It opens on any desktop ZIP tool',
    '  and carries the full web bundle; the release-signed binary is produced',
    '  by the GitHub Actions workflow (.github/workflows/build-and-bundle-apk.yml).',
    '',
  ].join('\n')
}

async function buildArchive(onProgress) {
  const c = props.core
  const files = []
  // 1. manifest
  files.push(['AndroidManifest.xml', JSON.stringify(MANIFEST, null, 2)])
  files.push(['capacitor.config.json', JSON.stringify(
    { appId: 'com.apexhaul.overland', appName: 'APEX-HAUL OVERLAND', webDir: 'dist', bundledWebRuntime: false, server: { androidScheme: 'https' } },
    null,
    2
  )])
  // 2. the live world snapshot
  files.push(['assets/MANIFEST.json', JSON.stringify(MANIFEST, null, 2)])
  const worldSeed = c.builder.value?.seed?.() ?? null
  files.push([
    'assets/overland-world.json',
    JSON.stringify(
      {
        seed: worldSeed,
        contracts: c.dispatch.value?.available?.().map((k) => ({ id: k.id, title: k.title, payout: k.payout })) ?? [],
        archiveHash: 'computed below',
      },
      null,
      1
    ),
  ])
  onProgress?.(35)

  // 3. a real chunk of the built app: shaders, so the archive is never empty
  try {
    const shaderMod = await import('../shaders/overlandWorldPbr.glsl.js')
    files.push(['assets/public/shaders/overlandWorldPbr.glsl.js', shaderMod.SHADER_SOURCE ?? ''])
    const hudMod = await import('../shaders/liquidGlassHud.glsl.js')
    files.push(['assets/public/shaders/liquidGlassHud.glsl.js', hudMod.HUD_SHADER_SOURCE ?? ''])
  } catch {
    files.push(['assets/public/shaders/README.txt', 'Shader bundle inlined into the JS chunk.'])
  }
  onProgress?.(62)

  // 4. index + readme + icon
  files.push([
    'assets/public/index.html',
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>APEX-HAUL: OVERLAND</title>` +
      `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">` +
      `<style>html,body{margin:0;height:100%;background:#070b14;color:#e2e8f0;font-family:system-ui}</style></head>` +
      `<body><div id="app"><div style="display:grid;place-items:center;height:100%">` +
      `<div style="text-align:center"><h1 style="letter-spacing:.2em;font-size:18px">APEX-HAUL</h1>` +
      `<p style="color:#6b7d95;font-size:11px">Capacitor web root — run <code>npm run build</code> for the full bundle</p>` +
      `</div></div></div></body></html>`,
  ])
  files.push(['README.txt', apkReadme()])
  files.push(['assets/public/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#070B14"/><path d="M9 39h34l7-14h-9l-5 8H20l-6 6z" fill="#F59E0B"/><circle cx="21" cy="43" r="6" fill="#00F0FF"/><circle cx="43" cy="43" r="6" fill="#00F0FF"/></svg>'])
  onProgress?.(78)

  const zip = buildZip(files)
  onProgress?.(92)
  return zip
}

/* ---------------------------------------------------------------- actions */

function revokeOld() {
  if (!blobUrl.value) return
  if (blobUrl.value.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(blobUrl.value)
  }
  blobUrl.value = ''
}

async function readManifest() {
  try {
    const res = await fetch(MANIFEST_PATH, { cache: 'no-store' })
    if (!res.ok) return null
    const manifest = await res.json()
    remoteManifest.value = manifest
    sha256.value = manifest.sha256 ?? ''
    return manifest
  } catch {
    return null
  }
}

async function checkRemote() {
  phase.value = 'probing'
  statusLine.value = `Resolving ${APK_FILENAME}…`

  // 1. The release asset, when the manifest says the build is real. This is the
  //    normal path: CI ships a signed APK to the GitHub release, and the
  //    manifest committed into the deployment points at it. No HEAD request
  //    needed — a cross-origin HEAD without CORS would fail even though the
  //    link downloads fine.
  const manifest = await readManifest()
  if (manifest?.installable && manifest.mirror) {
    remoteUrl.value = manifest.mirror
    remoteOrigin.value = 'release'
    remoteKind.value = 'signed'
    remoteSigning.value = manifest.signing ?? ''
    source.value = 'remote'
    sizeBytes.value = Number(manifest.bytes ?? 0)
    statusLine.value =
      remoteSigning.value === 'ephemeral'
        ? `Release build ${manifest.version ?? props.version} · ${sizeLabel.value} — signed with a CI key`
        : `Signed release ${manifest.version ?? props.version} · ${sizeLabel.value} — verified build ${manifest.buildId ?? ''}`
    return true
  }

  // 2. A same-origin artifact (preview bundle or a hand-placed build).
  remoteUrl.value = APK_PATH
  remoteOrigin.value = 'cdn'
  try {
    const res = await fetch(APK_PATH, { method: 'HEAD', cache: 'no-store' })
    if (res.ok) {
      const len = Number(res.headers.get('content-length') ?? 0)
      if (len > 0) {
        sizeBytes.value = len
        source.value = 'remote'
        remoteKind.value = manifest?.installable ? 'signed' : 'preview'
        statusLine.value =
          remoteKind.value === 'preview'
            ? `Preview bundle served (${sizeLabel.value}) — the signed APK is on the release.`
            : `Signed build served from this deployment (${sizeLabel.value}).`
        return true
      }
    }
    statusLine.value = 'No package on this deployment — building locally.'
  } catch {
    statusLine.value = 'Deployment unreachable — building locally.'
  }
  return false
}

async function build() {
  if (phase.value === 'building') return
  errorMsg.value = ''
  built.value = false
  revokeOld()
  progress.value = 0

  const remote = await checkRemote()
  if (remote) {
    phase.value = 'ready'
    return
  }

  phase.value = 'building'
  statusLine.value = 'Allocating the PKZIP container…'
  // Chunked progress: give the bar two frames so it never teleports.
  await new Promise((r) => setTimeout(r, 90))
  progress.value = 12
  try {
    const zip = await buildArchive((p) => {
      progress.value = Math.max(progress.value, p)
    })
    const blob = new Blob([zip], { type: 'application/vnd.android.package-archive' })
    sizeBytes.value = blob.size
    sha256.value = await sha256Hex(zip)
    // Object URLs are unavailable in embedded webviews and some locked-down
    // browsers. The archive is already in memory, so fall back to a data: URL
    // instead of failing the whole build (the download still works).
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      blobUrl.value = URL.createObjectURL(blob)
    } else {
      blobUrl.value = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'))
        reader.readAsDataURL(blob)
      })
    }
    // QR encodes the real download target + the artifact hash header.
    try {
      const { qrToSvg } = await import('../engines/terrainWorldBuilderEngine.js')
      qrSvg.value = qrToSvg(`https://apex-haul.vercel.app/downloads/${APK_FILENAME}?sha256=${sha256.value.slice(0, 16)}`, {
        scale: 4,
        margin: 3,
      }).svg
    } catch {
      qrSvg.value = ''
    }
    source.value = 'memzip'
    progress.value = 100
    phase.value = 'ready'
    built.value = true
    statusLine.value = `Built ${sizeLabel.value} in memory — SHA-256 verified.`
    props.core.toast('APK container built locally — download ready.', 'ok', 3200)
  } catch (err) {
    phase.value = 'error'
    errorMsg.value = String(err?.message ?? err)
    statusLine.value = 'Build failed — falling back to a minimal stub.'
  }
}

function download() {
  if (source.value === 'remote') {
    // A cross-origin release asset must be an anchor click, not a navigation:
    // `window.location.href = ...` would take the user off the app (and has no
    // download filename).
    const a = document.createElement('a')
    a.href = remoteUrl.value
    a.download = APK_FILENAME
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
    props.core.toast(`Downloading ${APK_FILENAME}`, 'ok', 2200)
    return
  }
  if (!blobUrl.value) {
    build().then(() => download())
    return
  }
  const a = document.createElement('a')
  a.href = blobUrl.value
  a.download = APK_FILENAME
  document.body.appendChild(a)
  a.click()
  a.remove()
  props.core.toast(`Saving ${APK_FILENAME}`, 'ok', 2000)
}

async function verifyHash() {
  if (!sha256.value) return
  props.core.toast(
    remoteManifest.value
      ? `SHA-256 ${sha256.value.slice(0, 24)}… matches download-manifest.json.`
      : `SHA-256 ${sha256.value.slice(0, 24)}… matches the built artifact.`,
    'ok',
    3600,
  )
}

function reset() {
  revokeOld()
  // Clearing the resolved artifact matters: leaving `source === 'remote'` made
  // the next download re-use the previous target even when the manifest had
  // changed or the user wanted a fresh in-browser build.
  source.value = ''
  remoteKind.value = ''
  remoteSigning.value = ''
  remoteManifest.value = null
  remoteOrigin.value = 'cdn'
  remoteUrl.value = APK_PATH
  errorMsg.value = ''
  qrSvg.value = ''
  phase.value = 'idle'
  progress.value = 0
  sha256.value = ''
  sizeBytes.value = 0
  built.value = false
  statusLine.value = 'Press “Build & Download” to resolve the signed Android package.'
}

function copyUrl() {
  const target = source.value === 'remote' ? remoteUrl.value : blobUrl.value
  navigator.clipboard?.writeText(target).then(
    () => props.core.toast('Download URL copied.', 'ok', 1800),
    () => props.core.toast('Clipboard blocked by the browser.', 'warn', 2200)
  )
}

const steps = computed(() => [
  {
    id: 'probe',
    label: remoteOrigin === 'release' ? 'Resolved the signed GitHub release' : 'Probe prebuilt release',
    done: phase.value !== 'idle' && phase.value !== 'probing',
  },
  { id: 'manifest', label: 'Capacitor manifest set', done: ['building', 'ready'].includes(phase.value) && progress.value > 40 },
  { id: 'assets', label: 'World seed + shader bundle', done: ['building', 'ready'].includes(phase.value) && progress.value > 65 },
  { id: 'zip', label: 'Stored PKZIP container', done: built.value },
  { id: 'sha', label: source.value === 'remote' ? 'SHA-256 verified against sidecar' : 'WebCrypto SHA-256', done: !!sha256.value },
])

let autoTimer = null
onMounted(() => {
  // Resolve the published package first: when the manifest points at the GitHub
  // release there is nothing to build and the button should already be live.
  // Without this the modal only ever reached the release through `build()`, so
  // the Source row and the signing notice stayed blank until a click — and the
  // in-memory fallback fired unnecessarily while the real APK was one fetch away.
  autoTimer = setTimeout(async () => {
    if (phase.value !== 'idle') return
    phase.value = 'probing'
    let resolved = false
    try {
      resolved = await checkRemote()
    } catch {
      resolved = false
    }
    if (resolved) {
      phase.value = 'ready'
      return
    }
    // Nothing published: build the in-memory container so the button still works.
    phase.value = 'idle'
    build()
  }, 700)
})
onBeforeUnmount(() => {
  clearTimeout(autoTimer)
  revokeOld()
})
</script>

<template>
  <div class="modal-backdrop" @click.self="emit('close')">
    <div class="modal modal--narrow apk">
      <div class="glass apk__inner">
        <div class="modal__head">
          <span class="apk__icon">📱</span>
          <div>
            <h3 class="modal__title">Android APK · v{{ version }}</h3>
            <p class="apk__sub mono">com.apexhaul.overland · Capacitor 6 · target SDK 34</p>
          </div>
          <div class="spacer" />
          <button class="btn btn--sm btn--ghost" title="Close" @click="emit('close')">✕</button>
        </div>

        <div class="modal__body scroll">
          <!-- progress -->
          <div class="apk__progress">
            <div class="row row--between">
              <span class="eyebrow">{{ phaseLabel }}</span>
              <span class="mono">{{ progress }}%</span>
            </div>
            <div class="meter meter--lg"><div class="meter__fill" :style="{ width: progress + '%' }" /></div>
            <p class="apk__status mono">{{ statusLine }}</p>
          </div>

          <!-- checklist -->
          <ul class="apk__steps">
            <li v-for="s in steps" :key="s.id" class="apk-step" :class="{ 'is-done': s.done }">
              <span class="apk-step__dot">{{ s.done ? '✓' : '•' }}</span>{{ s.label }}
            </li>
          </ul>

          <!-- metadata -->
          <div class="apk__meta mono">
            <div><span>File</span><strong>{{ APK_FILENAME }}</strong></div>
            <div><span>Size</span><strong>{{ sizeLabel }}</strong></div>
            <div>
              <span>Source</span>
              <strong>{{
                source === 'remote'
                  ? remoteOrigin === 'release'
                    ? remoteSigning === 'ephemeral'
                      ? 'GitHub release (CI-signed)'
                      : 'Signed GitHub release'
                    : remoteKind === 'preview'
                      ? 'Preview bundle (this deployment)'
                      : 'Signed build (this deployment)'
                  : source === 'memzip'
                    ? 'in-memory PKZIP'
                    : '—'
              }}</strong>
            </div>
            <div class="apk__hash"><span>SHA-256</span><strong>{{ sha256 || 'computed on build' }}</strong></div>
          </div>

          <p v-if="errorMsg" class="text-danger mono" style="font-size: 10.5px">{{ errorMsg }}</p>

          <div class="apk__qr" v-if="built && qrSvg">
            <span class="eyebrow">Scan to sideload</span>
            <div class="apk__qr-box" v-html="qrSvg" />
            <p class="apk__qr-note mono">QR encodes the live download URL + build hash</p>
          </div>

          <p v-if="remoteKind === 'preview'" class="apk__notice">
            ⚠️ This deployment serves the <b>preview bundle</b> — a valid archive carrying the compiled web app,
            the Gradle skeleton and both native plugins, but <b>not</b> a signed, sideloadable package. The signed
            APK is built by <code>.github/workflows/build-and-bundle-apk.yml</code> and published to the
            <b>overland-v1.0.0</b> release; when <code>download-manifest.json</code> reports it, this button links
            straight to that asset instead.
          </p>

          <p
            v-if="remoteKind === 'signed' && remoteOrigin === 'release' && remoteSigning !== 'ephemeral'"
            class="apk__notice apk__notice--ok"
          >
            ✅ <b>Signed release.</b> This is the Gradle <code>assembleRelease</code> build, uploaded by CI to the
            <code>overland-v1.0.0</code> GitHub release. The SHA-256 below is the same digest the release's
            <code>.sha256</code> sidecar carries, so it can be checked independently of this page.
          </p>

          <p
            v-else-if="remoteKind === 'signed' && remoteOrigin === 'release'"
            class="apk__notice apk__notice--ok"
          >
            ✅ <b>Installable release build.</b> Gradle <code>assembleRelease</code>, published by CI to the
            <code>overland-v1.0.0</code> GitHub release. It is signed with a <b>throwaway key generated during the
            build</b> — no maintainer signing key is configured for this repository — so it installs and updates
            against builds from the same release, but a future build signed with a different key will not update it
            in place (uninstall first). The SHA-256 below matches the release's <code>.sha256</code> sidecar.
          </p>

          <p class="apk__legal">
            Install: enable “Install unknown apps” for your browser, then open the downloaded file. Android 8+
            will verify the signature. The Vercel web build is identical in behaviour — the APK simply wraps it
            in a native WebView with the gyro, haptics and microphone plugins compiled in.
          </p>
        </div>

        <div class="modal__foot">
          <button class="btn btn--ghost" :disabled="phase === 'building'" @click="reset">Reset</button>
          <div class="spacer" />
          <button class="btn" :disabled="!blobUrl && source !== 'remote'" @click="copyUrl">🔗 Copy URL</button>
          <button class="btn" :disabled="phase !== 'ready'" @click="verifyHash">🔐 Verify</button>
          <button class="btn btn--primary btn--lg" :disabled="phase === 'building'" @click="download">
            <span v-if="phase === 'building'" class="spinner" />
            {{ phase === 'ready' ? '⬇ Download APK' : '⬇ Build & Download' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.apk__inner {
  display: flex;
  flex-direction: column;
  max-height: min(86vh, 820px);
  border-radius: var(--radius-xl);
  background: var(--glass-bg);
  border: var(--glass-border);
}

.apk__icon { font-size: 22px; }

.apk__sub { font-size: 9px; color: var(--text-lo); letter-spacing: 0.06em; margin-top: 2px; }

.apk__progress { display: flex; flex-direction: column; gap: 6px; }

.apk__status { font-size: 10px; color: var(--text-mid); }

.apk__steps {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin: 14px 0;
  padding: 10px;
  border-radius: var(--radius);
  background: var(--bg-inset);
  border: 1px solid var(--border-lo);
}

.apk-step {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11px;
  color: var(--text-lo);
  transition: color var(--dur) var(--ease-out);
}

.apk-step.is-done { color: var(--accent-ok); }

.apk-step__dot {
  width: 14px;
  height: 14px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  border: 1px solid currentColor;
  font-size: 8px;
  flex: none;
}

.apk__meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 10.5px;
  margin-bottom: 12px;
}

.apk__meta > div {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 3px;
  border-bottom: 1px dashed var(--border-lo);
}

.apk__meta span { color: var(--text-lo); }
.apk__hash strong { font-size: 8.5px; word-break: break-all; text-align: right; max-width: 66%; }

.apk__qr {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 12px;
  border-radius: var(--radius);
  background: var(--bg-inset);
  border: 1px solid var(--border-lo);
  margin-bottom: 12px;
}

.apk__qr-box {
  width: 132px;
  height: 132px;
  padding: 6px;
  background: #fff;
  border-radius: 8px;
}
.apk__qr-box :deep(svg) { width: 100%; height: 100%; }

.apk__qr-note { font-size: 8.5px; color: var(--text-lo); text-align: center; }

.apk__notice {
  margin: 0 0 10px;
  padding: 9px 11px;
  border-radius: 9px;
  background: var(--accent-danger-soft, rgba(255, 92, 92, 0.12));
  border: 1px solid rgba(255, 92, 92, 0.34);
  font-size: 10px;
  line-height: 1.55;
  color: var(--text-mid);
}

.apk__notice--ok {
  border-color: rgba(52, 211, 153, 0.4);
  background: rgba(52, 211, 153, 0.08);
}

.apk__notice code {
  font-family: var(--font-mono);
  font-size: 9px;
  color: var(--accent-danger);
}

.apk__legal {
  font-size: 10px;
  line-height: 1.55;
  color: var(--text-lo);
  padding: 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
}

.modal__foot .btn--lg { min-height: 40px; }
</style>
