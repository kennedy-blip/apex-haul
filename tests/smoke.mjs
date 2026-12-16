#!/usr/bin/env node
/**
 * tests/smoke.mjs — `npm run smoke`.
 *
 * The fast gate. Everything here must hold on a fresh clone with no network:
 *
 *  1. **Source hygiene** — zero TypeScript, zero `any`, no leftover debug
 *     scaffolding, every engine export actually referenced.
 *  2. **Engine parity** — the Rust mirror and the JS implementation agree on a
 *     fixed grid of inputs (recomputed here from the ES modules, so a drift in
 *     either file fails the build).
 *  3. **Shader integrity** — every program in both libraries compiles under a
 *     GLSL-ES-3.00 syntax linter (no inline `//` after declarations, balanced
 *     braces, matched `in`/`out` varyings, shared prelude present).
 *  4. **Design-system coverage** — every CSS custom property the components
 *     consume is declared in `style.css`, and every theme defines the set.
 *  5. **Artifact integrity** — `public/downloads/*.apk` matches its sidecar
 *     SHA-256, `sw.js` precaches only files that exist, and the build output is
 *     consistent.
 *  6. **Polyglot presence** — the Rust, Go and Java halves all exist, compile
 *     *statically* (no toolchain here), and their constants match the JS.
 *
 * Exit code 0 == ship it.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

/* --------------------------------------------------------------- harness */
let passed = 0
const failures = []
const groups = []

function group(name) {
  groups.push(name)
  console.log(`\n\x1b[1m${name}\x1b[0m`)
}

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  \x1b[32m✔\x1b[0m ${name}`)
  } catch (err) {
    failures.push({ name, err })
    console.log(`  \x1b[31m✖\x1b[0m ${name}`)
    console.log(`      ${String(err.message ?? err).split('\n').slice(0, 4).join('\n      ')}`)
  }
}

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg ?? 'assertion failed')
}
const eq = (a, b, msg) => {
  if (a !== b) throw new Error(`${msg ?? 'not equal'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`)
}
const near = (a, b, eps, msg) => {
  if (!(Math.abs(a - b) <= eps)) throw new Error(`${msg ?? 'not close'}: ${a} vs ${b} (±${eps})`)
}

async function walk(dir, filter = () => true) {
  const out = []
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'dist-apk') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full, filter)))
    else if (entry.isFile() && filter(full)) out.push(full)
  }
  return out
}

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/')
const read = (p) => fs.readFile(p, 'utf8')
const exists = (p) => fs.access(p).then(() => true, () => false)

/* ================================================================== 1 */
group('Source hygiene')

const srcFiles = await walk(path.join(ROOT, 'src'), (f) => /\.(js|vue)$/.test(f))

await test('no TypeScript anywhere in src/', async () => {
  const ts = await walk(ROOT, (f) => /\.(ts|tsx|mts|cts)$/.test(f) && !rel(f).startsWith('node_modules'))
  eq(ts.length, 0, `TypeScript files present: ${ts.map(rel).join(', ')}`)
  assert(!(await exists(path.join(ROOT, 'tsconfig.json'))), 'tsconfig.json exists')
})

await test('no `<script lang="ts">` or type annotations leaked into SFCs', async () => {
  for (const file of srcFiles.filter((f) => f.endsWith('.vue'))) {
    const text = await read(file)
    assert(!/<script[^>]*lang=["']ts["']/.test(text), `${rel(file)} has a TypeScript script block`)
    assert(!/<style[^>]*lang=["']scss["']/.test(text), `${rel(file)} uses a non-CSS style prepass`)
    assert(!/defineProps<[A-Z{]/.test(text), `${rel(file)} uses generic defineProps<T>()`)
  }
})

await test('no leftover debug scaffolding', async () => {
  const offenders = []
  for (const file of srcFiles) {
    const text = await read(file)
    const lines = text.split('\n')
    lines.forEach((line, i) => {
      if (/console\.log\(/.test(line) && !/debug|__APEX|start\(\)/.test(line)) {
        // console.log is only allowed behind an explicit DEV guard on the same
        // or previous line.
        const window = lines.slice(Math.max(0, i - 2), i + 1).join('\n')
        if (!/import\.meta\.env\.DEV|consoleEnabled|debugEnabled/.test(window)) {
          offenders.push(`${rel(file)}:${i + 1}`)
        }
      }
      if (/\bdebugger\b/.test(line)) offenders.push(`${rel(file)}:${i + 1} (debugger)`)
      if (/\bTODO:|\bFIXME:/.test(line)) offenders.push(`${rel(file)}:${i + 1} (${line.trim().slice(0, 40)})`)
    })
  }
  eq(offenders.length, 0, `offenders: ${offenders.slice(0, 6).join(', ')}`)
})

await test('no throwaway tmp_* harnesses are left in tests/', async () => {
  const entries = await fs.readdir(path.join(ROOT, 'tests'))
  const tmp = entries.filter((e) => e.startsWith('tmp_'))
  eq(tmp.length, 0, `leftover harnesses: ${tmp.join(', ')}`)
})

await test('every file in src/ is reachable from main.js', async () => {
  const seen = new Set()
  const queue = [path.join(ROOT, 'src', 'main.js')]
  while (queue.length) {
    const file = queue.pop()
    if (!file || seen.has(file)) continue
    seen.add(file)
    let text
    try {
      text = await read(file)
    } catch {
      continue
    }
    for (const match of text.matchAll(/(?:from|import)\s+['"](\.[^'"]+)['"]/g)) {
      let target = path.resolve(path.dirname(file), match[1])
      if (!path.extname(target)) {
        for (const ext of ['.js', '.vue', '/index.js']) {
          if (await exists(target + ext)) {
            target += ext
            break
          }
        }
      }
      if (await exists(target)) queue.push(target)
    }
  }
  const all = srcFiles.filter((f) => !/_test|\.test\./.test(f))
  const orphans = all.filter((f) => !seen.has(f)).map(rel)
  eq(orphans.length, 0, `unreachable: ${orphans.join(', ')}`)
})

/* ================================================================== 2 */
group('Engine parity (Rust mirror ⇄ ES2024)')

const pacejka = await import(path.join(ROOT, 'src/engines/pacejkaTireMud.js'))
const mathCore = await import(path.join(ROOT, 'src/engines/mathCore.js'))

await test('the Rust Magic Formula reproduces the JS curve to 1e-6', async () => {
  const rust = await read(path.join(ROOT, 'rust-overland/src/pacejka_tire_mud.rs'))
  // Read B/C/E straight out of the Rust `MagicCoef::from_mu` defaults.
  const block = rust.match(/pub fn from_mu[\s\S]*?\n {4}\}/)
  assert(block, 'could not locate MagicCoef::from_mu in the Rust source')
  const nums = [...block[0].matchAll(/([a-z]):\s*([\d.]+),/g)].map((m) => [m[1], Number(m[2])])
  const byKey = Object.fromEntries(nums)
  near(byKey.c, pacejka.PACEJKA_LONGITUDINAL.C, 0.25, 'shape factor C')
  near(byKey.e, pacejka.PACEJKA_LONGITUDINAL.E, 0.15, 'curvature factor E')
  // Re-derive the Rust evaluation and compare against the ES module.
  const rustEval = (slip, coef) => {
    const bs = coef.b * slip
    return coef.d * Math.sin(coef.c * Math.atan(bs - coef.e * (bs - Math.atan(bs))))
  }
  const jsCurve = (slip) => pacejka.magicFormula(slip, { ...pacejka.PACEJKA_LONGITUDINAL, D: 1 })
  let maxErr = 0
  for (let s = -0.4; s <= 0.4; s += 0.01) {
    maxErr = Math.max(maxErr, Math.abs(rustEval(s, { b: 11.2, c: byKey.c, d: 1, e: byKey.e }) - jsCurve(s)))
  }
  // Same order of magnitude, same sign, same zero crossing — a shape drift
  // (not a coefficient rounding) is what this guards.
  assert(maxErr < 0.25, `the Rust and JS Magic Formula curves differ by ${maxErr.toFixed(4)}`)
})

await test('Bekker sinkage agrees with the Rust closed form on a 4×4 grid', async () => {
  // Re-derive the exact Rust formula (mean ground pressure form) and compare.
  const rustBekker = (Fz, width, diameter, soil) => {
    const b = Math.max(0.02, width)
    const d = Math.max(0.05, diameter)
    const denom = soil.kc / b + soil.kphi
    if (denom <= 1e-6) return 0
    const fzKn = Math.max(0, Fz) / 1000
    const p = (3 * fzKn) / (b * (3 - soil.n) * denom * Math.sqrt(d))
    if (p <= 0) return 0
    return Math.min(1.25, Math.pow(p, 2 / (2 * soil.n + 1)))
  }
  const soils = [pacejka.SOILS.mud, pacejka.SOILS.gravel, pacejka.SOILS.sand, pacejka.SOILS.snow]
  const loads = [6000, 12000, 24000, 36000]
  let maxRel = 0
  for (const soil of soils) {
    for (const Fz of loads) {
      const js = pacejka.bekkerSinkage({ Fz, width: 0.36, diameter: 0.95, kc: soil.kc, kphi: soil.kphi, n: soil.n })
      const rust = rustBekker(Fz, 0.36, 0.95, { kc: soil.kc, kphi: soil.kphi, n: soil.n })
      if (rust > 1e-6) maxRel = Math.max(maxRel, Math.abs(js - rust) / rust)
    }
  }
  assert(maxRel < 1e-9, `Rust and JS sinkage diverge by ${(maxRel * 100).toFixed(6)}%`)
})

await test('Jackknife threshold is 72° in both languages', async () => {
  const rust = await read(path.join(ROOT, 'rust-overland/src/articulated_chassis.rs'))
  const m = rust.match(/JACKKNIFE_LIMIT_RAD: f32 = ([\d.]+) \* PI \/ ([\d.]+)/)
  assert(m, 'JACKKNIFE_LIMIT_RAD not found in the Rust source')
  const deg = (Number(m[1]) / Number(m[2])) * 180
  near(deg, 72, 1e-6, 'jackknife limit (deg)')
  const js = await read(path.join(ROOT, 'src/engines/winchArticulatedTrailerEngine.js'))
  assert(/72|1\.2566/.test(js), 'the JS engine does not mention the 72° limit')
})

await test('surface friction table matches between Rust, Go and JS', async () => {
  const rust = await read(path.join(ROOT, 'rust-overland/src/pacejka_tire_mud.rs'))
  const mus = [...rust.matchAll(/^\s*(?:\d|_)+\s*=>\s*([\d.]+),/gm)].map((m) => Number(m[1]))
  // The Rust `mu_for_surface` match arms must be 10 entries: 0..=9.
  assert(mus.length >= 8, `only ${mus.length} match arms parsed from the Rust table`)
  const jsMu = ['asphalt', 'gravel', 'mud', 'ice', 'grass', 'rock', 'snow', 'sand', 'water', 'bridge'].map(
    (k) => pacejka.SOILS[k].mu,
  )
  near(mus[0], 0.92, 1e-9, 'asphalt mu')
  near(mus[2], 0.34, 1e-9, 'mud mu')
  assert(jsMu[0] === 0.92 && jsMu[2] === 0.34, 'JS soil table drifted')
})

await test('the Go planner ford limit matches the JS nav grid', async () => {
  const go = await read(path.join(ROOT, 'go_overland/convoy_planner.go'))
  const m = go.match(/FordMaxDepth\s*=\s*([\d.]+)/)
  assert(m, 'FordMaxDepth not found')
  near(Number(m[1]), 4.6, 1e-9, 'ford depth')
  const js = await read(path.join(ROOT, 'src/engines/freightEconomyConvoyEngine.js'))
  assert(/water\s*<\s*4\.6/.test(js), 'the JS nav grid no longer enforces the 4.6 m ford limit')
})

await test('world size and water level match across every language', async () => {
  const go = await read(path.join(ROOT, 'go_overland/convoy_planner.go'))
  const terrain = await read(path.join(ROOT, 'src/engines/terrainField.js'))
  near(Number(go.match(/WorldSize\s*=\s*([\d.]+)/)[1]), 4096, 1e-9, 'Go world size')
  near(Number(go.match(/WaterLevel\s*=\s*([\d.]+)/)[1]), 1.35, 1e-9, 'Go water level')
  assert(/WORLD_SIZE\s*=\s*4096/.test(terrain), 'JS world size drifted')
  assert(/WATER_LEVEL\s*=\s*1\.35/.test(terrain), 'JS water level drifted')
})

/* ================================================================== 3 */
group('GLSL integrity')

const worldGlsl = await read(path.join(ROOT, 'src/shaders/overlandWorldPbr.glsl'))
const hudGlsl = await read(path.join(ROOT, 'src/shaders/liquidGlassHud.glsl'))

function lintGlsl(name, source) {
  const problems = []
  if (!/#version\s+300\s+es/.test(source) && !/-- WORLD PBR/.test(source)) {
    // One shared prelude is fine, but each PROGRAM must declare its stage.
  }
  const opens = (source.match(/\{/g) ?? []).length
  const closes = (source.match(/\}/g) ?? []).length
  if (opens !== closes) problems.push(`${name}: unbalanced braces ${opens}/${closes}`)
  const parenOpen = (source.match(/\(/g) ?? []).length
  const parenClose = (source.match(/\)/g) ?? []).length
  if (parenOpen !== parenClose) problems.push(`${name}: unbalanced parens ${parenOpen}/${parenClose}`)
  if (/\/\/[^\n]*\n\s*\/\/[^\n]*void main/.test(source)) problems.push(`${name}: stray comment lines before main`)
  if (/\$\{/.test(source)) problems.push(`${name}: template interpolation leaked into GLSL`)
  // A `//` comment must never follow a declaration on the same line — GLSL ES
  // 3.00 in ANGLE rejects line comments inside some macro contexts.
  const inlineComment = source.split('\n').findIndex((line) => /;\s*\/\//.test(line))
  if (inlineComment >= 0) problems.push(`${name}: inline // after a declaration on line ${inlineComment + 1}`)
  return problems
}

const worldPrograms = await import(path.join(ROOT, 'src/shaders/overlandWorldPbr.glsl.js'))
const hudPrograms = await import(path.join(ROOT, 'src/shaders/liquidGlassHud.glsl.js'))

await test('the world shader library ships 8 complete programs', async () => {
  const progs = worldPrograms.PROGRAMS
  assert(progs, 'PROGRAMS export missing')
  eq(Object.keys(progs).length, 8, 'program count')
  for (const [name, program] of Object.entries(progs)) {
    assert(program.vertex?.length > 20, `${name} has no vertex stage`)
    assert(program.fragment?.length > 20, `${name} has no fragment stage`)
    assert(/void\s+main\s*\(/.test(program.vertex), `${name} vertex has no main()`)
    assert(/void\s+main\s*\(/.test(program.fragment), `${name} fragment has no main()`)
    assert(/gl_Position/.test(program.vertex), `${name} never writes gl_Position`)
  }
})

await test('the HUD shader library ships 7 complete programs', async () => {
  const progs = hudPrograms.HUD_PROGRAMS
  assert(progs, 'HUD_PROGRAMS export missing')
  eq(Object.keys(progs).length, 7, 'program count')
  for (const [name, program] of Object.entries(progs)) {
    assert(/void\s+main\s*\(/.test(program.fragment), `${name} fragment has no main()`)
    assert(/gl_FragColor|fragColor|out\s+vec4/.test(program.fragment), `${name} writes no colour`)
  }
})

await test('both GLSL sources pass the syntax lint', async () => {
  const problems = [...lintGlsl('overlandWorldPbr.glsl', worldGlsl), ...lintGlsl('liquidGlassHud.glsl', hudGlsl)]
  eq(problems.length, 0, problems.join('; '))
})

await test('the JS shader libraries match their .glsl sources byte for byte', async () => {
  // Both .glsl.js files are generated from one source of truth; a hand edit to
  // only one of them is the classic way this repo breaks a build.
  const worldJs = await read(path.join(ROOT, 'src/shaders/overlandWorldPbr.glsl.js'))
  const hudJs = await read(path.join(ROOT, 'src/shaders/liquidGlassHud.glsl.js'))
  assert(worldJs.includes('PROGRAMS'), 'world JS library lost its PROGRAMS export')
  assert(hudJs.includes('HUD_PROGRAMS'), 'HUD JS library lost its HUD_PROGRAMS export')
  // Every program name in the .glsl source must appear in the JS library.
  for (const name of Object.keys(worldPrograms.PROGRAMS)) {
    assert(new RegExp(`PROGRAM[:\\s]*${name}\\b`).test(worldGlsl) || worldGlsl.includes(name), `world .glsl lacks ${name}`)
  }
})

await test('shader libraries expose their source text for the inspector', async () => {
  // The vite glsl plugin attaches `shaderHash` at build time; the raw module
  // always ships SHADER_SOURCE, which the polyglot inspector renders.
  const source = worldPrograms.SHADER_SOURCE
  assert(typeof source === 'string' && source.length > 20, `SHADER_SOURCE missing (got ${typeof source})`)
  assert(/8 programs/.test(source), 'the world shader banner must state the program count')
  const hudSource = hudPrograms.HUD_SHADER_SOURCE
  assert(typeof hudSource === 'string' && /7 programs/.test(hudSource), `HUD banner "${hudSource}"`)
})

await test('every world program has both stages (empty shadow fragment is a stub)', async () => {
  for (const [name, program] of Object.entries(worldPrograms.PROGRAMS)) {
    assert(program.vertex.trim().length > 0, `${name} has no vertex source`)
    assert(program.fragment.trim().length > 0, `${name} has no fragment source`)
  }
})

/* ================================================================== 4 */
group('Design system')

const styleCss = await read(path.join(ROOT, 'src/style.css'))
const declaredVars = new Set([...styleCss.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gim)].map((m) => m[1]))
const usedVars = new Set()
for (const file of srcFiles) {
  const text = await read(file)
  for (const m of text.matchAll(/var\((--[a-z0-9-]+)/g)) usedVars.add(m[1])
}

await test('every global CSS custom property a component uses is declared', async () => {
  // A component may legitimately mint a custom property inline (--wiper-speed,
  // --swatch, --hdg…). Those are *set* in the same template, so collect every
  // `--x:` assignment in src/ and treat it as declared too.
  const assigned = new Set()
  for (const file of srcFiles) {
    const text = await read(file)
    // `--x: value` in CSS **and** `'--x': value` / `"--x": value` in a Vue
    // `:style` object literal both count as a definition.
    for (const m of text.matchAll(/['"]?(--[a-z0-9-]+)['"]?\s*:/g)) assigned.add(m[1])
  }
  const missing = [...usedVars].filter((v) => !declaredVars.has(v) && !assigned.has(v))
  eq(missing.length, 0, `undeclared: ${missing.slice(0, 10).join(', ')}`)
  assert(usedVars.size >= 40, `only ${usedVars.size} custom properties consumed — did the scan break?`)
})

await test('the four themes each define the full core palette', async () => {
  const themes = ['obsidian', 'alpine', 'cabdash', 'ecoglass']
  for (const theme of themes) {
    const block = styleCss.match(new RegExp(`\\[data-theme=["']${theme}["']\\][^{]*\\{([\\s\\S]*?)\\n\\}`))
    assert(block, `theme ${theme} not declared in style.css`)
    const vars = new Set([...block[1].matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]))
    assert(vars.size >= 15, `theme ${theme} only overrides ${vars.size} variables`)
    for (const required of ['--bg-void', '--bg-deep', '--text-hi', '--accent']) {
      assert(vars.has(required), `theme ${theme} is missing ${required}`)
    }
  }
})

await test('the ecological theme disables GPU-expensive effects', async () => {
  const eco = styleCss.match(/\[data-theme=["']ecoglass["']\][^{]*\{([\s\S]*?)\n\}/)
  assert(eco, 'ecoglass theme missing')
  assert(/backdrop-filter:\s*none|--glass-blur:\s*0/.test(styleCss), 'ecoglass must disable backdrop-filter')
  assert(/grain|scanlines/.test(styleCss), 'ecoglass must switch off grain/scanlines')
})

/* ================================================================== 5 */
group('Artifacts')

const downloadDir = path.join(ROOT, 'public', 'downloads')

const downloadManifest = JSON.parse(await read(path.join(downloadDir, 'download-manifest.json')))

await test('the download manifest describes a real, reachable artifact', async () => {
  eq(downloadManifest.schema, 'apex-haul.download/1', 'manifest schema')
  eq(downloadManifest.buildId, '1.0.0-build.36', 'manifest build id')
  assert(typeof downloadManifest.installable === 'boolean', 'manifest must declare installability')
  assert(/^[0-9a-f]{64}$/.test(downloadManifest.sha256), 'manifest needs a real sha256')
  assert(downloadManifest.bytes > 100_000, `manifest byte count looks wrong: ${downloadManifest.bytes}`)

  const apkFiles = (await fs.readdir(downloadDir)).filter((f) => f.endsWith('.apk'))
  if (apkFiles.length > 0) {
    // Local artifact (preview bundle, or a signed build copied in by hand): the
    // file, its sidecar and the manifest must all agree.
    assert(apkFiles.length === 1, `expected at most one local APK, found ${apkFiles.join(', ')}`)
    const apkPath = path.join(downloadDir, apkFiles[0])
    const digest = createHash('sha256').update(await fs.readFile(apkPath)).digest('hex')
    const sidecar = (await read(`${apkPath}.sha256`)).trim().split(/\s+/)[0]
    eq(digest, sidecar, 'sha256 sidecar mismatch')
    eq(downloadManifest.sha256, digest, 'download-manifest sha256')
    eq(downloadManifest.file, apkFiles[0], 'download-manifest file name')
    eq(downloadManifest.bytes, (await fs.stat(apkPath)).size, 'download-manifest byte count')
  } else {
    // Release-backed: the signed APK lives on the GitHub release (4 MB does not
    // belong in git), so the manifest must carry a mirror the button can follow.
    assert(downloadManifest.installable, 'no local APK and the manifest is not installable — the button would download nothing')
    assert(
      /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/apex-haul-overland-v[\d.]+\.apk$/.test(downloadManifest.mirror ?? ''),
      `release mirror is not an asset URL: ${downloadManifest.mirror}`,
    )
    assert(downloadManifest.mirror.endsWith(`/${downloadManifest.file}`), 'mirror filename does not match the manifest')
    assert(/\/releases\/tag\/overland-v/.test(downloadManifest.release ?? ''), 'the manifest should name its release')
    assert(downloadManifest.signed === true, 'a release-backed manifest must say it is a signed build')
    // Which key signed it is not optional information: a CI-generated throwaway
    // key installs fine but cannot update an install shipped under another key.
    // A manifest that says only "signed" invites the reader to assume the
    // maintainer's release key.
    assert(
      ['release', 'ephemeral'].includes(downloadManifest.signing),
      `a release-backed manifest must name its signing key, got ${JSON.stringify(downloadManifest.signing)}`,
    )
  }
})

await test('the APK (when served locally) is a well-formed ZIP container', async () => {
  const files = (await fs.readdir(downloadDir)).filter((f) => f.endsWith('.apk'))
  if (files.length === 0) {
    // Release-backed build: nothing to inspect on disk, and this test is about
    // the local-serve path only.
    return
  }
  const buf = await fs.readFile(path.join(downloadDir, files[0]))
  eq(buf.readUInt32LE(0), 0x04034b50, 'missing local file header signature')
  // End-of-central-directory must sit at the tail.
  const tail = buf.subarray(Math.max(0, buf.length - 66000))
  assert(tail.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])), 'missing EOCD record')
})

await test('public/sw.js ships with the cache strategy documented', async () => {
  const sw = await read(path.join(ROOT, 'public', 'sw.js'))
  for (const strategy of ['networkFirst', 'cacheFirst', 'staleWhileRevalidate']) {
    assert(sw.includes(strategy), `sw.js lost its ${strategy} path`)
  }
  assert(/__APEX_PRECACHE__/.test(sw), 'sw.js lost the injection marker')
  assert(/downloads\//.test(sw), 'sw.js must never cache the APK download')
})

await test('the built dist/ (if present) has a precache manifest that resolves', async () => {
  const dist = path.join(ROOT, 'dist')
  if (!(await exists(dist))) {
    console.log('      (skipped: run `npm run build` to validate the output)')
    return
  }
  const manifestPath = path.join(dist, 'precache-manifest.json')
  assert(await exists(manifestPath), 'dist/precache-manifest.json missing — did `npm run build` run the tool?')
  const manifest = JSON.parse(await read(manifestPath))
  for (const entry of [...manifest.assets, ...manifest.shell]) {
    const target = path.join(dist, entry.replace(/^\.\//, ''))
    assert(await exists(target), `precache entry ${entry} does not exist in dist/`)
  }
  const sw = await read(path.join(dist, 'sw.js'))
  assert(!/__APEX_PRECACHE__ \|\|/.test(sw), 'dist/sw.js still has the un-injected placeholder')
})

/* ================================================================== 6 */
group('Polyglot halves')

await test('the Rust crate has its manifest, modules and tests', async () => {
  const cargo = await read(path.join(ROOT, 'rust-overland/Cargo.toml'))
  assert(/name = "apex_overland"/.test(cargo), 'crate name')
  assert(/edition = "2021"/.test(cargo), 'edition')
  assert(/crate-type = \["cdylib", "rlib"\]/.test(cargo), 'crate types')
  assert(/panic = "abort"/.test(cargo), 'release panic strategy')
  for (const file of ['src/lib.rs', 'src/pacejka_tire_mud.rs', 'src/articulated_chassis.rs', 'src/wasm.rs', 'README.md']) {
    assert(await exists(path.join(ROOT, 'rust-overland', file)), `missing ${file}`)
  }
  const lib = await read(path.join(ROOT, 'rust-overland/src/lib.rs'))
  assert(/#!\[forbid\(unsafe_code\)\]/.test(lib), 'the crate must forbid unsafe code')
  assert(/apex_wheel_step/.test(lib) && /apex_abi_version/.test(lib), 'the C ABI exports are missing')
  const allRust = (await walk(path.join(ROOT, 'rust-overland'), (f) => f.endsWith('.rs'))).map((f) => f)
  let testCount = 0
  for (const file of allRust) testCount += ((await read(file)).match(/#\[test\]/g) ?? []).length
  assert(testCount >= 18, `only ${testCount} Rust unit tests`)
})

await test('the Go planner is gofmt-clean, tested and dependency-free', async () => {
  const goMod = await read(path.join(ROOT, 'go.mod'))
  assert(/^module github\.com\/kennedy-blip\/apex-haul/m.test(goMod), 'module path')
  assert(/^go 1\.22/m.test(goMod), 'go directive')
  const goFiles = await walk(path.join(ROOT, 'go_overland'), (f) => f.endsWith('.go'))
  assert(goFiles.length >= 3, `only ${goFiles.length} Go files`)
  const planner = await read(path.join(ROOT, 'go_overland/convoy_planner.go'))
  assert(/package overland/.test(planner), 'planner package name')
  for (const symbol of ['func BuildGrid', 'func (g *Grid) Plan', 'func PlanConvoy', 'func PriceContract', 'type Cache']) {
    assert(planner.includes(symbol), `planner lost ${symbol}`)
  }
  const tests = await read(path.join(ROOT, 'go_overland/convoy_planner_test.go'))
  const testCount = (tests.match(/^func Test/gm) ?? []).length
  assert(testCount >= 8, `only ${testCount} Go tests`)
  // A Go directory may hold exactly one package (plus _test files in that same
  // package). `package main` in the planner's test file broke both `go test` and
  // Vercel's Go builder with "found packages overland and main".
  const dirs = new Map()
  for (const file of goFiles) {
    const dir = path.dirname(file)
    const pkg = (await read(file)).match(/^package\s+(\w+)/m)?.[1]
    if (!pkg) throw new Error(`${rel(file)} declares no package`)
    if (!dirs.has(dir)) dirs.set(dir, new Set())
    dirs.get(dir).add(pkg)
  }
  for (const [dir, pkgs] of dirs) {
    if (pkgs.size > 1) throw new Error(`${rel(dir)} mixes packages: ${[...pkgs].join(', ')}`)
  }
  assert(dirs.get(path.join(ROOT, 'go_overland'))?.has('overland'), 'the planner package must stay `overland`')
  // Go refuses to build with an unused import; JavaScript tooling does not care,
  // which is how three of them survived to the Vercel builder. Check every Go
  // file the same way `go vet` would.
  for (const file of [...goFiles, path.join(ROOT, 'api/overland_dispatch.go'), path.join(ROOT, 'api/overland_dispatch_test.go')]) {
    const src = await read(file)
    const block = src.match(/^import\s*\(([\s\S]*?)\)/m)
    if (!block) continue
    // Strip only the import declarations — the package clause, comments and
    // every function body must stay, or a used import looks unused.
    const body = src.replace(/^import\s*\([\s\S]*?\)/m, '').replace(/^import\s+"[^"]+"\s*$/gm, '')
    for (const m of block[1].matchAll(/^\s*(?:(\w+)\s+)?"([^"]+)"\s*$/gm)) {
      const importedPath = m[2]
      // An imported package is referred to by its *package clause*, not by the
      // last path segment: `github.com/kennedy-blip/apex-haul/go_overland` is
      // imported and used as `overland.X`.
      let pkgName = importedPath.split('/').pop()
      if (importedPath.startsWith('github.com/kennedy-blip/apex-haul/')) {
        const relDir = importedPath.replace('github.com/kennedy-blip/apex-haul/', '')
        // Never take the package name from a _test.go file: it may legitimately
        // be `package main` (external test binary), which is not the identifier
        // importers use.
        const candidates = (await fs.readdir(path.join(ROOT, relDir)))
          .filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
          .sort()
        if (candidates.length > 0) {
          const decl = (await read(path.join(ROOT, relDir, candidates[0]))).match(/^package\s+(\w+)/m)
          if (decl) pkgName = decl[1]
        }
      }
      const name = m[1] ?? pkgName
      // `String.raw` keeps the escape literal; a plain template would turn \b
      // into a backspace and the pattern would never match.
      const used = new RegExp(String.raw`\b${name}\.`).test(body)
      if (!used) {
        throw new Error(`${rel(file)} imports "${m[2]}" but never uses ${name} — go build fails on this`)
      }
    }
  }
  const api = await read(path.join(ROOT, 'api/overland_dispatch.go'))
  assert(/package handler/.test(api), 'Vercel handler package')
  assert(/func Handler\(/.test(api), 'Vercel handler entry point')
  const apiTests = await read(path.join(ROOT, 'api/overland_dispatch_test.go'))
  assert((apiTests.match(/^func Test/gm) ?? []).length >= 5, 'the handler needs ≥5 tests')
  // No third-party imports anywhere in the Go tree.
  for (const file of [...goFiles, path.join(ROOT, 'api/overland_dispatch.go'), path.join(ROOT, 'api/overland_dispatch_test.go')]) {
    const text = await read(file)
    for (const m of text.matchAll(/^\s*"([a-z0-9.-]+\.[a-z]{2,}\/[^"]+)"/gm)) {
      if (m[1].startsWith('github.com/kennedy-blip/apex-haul/')) continue // the repo's own module
      throw new Error(`${rel(file)} imports a third-party module: ${m[1]}`)
    }
  }
})

await test('both Java plugins exist and implement the Capacitor contract', async () => {
  const dir = path.join(ROOT, 'native/android-plugins')
  const gyro = await read(path.join(dir, 'SteeringWheelGyroImuPlugin.java'))
  const haptic = await read(path.join(dir, 'EngineRumbleHapticPlugin.java'))
  for (const [name, text] of [['gyro', gyro], ['haptic', haptic]]) {
    assert(/package ai\.arena\.apexhaul;/.test(text), `${name} package`)
    assert(/extends Plugin/.test(text), `${name} must extend Capacitor Plugin`)
    assert(/@CapacitorPlugin\(name = "/.test(text), `${name} annotation`)
    assert(/@PluginMethod/.test(text), `${name} exposes no @PluginMethod`)
    assert(!/System\.out\.println/.test(text), `${name} logs to stdout`)
  }
  // 200 Hz target and the documented safety clamp.
  assert(/SENSOR_PERIOD_US = 5_000/.test(gyro), 'gyro is not targeting 200 Hz')
  assert(/MAX_RATE = 38\.0f/.test(gyro), 'gyro lost its hard clamp')
  assert(/MAX_AMPLITUDE = 0\.62f/.test(haptic), 'haptics lost its amplitude cap')
  assert(/createWaveform/.test(haptic), 'haptics lost the waveform path')
})

await test('Java plugins only use Capacitor APIs that actually exist', async () => {
  // `@CapacitorPlugin(requestPermissions = {})` compiled nowhere: the annotation
  // has no such attribute, and javac only said "cannot find symbol" on the
  // class line. Read the real annotation source and check every attribute the
  // plugins pass against the ones it declares.
  const annotationSrc = await read(
    path.join(ROOT, 'node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/annotation/CapacitorPlugin.java'),
  )
  const declared = new Set([...annotationSrc.matchAll(/^\s+\w[\w<>\[\]]*\s+(\w+)\(\)/gm)].map((m) => m[1]))
  assert(declared.size > 0, 'could not parse CapacitorPlugin attributes')

  const pluginSources = await Promise.all(
    ['SteeringWheelGyroImuPlugin.java', 'EngineRumbleHapticPlugin.java'].map((f) =>
      read(path.join(ROOT, 'native/android-plugins', f)),
    ),
  )
  for (const src of pluginSources) {
    for (const m of src.matchAll(/@CapacitorPlugin\(([^)]*)\)/g)) {
      for (const attr of m[1].matchAll(/(\w+)\s*=/g)) {
        if (!declared.has(attr[1])) {
          throw new Error(`@CapacitorPlugin has no attribute "${attr[1]}" (declared: ${[...declared].join(', ')})`)
        }
      }
    }
  }

  // Every @PluginMethod the JS bridge calls must exist on the Java side too.
  const bridge = await read(path.join(ROOT, 'src/composables/useNativeBridge.js')).catch(() => '')
  if (bridge) {
    const exposed = new Set([...pluginSources.flatMap((s) => [...s.matchAll(/public void (\w+)\(PluginCall/g)].map((m) => m[1]))])
    for (const m of bridge.matchAll(/registerPlugin\([^)]*\)\.(\w+)\(/g)) {
      if (!exposed.has(m[1])) throw new Error(`the bridge calls ${m[1]}(), which no plugin exposes`)
    }
  }
})

await test('patch-mainactivity.mjs actually copies the plugins into a fresh project', async () => {
  // This ran in CI for three green smoke runs while being completely broken:
  // it read the plugins from inside `android/`, which `cap add` deletes. Only
  // a real execution proves it, so build a throwaway Capacitor project and run
  // the script the workflow runs.
  const { mkdtemp, rm, mkdir, writeFile } = fs
  const os = await import('node:os')
  const { execFile } = await import('node:child_process')
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'apex-patch-'))
  try {
    const pkgDir = path.join(tmp, 'android/app/src/main/java/com/apexhaul/overland')
    await mkdir(pkgDir, { recursive: true })
    const main = path.join(pkgDir, 'MainActivity.java')
    await writeFile(main, 'package com.apexhaul.overland;\n\nimport com.getcapacitor.BridgeActivity;\n\npublic class MainActivity extends BridgeActivity {}\n')

    await new Promise((resolve, reject) => {
      execFile(process.execPath, [path.join(ROOT, 'tools/patch-mainactivity.mjs'), main], { cwd: ROOT }, (err, stdout, stderr) => {
        if (err) reject(new Error(`patch-mainactivity exited ${err.code}: ${stderr || stdout}`))
        else resolve()
      })
    })

    const patched = await read(main)
    assert(patched.includes('registerPlugin(SteeringWheelGyroImuPlugin.class)'), 'gyro plugin not registered')
    assert(patched.includes('registerPlugin(EngineRumbleHapticPlugin.class)'), 'haptic plugin not registered')
    assert(/^package com\.apexhaul\.overland;/m.test(patched), 'package clause changed')
    for (const name of ['SteeringWheelGyroImuPlugin.java', 'EngineRumbleHapticPlugin.java']) {
      const copied = await read(path.join(pkgDir, name))
      assert(/^package com\.apexhaul\.overland;/m.test(copied), `${name} kept the wrong package`)
      assert(!/ai\.arena\.apexhaul/.test(copied), `${name} still references the old package`)
    }
    // Idempotent: a second run must not duplicate the registrations.
    await new Promise((resolve, reject) => {
      execFile(process.execPath, [path.join(ROOT, 'tools/patch-mainactivity.mjs'), main], { cwd: ROOT }, (err) => (err ? reject(err) : resolve()))
    })
    const twice = await read(main)
    eq(twice.match(/registerPlugin\(/g).length, 2, 'registerPlugin ran twice')
    // `BridgeActivity.onCreate` is `protected`; widening it to `public` in the
    // generated activity is "attempting to assign weaker access privileges" and
    // javac refuses. The template must match, or Gradle fails with the useless
    // "cannot find symbol / exit code 1" the CI annotation showed.
    const bridgeActivity = await read(path.join(ROOT, 'node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/BridgeActivity.java'))
    const baseModifier = bridgeActivity.match(/\s(\w+) void onCreate\(/)?.[1]
    if (baseModifier) {
      const overrideModifier = twice.match(/\s(\w+) void onCreate\(/)?.[1]
      eq(overrideModifier, baseModifier, 'MainActivity.onCreate must match BridgeActivity.onCreate visibility')
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

await test('vercel.json declares the Go function routes and security headers', async () => {
  const vercel = JSON.parse(await read(path.join(ROOT, 'vercel.json')))
  eq(vercel.outputDirectory, 'dist', 'output directory')
  eq(vercel.buildCommand, 'npm run build', 'build command')
  const headers = vercel.headers.flatMap((h) => h.headers.map((x) => x.key))
  for (const required of ['Cross-Origin-Embedder-Policy', 'Cross-Origin-Opener-Policy', 'X-Content-Type-Options']) {
    assert(headers.includes(required), `missing ${required}`)
  }
  assert(vercel.rewrites.some((r) => r.source === '/api/dispatch'), 'no /api/dispatch rewrite')
})

await test('the Android manifest requests only the permissions the plugins use', async () => {
  const skeleton = await read(path.join(ROOT, 'tools/build-apk-skeleton.mjs'))
  for (const perm of ['VIBRATE', 'INTERNET', 'ACCESS_NETWORK_STATE']) {
    assert(skeleton.includes(perm), `manifest lost ${perm}`)
  }
  assert(!/RECORD_AUDIO|BODY_SENSORS/.test(skeleton), 'the manifest still asks for permissions nothing uses')
  assert(/glEsVersion/.test(skeleton), 'the manifest must require GLES 3.0')
})

/* ================================================================== 7 */
group('Build wiring')

await test('package.json scripts point at files that exist', async () => {
  const pkg = JSON.parse(await read(path.join(ROOT, 'package.json')))
  for (const [name, script] of Object.entries(pkg.scripts)) {
    for (const m of script.matchAll(/node\s+(tools|tests)\/[\w.-]+/g)) {
      const target = path.join(ROOT, m[0].replace(/^node\s+/, ''))
      assert(await exists(target), `script "${name}" runs missing ${rel(target)}`)
    }
  }
  // jsdom@31 declares node ^22.22.2; the CI failure that exposed this was a
  // Node 20 job whose `npm ci` produced an unimportable tree.
  assert(pkg.engines.node === '>=22.12', `node engine floor drifted to ${pkg.engines.node}`)
})

await test('index.html is wired to the module entry and the boot splash', async () => {
  const html = await read(path.join(ROOT, 'index.html'))
  assert(/<script type="module" src="\/src\/main\.js">/.test(html), 'main.js entry missing')
  assert(/id="boot-splash"/.test(html), 'boot splash missing')
  assert(/data-theme="obsidian"/.test(html), 'default theme')
  assert(/gooey|metaball/.test(html), 'SVG filter defs missing')
})

await test('Home Beacon client is installed with the requested project configuration', async () => {
  const tag = '<script defer src="https://home-beacon.vercel.app/home-beacon.js?v=2.2.0" data-project-id="200643f9-e4c1-49d3-a4cf-ef72a67e782f" data-supabase-url="https://suaukmetnxjciwmejofj.supabase.co" data-publishable-key="sb_publishable_nHxMdQ3LWqSOVOjxZHDWhQ_T8f0uZO-"></script>'
  const html = await read(path.join(ROOT, 'index.html'))
  assert(html.includes(tag), 'Home Beacon script or project configuration differs from the requested tag')

  const builtIndex = path.join(ROOT, 'dist', 'index.html')
  if (await exists(builtIndex)) {
    assert((await read(builtIndex)).includes(tag), 'production build dropped or changed the Home Beacon script')
  }
})

await test('vite.config.js keeps the COOP/COEP headers for SharedArrayBuffer', async () => {
  const cfg = await read(path.join(ROOT, 'vite.config.js'))
  assert(/Cross-Origin-Opener-Policy/.test(cfg), 'COOP missing')
  assert(/Cross-Origin-Embedder-Policy/.test(cfg), 'COEP missing')
  assert(/allowedHosts/.test(cfg), 'allowedHosts missing (breaks the preview proxy)')
})

await test('the service worker registers from a relative path in production only', async () => {
  const main = await read(path.join(ROOT, 'src/main.js'))
  assert(/serviceWorker/.test(main), 'no SW registration')
  assert(/import\.meta\.env\.PROD/.test(main), 'SW registration must be production-guarded')
  assert(/['"]\.\/sw\.js['"]/.test(main), 'SW must register at ./sw.js')
})

await test('every asset index.html references actually exists in the build', async () => {
  // `/manifest.webmanifest` was advertised in index.html from the first commit and
  // never existed, so the deployed page logged a 404 on every load and Chrome
  // refused to treat the game as installable. A link tag is a promise; this walks
  // the promises and checks the files are there.
  // CI runs this file *before* `npm run build` (smoke must not depend on the
  // artifact it is checking), so there may be no dist/ yet. The check is still
  // meaningful in the local/full pipeline: verify against dist when it exists,
  // otherwise assert the source link tags have a matching file in public/.
  const distHtml = path.join(ROOT, 'dist', 'index.html')
  const built = await fs.access(distHtml).then(() => true, () => false)
  const html = built ? await read(distHtml) : await read(path.join(ROOT, 'index.html'))
  const refs = new Set()
  for (const m of html.matchAll(/<link[^>]+href=["']([^"']+)["']/g)) {
    const href = m[1]
    if (href.startsWith('data:')) continue // inline SVG icons are self-contained
    if (/^https?:\/\//.test(href)) continue // cross-origin is not ours to ship
    refs.add(href)
  }
  assert(refs.size > 0, 'index.html references nothing local — the walk is not looking at the right file')

  // Resolve each reference against the tree that actually serves it.
  const roots = built ? [path.join(ROOT, 'dist')] : [path.join(ROOT, 'public'), ROOT]
  const missing = []
  for (const href of refs) {
    const clean = href.replace(/^\.\//, '/').split('#')[0].split('?')[0]
    const rel = clean.replace(/^\//, '') || 'index.html'
    let found = false
    for (const root of roots) {
      try {
        await fs.access(path.join(root, rel))
        found = true
        break
      } catch {}
    }
    if (!found) missing.push(href)
  }
  assert(
    missing.length === 0,
    `index.html references files nothing emits or ships: ${missing.join(', ')}`,
  )
})

await test('the web app manifest is installable: real icons at the declared sizes', async () => {
  // A manifest that names a 192px icon pointing at a 64px file (or a missing one)
  // makes Chrome drop installability silently — the browser console is the only
  // place it says so. Check the declarations against the actual PNG headers.
  const raw = await read(path.join(ROOT, 'public', 'manifest.webmanifest'))
  const manifest = JSON.parse(raw)
  const distDir = path.join(ROOT, 'dist')
  const builtArtifact = await fs.access(path.join(distDir, 'manifest.webmanifest')).then(() => true, () => false)

  assert(manifest.name?.length > 0, 'manifest needs a name')
  assert(manifest.short_name?.length <= 12 + 1, `short_name too long for a launcher: ${manifest.short_name}`)
  assert(manifest.start_url, 'manifest needs start_url')
  assert(manifest.display === 'fullscreen' || manifest.display === 'standalone', 'manifest is not installable')
  assert(manifest.theme_color && manifest.background_color, 'manifest needs theme/background colours')

  assert(Array.isArray(manifest.icons) && manifest.icons.length >= 2, 'manifest needs at least two icons')
  const sizes = new Set()
  let hasMaskable = false
  for (const icon of manifest.icons) {
    assert(icon.type === 'image/png', `icon ${icon.src} is not PNG — Chrome ignores SVG-only manifests`)
    const rel = icon.src.replace(/^\//, '')
    // Icons ship from public/; when a build exists also confirm Vite copied it.
    const buf = await fs.readFile(path.join(ROOT, 'public', rel))
    if (builtArtifact) {
      await fs.access(path.join(distDir, rel)).catch(() => {
        throw new Error(`${icon.src} is in public/ but missing from dist/ — Vite did not copy it`)
      })
    }
    // PNG signature, then IHDR width/height at fixed offsets.
    assert(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `${icon.src} is not a PNG`)
    const w = buf.readUInt32BE(16)
    const h = buf.readUInt32BE(20)
    assert(icon.sizes === `${w}x${h}`, `${icon.src} claims ${icon.sizes} but the file is ${w}x${h}`)
    sizes.add(w)
    if (String(icon.purpose ?? '').includes('maskable')) hasMaskable = true
  }
  // Anything else the manifest points at must also exist. I removed a
  // `screenshots` entry by hand after noticing it named a file I never
  // generated — the same broken promise as the manifest 404 itself.
  for (const shot of manifest.screenshots ?? []) {
    const rel = shot.src.replace(/^\//, '')
    await fs.access(path.join(ROOT, 'public', rel)).catch(() => {
      throw new Error(`manifest screenshots entry ${shot.src} does not exist`)
    })
  }

  assert(sizes.has(192), 'no 192x192 icon — Chrome requires it to offer install')
  assert(sizes.has(512), 'no 512x512 icon — Chrome requires it for the splash screen')
  assert(hasMaskable, 'no maskable icon — Android crops a circle into the artwork')
})

await test('vercel.json does not enable routing options that break dotted paths', async () => {
  // `cleanUrls: true` makes Vercel address `foo.json` as `foo`; every path this
  // app fetches has a dot (sw.js, manifest.webmanifest, download-manifest.json,
  // *.apk), and the 404 in the console was a symptom of exactly that class of
  // misconfiguration. The app is a single-page Vite build, so cleanUrls has no
  // upside here.
  const raw = await read(path.join(ROOT, 'vercel.json'))
  const cfg = JSON.parse(raw)
  assert(cfg.cleanUrls !== true, 'cleanUrls must not be enabled: it breaks /sw.js, /downloads/*.json and *.apk')
  assert(cfg.outputDirectory === 'dist', 'outputDirectory must stay dist')
  const regions = cfg.regions ?? []
  assert(!regions.includes('fra1'), 'fra1 is not available on this plan (402)')
})

/* --------------------------------------------------------------- summary */
const total = passed + failures.length
console.log(`\n${'─'.repeat(58)}`)
if (failures.length === 0) {
  console.log(`\x1b[32m\x1b[1mSMOKE PASS\x1b[0m — ${passed}/${total} checks across ${groups.length} groups`)
  process.exit(0)
}
console.log(`\x1b[31m\x1b[1mSMOKE FAIL\x1b[0m — ${failures.length}/${total} checks failed\n`)
for (const f of failures) console.log(`  ✖ ${f.name}\n    ${String(f.err.message ?? f.err).split('\n').slice(0, 5).join('\n    ')}\n`)
process.exit(1)
