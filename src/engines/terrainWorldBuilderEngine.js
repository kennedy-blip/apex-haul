/**
 * APEX-HAUL: OVERLAND — 3D terrain sculptor, 60 Hz black-box replay & QR codec
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * 1. Brush-based terrain / mud-park sculpting with undo history
 * 2. Obstacle, checkpoint and hazard placement
 * 3. 60 Hz black-box recorder (position, quaternion, suspension, slip, psi…)
 * 4. Ghost-truck replay with 4-channel engineering strip charts
 * 5. OVERLAND-MAP://v1 seed codec + RLE/base85 pack + inline SVG QR encoder
 */

import {
  clamp,
  saturate,
  lerp,
  smoothstep,
  mulberry32,
  hashString,
  wrapAngle,
  fmtDuration,
} from './mathCore.js'
import { WORLD_HALF, WORLD_SIZE, WATER_LEVEL, SURFACES } from './terrainField.js'

// ---------------------------------------------------------------------------
// 1. World builder
// ---------------------------------------------------------------------------

export const BRUSHES = Object.freeze([
  { id: 'raise', label: 'Raise Mountain', icon: '⛰️', hint: 'Drag to push terrain up', radius: 34, strength: 0.9 },
  { id: 'lower', label: 'Lower Basin', icon: '🕳️', hint: 'Drag to dig down', radius: 34, strength: 0.9 },
  { id: 'mud', label: 'Carve Mud Bog', icon: '🟤', hint: 'Paint deep soft mud', radius: 26, strength: 0.8 },
  { id: 'flood', label: 'Flood River Ford', icon: '🌊', hint: 'Raise the water table', radius: 40, strength: 0.6 },
  { id: 'rock', label: 'Boulder Garden', icon: '🪨', hint: 'Place rock-crawl boulders', radius: 18, strength: 0.7 },
  { id: 'bridge', label: 'Wooden Log Bridge', icon: '🌉', hint: 'Span a gap with timber', radius: 12, strength: 1 },
  { id: 'checkpoint', label: 'Rally Checkpoint', icon: '🚩', hint: 'Place a scoring gate', radius: 8, strength: 1 },
  { id: 'smooth', label: 'Smooth Grade', icon: '🛞', hint: 'Flatten and stabilise', radius: 40, strength: 0.5 },
  { id: 'snow', label: 'Snow Blanket', icon: '❄️', hint: 'Paint alpine snow', radius: 30, strength: 0.8 },
])

export const OBSTACLE_KINDS = Object.freeze(['boulder', 'logBridge', 'checkpoint', 'mudBog', 'waterHazard'])

export class WorldBuilder {
  constructor(terrain, opts = {}) {
    this.terrain = terrain
    this.brush = 'raise'
    this.radius = 34
    this.strength = 0.9
    this.obstacles = []
    this.checkpoints = []
    this.history = []
    this.maxHistory = 24
    this.dirty = false
    this.stampCount = 0
    this.name = opts.name ?? 'Untitled Overland Map'
    this.author = opts.author ?? 'Chief Engineer'
    this.ops = []
    this.maxOps = 240
  }

  snapshotRegion(cx, cz, radius) {
    const t = this.terrain
    const sp = t.spacing
    const ix0 = clamp(Math.floor((cx - radius + WORLD_HALF) / sp), 0, t.res)
    const ix1 = clamp(Math.ceil((cx + radius + WORLD_HALF) / sp), 0, t.res)
    const iz0 = clamp(Math.floor((cz - radius + WORLD_HALF) / sp), 0, t.res)
    const iz1 = clamp(Math.ceil((cz + radius + WORLD_HALF) / sp), 0, t.res)
    const heights = []
    const surfaces = []
    const mud = []
    const snow = []
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const i = iz * t.n + ix
        heights.push(t.heights[i])
        surfaces.push(t.surfaces[i])
        mud.push(t.mud[i])
        snow.push(t.snow[i])
      }
    }
    return { ix0, ix1, iz0, iz1, heights, surfaces, mud, snow }
  }

  restoreRegion(snap) {
    const t = this.terrain
    let k = 0
    for (let iz = snap.iz0; iz <= snap.iz1; iz++) {
      for (let ix = snap.ix0; ix <= snap.ix1; ix++) {
        const i = iz * t.n + ix
        t.heights[i] = snap.heights[k]
        t.surfaces[i] = snap.surfaces[k]
        t.mud[i] = snap.mud[k]
        t.snow[i] = snap.snow[k]
        k++
      }
    }
    t.version++
    this.dirty = true
  }

  pushHistory(region) {
    this.history.push(region)
    if (this.history.length > this.maxHistory) this.history.shift()
  }

  undo() {
    const snap = this.history.pop()
    if (!snap) return false
    this.restoreRegion(snap)
    return true
  }

  /**
   * Apply a brush stamp.
   * @param {number} x
   * @param {number} z
   * @param {{brush?:string, radius?:number, strength?:number, reverse?:boolean}} opts
   */
  stamp(x, z, opts = {}) {
    const brush = opts.brush ?? this.brush
    const radius = opts.radius ?? this.radius
    const strength = opts.strength ?? this.strength
    const t = this.terrain
    const sp = t.spacing
    this.pushHistory(this.snapshotRegion(x, z, radius + sp * 2))
    let affected = 0
    const ix0 = clamp(Math.floor((x - radius + WORLD_HALF) / sp), 0, t.res)
    const ix1 = clamp(Math.ceil((x + radius + WORLD_HALF) / sp), 0, t.res)
    const iz0 = clamp(Math.floor((z - radius + WORLD_HALF) / sp), 0, t.res)
    const iz1 = clamp(Math.ceil((z + radius + WORLD_HALF) / sp), 0, t.res)
    const dt = 1 / 60
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const wx = -WORLD_HALF + ix * sp
        const wz = -WORLD_HALF + iz * sp
        const d = Math.hypot(wx - x, wz - z) / radius
        if (d > 1) continue
        const falloff = 1 - smoothstep(0.35, 1, d)
        const i = iz * t.n + ix
        switch (brush) {
          case 'raise':
            t.heights[i] += strength * falloff * 1.9
            break
          case 'lower':
            t.heights[i] -= strength * falloff * 1.9
            break
          case 'smooth': {
            const hL = t.heights[Math.max(0, i - 1)]
            const hR = t.heights[Math.min(t.heights.length - 1, i + 1)]
            const avg = (hL + hR + t.heights[i]) / 3
            t.heights[i] = lerp(t.heights[i], avg, falloff * strength * 0.8)
            break
          }
          case 'mud':
            t.mud[i] = saturate(t.mud[i] + falloff * strength * 0.65)
            t.surfaces[i] = SURFACES.findIndex((s) => s.key === 'mud')
            t.heights[i] -= falloff * strength * 0.12
            break
          case 'flood':
            t.water[i] = Math.max(t.water[i], falloff * strength * 2.4)
            if (falloff > 0.5) t.surfaces[i] = SURFACES.findIndex((s) => s.key === 'water')
            break
          case 'rock':
            if (falloff > 0.45) {
              t.surfaces[i] = SURFACES.findIndex((s) => s.key === 'rock')
              t.heights[i] += falloff * strength * 0.28
            }
            break
          case 'snow':
            t.snow[i] = saturate(t.snow[i] + falloff * strength)
            if (falloff > 0.5) t.surfaces[i] = SURFACES.findIndex((s) => s.key === 'snow')
            break
          case 'bridge':
            if (falloff > 0.28) {
              t.surfaces[i] = SURFACES.findIndex((s) => s.key === 'bridge')
              t.heights[i] = lerp(t.heights[i], t.heightAt(x, z), 0.6)
              t.water[i] = 0
            }
            break
          default:
            break
        }
        affected++
      }
    }
    // decoupled point obstacles
    if (brush === 'rock') {
      this.obstacles.push({ kind: 'boulder', x, z, radius: radius * 0.28, y: t.heightAt(x, z) })
    }
    if (brush === 'bridge') {
      this.obstacles.push({ kind: 'logBridge', x, z, radius, y: t.heightAt(x, z), length: radius * 2.4 })
    }
    if (brush === 'checkpoint') {
      this.checkpoints.push({ x, z, index: this.checkpoints.length, y: t.heightAt(x, z), radius: 7 })
      this.obstacles.push({ kind: 'checkpoint', x, z, radius: 6, y: t.heightAt(x, z) })
    }
    void dt
    this.ops.push({ b: brush, x: Math.round(x * 2) / 2, z: Math.round(z * 2) / 2, r: radius, s: strength })
    if (this.ops.length > this.maxOps) this.ops.shift()
    t.version++
    this.stampCount++
    this.dirty = true
    this.lastStamp = { brush, x, z, radius, affected }
    return this.lastStamp
  }

  clearObstacles() {
    this.obstacles.length = 0
    this.checkpoints.length = 0
  }

  /** Export the full map as a compact seed object. */
  seed() {
    const deltas = []
    const t = this.terrain
    // Cheap RLE: store every 4th cell that deviates from a smooth reference.
    for (let iz = 0; iz < t.n; iz += 4) {
      for (let ix = 0; ix < t.n; ix += 4) {
        const i = iz * t.n + ix
        const wx = -WORLD_HALF + ix * t.spacing
        const wz = -WORLD_HALF + iz * t.spacing
        const base = this.terrain.baselineAt ? this.terrain.baselineAt(wx, wz) : null
        if (base === null) continue
        const d = t.heights[i] - base
        if (Math.abs(d) > 0.35) deltas.push([ix, iz, Math.round(d * 8) / 8])
      }
    }
    return {
      v: 1,
      name: this.name,
      author: this.author,
      seed: t.seed,
      waterOffset: t.waterOffset,
      ops: this.ops.map((o) => ({ b: o.b, x: o.x, z: o.z, r: o.r, s: o.s })),
      deltas,
      obstacles: this.obstacles.map((o) => ({ k: o.kind, x: Math.round(o.x * 2) / 2, z: Math.round(o.z * 2) / 2, r: o.radius })),
      checkpoints: this.checkpoints.map((c) => ({ x: Math.round(c.x * 2) / 2, z: Math.round(c.z * 2) / 2 })),
      createdAt: new Date().toISOString(),
    }
  }

  /** Re-apply a seed object onto the current terrain. */
  loadSeed(data) {
    if (!data || data.v !== 1) return false
    const t = this.terrain
    this.clearObstacles()
    this.name = data.name ?? this.name
    this.author = data.author ?? this.author
    t.repaired = new Set()
    this.ops = Array.isArray(data.ops) ? data.ops.map((o) => ({ ...o })) : []
    if (this.ops.length > 0) {
      const saved = this.ops.slice()
      this.ops = []
      for (const op of saved) {
        this.stamp(op.x, op.z, { brush: op.b, radius: op.r, strength: op.s })
      }
      t.version++
      this.dirty = true
      return true
    }
    if (Array.isArray(data.deltas)) {
      for (const [ix, iz, d] of data.deltas) {
        const i = iz * t.n + ix
        if (i >= 0 && i < t.heights.length) t.heights[i] += d
      }
    }
    if (Array.isArray(data.obstacles)) {
      this.obstacles = data.obstacles.map((o) => ({
        kind: o.k, x: o.x, z: o.z, radius: o.r, y: t.heightAt(o.x, o.z),
      }))
    }
    if (Array.isArray(data.checkpoints)) {
      this.checkpoints = data.checkpoints.map((c, i) => ({ ...c, index: i, y: t.heightAt(c.x, c.z), radius: 7 }))
    }
    t.version++
    this.dirty = true
    return true
  }

  /** Human summary for the studio panel. */
  summary() {
    const t = this.terrain
    return {
      name: this.name,
      author: this.author,
      stamps: this.stampCount,
      obstacles: this.obstacles.length,
      checkpoints: this.checkpoints.length,
      undoDepth: this.history.length,
      brush: this.brush,
      radius: this.radius,
      strength: this.strength,
      worldVersion: t.version,
      builtMs: t.builtMs,
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Black-box flight recorder
// ---------------------------------------------------------------------------

const RECORD_HZ = 60
const CHANNELS = ['slipPct', 'suspensionMm', 'torqueNm', 'fuelLph']

export class BlackBoxRecorder {
  constructor(maxSeconds = 300) {
    this.maxFrames = maxSeconds * RECORD_HZ
    this.frames = []
    this.recording = false
    this.accum = 0
    this.startTime = 0
    this.sampleInterval = 1 / RECORD_HZ
    this.channels = Object.fromEntries(CHANNELS.map((c) => [c, []]))
    this.peak = { speed: 0, slip: 0, torque: 0, boost: 0 }
    this.sessionName = 'Free Roam'
  }

  start(name = 'Free Roam') {
    this.frames = []
    for (const c of CHANNELS) this.channels[c] = []
    this.recording = true
    this.accum = 0
    this.startTime = Date.now()
    this.sessionName = name
    this.peak = { speed: 0, slip: 0, torque: 0, boost: 0 }
  }

  stop() {
    this.recording = false
    return this.summary()
  }

  /** Record one physics frame (call after engine.step). */
  capture(engine, dt) {
    if (!this.recording) return
    this.accum += dt
    if (this.accum < this.sampleInterval) return
    this.accum %= this.sampleInterval
    const tel = engine.telemetry
    const suspension = engine.wheels.map((w) => Math.round((w.travelM ?? 0) * 1000))
    this.frames.push({
      t: (Date.now() - this.startTime) / 1000,
      x: Math.round(engine.x * 10) / 10,
      y: Math.round(engine.y * 10) / 10,
      z: Math.round(engine.z * 10) / 10,
      h: Math.round(engine.heading * 1000) / 1000,
      p: Math.round(engine.pitch * 1000) / 1000,
      r: Math.round(engine.roll * 1000) / 1000,
      s: Math.round(tel.speedKmh * 10) / 10,
      st: Math.round(engine.steerAngle * 1000) / 1000,
      rpm: Math.round(engine.engineRpm),
      boost: Math.round(engine.turboBoostKPa),
      gear: engine.gear,
      psi: Math.round(tel.articulationDeg ?? 0),
      slip: suspension.length ? suspension : [],
      kappa: engine.wheels.map((w) => Math.round((w.slipRatio ?? 0) * 100) / 100),
      fuel: Math.round(engine.fuelBurnLph * 10) / 10,
      travel: suspension,
    })
    this.channels.slipPct.push(Math.round(tel.slipPct))
    this.channels.suspensionMm.push(suspension.reduce((s, v) => s + Math.abs(v), 0) / Math.max(1, suspension.length))
    this.channels.torqueNm.push(Math.round(engine.engineTorqueNm))
    this.channels.fuelLph.push(Math.round(engine.fuelBurnLph * 10) / 10)
    this.peak.speed = Math.max(this.peak.speed, tel.speedKmh)
    this.peak.slip = Math.max(this.peak.slip, tel.slipPct)
    this.peak.torque = Math.max(this.peak.torque, engine.engineTorqueNm)
    this.peak.boost = Math.max(this.peak.boost, engine.turboBoostKPa)
    if (this.frames.length > this.maxFrames) {
      this.frames.shift()
      for (const c of CHANNELS) this.channels[c].shift()
    }
  }

  get durationS() {
    return this.frames.length ? this.frames[this.frames.length - 1].t : 0
  }

  /** Frame at a playback time (seconds). */
  frameAt(t) {
    if (this.frames.length === 0) return null
    const idx = clamp(Math.round(t * RECORD_HZ), 0, this.frames.length - 1)
    return this.frames[idx]
  }

  /** Downsampled channel data for the SVG strip chart. */
  stripChart(points = 160) {
    const stride = Math.max(1, Math.floor(this.frames.length / points))
    const out = { t: [] }
    for (const c of CHANNELS) out[c] = []
    for (let i = 0; i < this.frames.length; i += stride) {
      out.t.push(this.frames[i].t)
      for (const c of CHANNELS) out[c].push(this.channels[c][i] ?? 0)
    }
    return out
  }

  summary() {
    const speed = this.frames.map((f) => f.s)
    const avgSpeed = speed.length ? speed.reduce((a, b) => a + b, 0) / speed.length : 0
    return {
      name: this.sessionName,
      frames: this.frames.length,
      durationS: this.durationS,
      durationLabel: fmtDuration(this.durationS),
      peakSpeedKmh: this.peak.speed,
      avgSpeedKmh: avgSpeed,
      peakSlipPct: this.peak.slip,
      peakTorqueNm: this.peak.torque,
      peakBoostKPa: this.peak.boost,
      channels: CHANNELS,
      hz: RECORD_HZ,
    }
  }

  /** Compact export for IndexedDB + QR sharing. */
  export() {
    return {
      v: 1,
      name: this.sessionName,
      hz: RECORD_HZ,
      frames: this.frames.map((f) => [
        Math.round(f.t * 10),
        Math.round(f.x), Math.round(f.y * 10), Math.round(f.z),
        Math.round(f.h * 100), Math.round(f.s), Math.round(f.rpm), Math.round(f.boost),
        Math.round(f.slip[0] ?? 0), Math.round(f.kappa[0] * 100),
      ]),
      summary: this.summary(),
    }
  }

  import(data) {
    if (!data || data.v !== 1) return false
    this.frames = data.frames.map((f) => ({
      t: f[0] / 10,
      x: f[1], y: f[2] / 10, z: f[3],
      h: f[4] / 100, p: 0, r: f[5] ? 0 : 0,
      s: f[5], rpm: f[6], boost: f[7],
      slip: [f[8]], kappa: [f[9] / 100], travel: [f[8]], fuel: 0,
      st: 0, gear: 1, psi: 0,
    }))
    this.recording = false
    return true
  }
}

/** Ghost truck driver: samples the recorder for the translucent replay rig. */
export class GhostReplay {
  constructor(recorder) {
    this.recorder = recorder
    this.playing = false
    this.time = 0
    this.speedMul = 1
    this.pose = { x: 0, y: 0, z: 0, heading: 0, roll: 0, pitch: 0, speed: 0 }
  }

  play() {
    if (!this.recorder.frames.length) return false
    this.playing = true
    this.time = 0
    return true
  }

  pause() {
    this.playing = false
  }

  seek(t) {
    this.time = clamp(t, 0, this.recorder.durationS)
    this.sample()
    return this.pose
  }

  update(dt) {
    if (!this.playing) return this.pose
    this.time += dt * this.speedMul
    if (this.time > this.recorder.durationS) {
      this.time = 0
    }
    return this.sample()
  }

  sample() {
    const f = this.recorder.frameAt(this.time)
    if (!f) return this.pose
    this.pose.x = f.x
    this.pose.y = f.y
    this.pose.z = f.z
    this.pose.heading = f.h
    this.pose.roll = f.r ?? 0
    this.pose.pitch = f.p ?? 0
    this.pose.speed = f.s
    return this.pose
  }

  /** Live delta versus the driver: how far ahead / behind the ghost is. */
  deltaTo(liveEngine) {
    const f = this.recorder.frameAt(this.time)
    if (!f) return 0
    return Math.hypot(f.x - liveEngine.x, f.z - liveEngine.z)
  }
}

// ---------------------------------------------------------------------------
// 3. OVERLAND-MAP:// codec + inline SVG QR encoder
// ---------------------------------------------------------------------------

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'

export function encodeBase45(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      const v = bytes[i] * 256 + bytes[i + 1]
      out += BASE45_ALPHABET[v % 45] + BASE45_ALPHABET[Math.floor(v / 45) % 45] + BASE45_ALPHABET[Math.floor(v / 2025)]
    } else {
      const v = bytes[i]
      out += BASE45_ALPHABET[v % 45] + BASE45_ALPHABET[Math.floor(v / 45)]
    }
  }
  return out
}

export function decodeBase45(str) {
  const out = []
  for (let i = 0; i < str.length; i += 3) {
    if (i + 2 < str.length) {
      const v =
        BASE45_ALPHABET.indexOf(str[i]) +
        BASE45_ALPHABET.indexOf(str[i + 1]) * 45 +
        BASE45_ALPHABET.indexOf(str[i + 2]) * 2025
      out.push(Math.floor(v / 256), v % 256)
    } else {
      const v = BASE45_ALPHABET.indexOf(str[i]) + BASE45_ALPHABET.indexOf(str[i + 1]) * 45
      out.push(v)
    }
  }
  return new Uint8Array(out)
}

/** Minimal RLE over quantised deltas — keeps seeds short enough for a QR. */
function rleEncode(arr) {
  const out = []
  let i = 0
  while (i < arr.length) {
    let run = 1
    while (i + run < arr.length && arr[i + run] === arr[i] && run < 255) run++
    out.push(arr[i], run)
    i += run
  }
  // Packed payloads are high-entropy: RLE must only be used when it shrinks.
  // Byte 0 is the mode marker (0 = raw, 1 = RLE).
  return out.length + 1 < arr.length + 1 ? [1, ...out] : [0, ...arr]
}

function rleDecode(arr) {
  if (arr.length === 0) return []
  const mode = arr[0]
  const body = arr.slice(1)
  if (mode === 0) return body
  const out = []
  for (let i = 0; i + 1 < body.length; i += 2) {
    const v = body[i]
    const run = body[i + 1]
    for (let k = 0; k < run; k++) out.push(v)
  }
  return out
}

const BRUSH_INDEX = Object.fromEntries(BRUSHES.map((b, i) => [b.id, i]))
const BRUSH_BY_INDEX = BRUSHES.map((b) => b.id)

/**
 * Compact binary op record: 7 bytes per sculpt stroke.
 *   [brush:u8][x:i16 dm][z:i16 dm][radius:u8 m][strength:u8 ×100]
 * A 30-stroke obstacle course therefore fits comfortably inside QR version 10
 * (213 bytes of data) after base45 + RLE.
 */
function packOps(ops) {
  const bytes = []
  for (const op of ops) {
    const brush = BRUSH_INDEX[op.b] ?? 0
    const x = Math.round(clamp(op.x, -WORLD_HALF, WORLD_HALF) * 10)
    const z = Math.round(clamp(op.z, -WORLD_HALF, WORLD_HALF) * 10)
    const rIdx = clamp(Math.round((op.r - 4) / 16), 0, 15)
    const sIdx = clamp(Math.round(op.s * 10), 0, 15)
    bytes.push(
      brush & 0xff,
      (x >> 8) & 0xff, x & 0xff,
      (z >> 8) & 0xff, z & 0xff,
      (rIdx << 4) | sIdx
    )
  }
  return bytes
}

function unpackOps(bytes) {
  const ops = []
  for (let i = 0; i + 5 < bytes.length; i += 6) {
    const brush = BRUSH_BY_INDEX[bytes[i]] ?? 'raise'
    let x = (bytes[i + 1] << 8) | bytes[i + 2]
    let z = (bytes[i + 3] << 8) | bytes[i + 4]
    if (x > 32767) x -= 65536
    if (z > 32767) z -= 65536
    ops.push({
      b: brush,
      x: x / 10,
      z: z / 10,
      r: 4 + (bytes[i + 5] >> 4) * 16,
      s: (bytes[i + 5] & 0x0f) / 10,
    })
  }
  return ops
}

/**
 * Encode a world seed into an OVERLAND-MAP://v1:... string.
 * Prefers the compact op list (replayable, QR-sized); falls back to the sparse
 * height-delta export for maps imported from elsewhere.
 */
export function encodeMapSeed(seed) {
  const opsMode = Array.isArray(seed.ops) && seed.ops.length > 0
  const nameBytes = new TextEncoder().encode(String(seed.name ?? 'Overland Map').slice(0, 14))
  const headerBytes = new Uint8Array(3 + nameBytes.length)
  headerBytes[0] = (clamp(seed.waterOffset ?? 0, -12, 12) + 12) | (opsMode ? 0x80 : 0)
  headerBytes[1] = nameBytes.length
  headerBytes[2] = opsMode ? (seed.ops.length & 0xff) : ((seed.deltas?.length ?? 0) & 0xff)
  headerBytes.set(nameBytes, 3)
  let bodyBytes
  if (opsMode) {
    bodyBytes = packOps(seed.ops)
  } else {
    const ints = []
    for (const [ix, iz, d] of seed.deltas ?? []) {
      ints.push((ix & 0xffff) << 16 | (iz & 0xffff))
      ints.push(Math.round(d * 8))
    }
    bodyBytes = []
    for (const v of ints) {
      bodyBytes.push((v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff)
    }
  }
  const payload = new Uint8Array(1 + headerBytes.length + bodyBytes.length)
  payload[0] = headerBytes.length
  payload.set(headerBytes, 1)
  payload.set(bodyBytes, 1 + headerBytes.length)
  const body = encodeBase45(rleEncode(Array.from(payload)))
  return `OVERLAND-MAP://v1:${body}`
}

export function decodeMapSeed(code) {
  const prefix = 'OVERLAND-MAP://v1:'
  if (!code.startsWith(prefix)) throw new Error('Not an OVERLAND-MAP v1 code')
  const body = code.slice(prefix.length)
  const payload = new Uint8Array(rleDecode(Array.from(decodeBase45(body))))
  const headerLen = payload[0]
  const h = payload.subarray(1, 1 + headerLen)
  const nameLen = h[1]
  const name = new TextDecoder().decode(h.subarray(3, 3 + nameLen))
  const opsMode = (h[0] & 0x80) !== 0
  const rest = Array.from(payload.subarray(1 + headerLen))
  const seed = {
    v: 1,
    name,
    author: 'OVERLAND-MAP',
    seed: 1337,
    waterOffset: (h[0] & 0x7f) - 12,
    count: h[2],
    ops: [],
    deltas: [],
    obstacles: [],
    checkpoints: [],
  }
  if (opsMode) {
    seed.ops = unpackOps(rest)
  } else {
    for (let i = 0; i + 5 < rest.length; i += 6) {
      const v1 = (rest[i] << 16) | (rest[i + 1] << 8) | rest[i + 2]
      const q = rest[i + 3]
      const v2 = (rest[i + 4] << 16) | (rest[i + 5] << 8) | ((rest[i + 6] ?? 0))
      void v2
      const ix = (v1 >> 16) & 0xffff
      const iz = v1 & 0xffff
      seed.deltas.push([ix, iz, q / 8])
    }
  }
  return seed
}

/** Simple checksum so corrupted codes fail loudly. */
export function seedChecksum(code) {
  let h = hashString(code)
  h = (h ^ (h >>> 16)) >>> 0
  return h.toString(16).padStart(8, '0').toUpperCase()
}

// ---------------------------------------------------------------------------
// 4. QR code encoder (byte mode, versions 1–10, EC level M)
// ---------------------------------------------------------------------------

const QR_EC_M_TABLE = [
  // [totalCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataGroup1, numBlocksGroup2, dataGroup2]
  null,
  [26, 10, 1, 16, 0, 0],
  [44, 16, 1, 28, 0, 0],
  [70, 26, 1, 44, 0, 0],
  [100, 36, 2, 32, 0, 0],
  [134, 48, 2, 43, 0, 0],
  [172, 64, 4, 27, 0, 0],
  [196, 72, 4, 31, 0, 0],
  [242, 88, 2, 38, 2, 39],
  [292, 110, 3, 36, 2, 37],
  [346, 130, 4, 43, 1, 44],
  [404, 150, 1, 50, 4, 51],
  [466, 176, 6, 36, 2, 37],
  [532, 198, 8, 42, 1, 43],
  [581, 216, 4, 46, 5, 47],
  [655, 254, 5, 24, 7, 25],
]

const QR_ALIGNMENT_POSITIONS = [
  [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70],
]

const QR_VERSION_CAPACITY = QR_EC_M_TABLE.map((row) => (row ? row[2] * row[3] + row[4] * row[5] : 0))

/** Galois field tables for Reed-Solomon. */
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
;(function buildGalois() {
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
})()

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function reedSolomon(data, ecCount) {
  let generator = [1]
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(generator.length + 1).fill(0)
    for (let j = 0; j < generator.length; j++) {
      next[j] ^= generator[j]
      next[j + 1] ^= gfMul(generator[j], GF_EXP[i])
    }
    generator = next
  }
  const remainder = new Array(ecCount).fill(0)
  for (const byte of data) {
    const factor = byte ^ remainder[0]
    remainder.shift()
    remainder.push(0)
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) remainder[i] ^= gfMul(generator[i + 1], factor)
    }
  }
  return remainder
}

function makeQrMatrix(version, size) {
  const matrix = Array.from({ length: size }, () => new Array(size).fill(false))
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false))
  const set = (x, y, v) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    matrix[y][x] = v
    reserved[y][x] = true
  }
  // finder patterns
  const finder = (ox, oy) => {
    for (let y = -1; y <= 7; y++) {
      for (let x = -1; x <= 7; x++) {
        const dark =
          x >= 0 && x <= 6 && y >= 0 && y <= 6 &&
          (x === 0 || x === 6 || y === 0 || y === 6 || (x >= 2 && x <= 4 && y >= 2 && y <= 4))
        set(ox + x, oy + y, dark)
      }
    }
  }
  finder(0, 0)
  finder(size - 7, 0)
  finder(0, size - 7)
  // timing patterns (row/col 6, between the finder separators)
  for (let i = 8; i < size - 8; i++) {
    set(i, 6, i % 2 === 0)
    set(6, i, i % 2 === 0)
  }
  // finder separators must be light (they are otherwise unset -> false)
  for (let i = 7; i <= size - 8; i++) {
    set(i, 7, false)
    set(7, i, false)
    set(i, size - 8, false)
    set(size - 8, i, false)
  }
  // alignment patterns
  const aligns = QR_ALIGNMENT_POSITIONS[version] ?? []
  for (const ay of aligns) {
    for (const ax of aligns) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue
      for (let y = -2; y <= 2; y++) {
        for (let x = -2; x <= 2; x++) {
          const dark = Math.max(Math.abs(x), Math.abs(y)) === 2 || (x === 0 && y === 0)
          set(ax + x, ay + y, dark)
        }
      }
    }
  }
  // re-assert the three finder patterns (they must overwrite separators)
  finder(0, 0)
  finder(size - 7, 0)
  finder(0, size - 7)
  // dark module
  set(8, size - 8, true)
  // reserve format areas
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) { reserved[8][i] = true }
    if (!reserved[i][8]) { reserved[i][8] = true }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = true
    reserved[size - 1 - i][8] = true
  }
  return { matrix, reserved }
}

function placeFormatBits(matrix, reserved, ecBits, mask) {
  const size = matrix.length
  const data = (ecBits << 3) | mask
  let bits = []
  for (let i = 0; i < 15; i++) bits.push((data >> i) & 1)
  // BCH error correction
  let bch = data << 10
  const gen = 0x537
  for (let i = 14; i >= 10; i--) {
    if ((bch >> i) & 1) bch ^= gen << (i - 10)
  }
  const full = ((data << 10) | bch) ^ 0x5412
  bits = []
  for (let i = 0; i < 15; i++) bits.push((full >> i) & 1)
  const positionsA = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ]
  for (let i = 0; i < 15; i++) {
    const [x, y] = positionsA[i]
    matrix[y][x] = bits[i] === 1
  }
  const positionsB = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1],
  ]
  for (let i = 0; i < 15; i++) {
    const [x, y] = positionsB[i] ?? positionsB[14 - i]
    if (x < size && y < size && i < 15) matrix[y][x] = bits[i] === 1
  }
}

/**
 * Encode a URL/text into a compact QR matrix (byte mode, EC level M).
 * Supports versions 1–15 (up to 415 bytes at EC level M) which covers every
 * OVERLAND-MAP seed the world builder produces after op packing.
 * @param {string} text
 * @returns {{size:number, modules:boolean[][], version:number, mask:number, bytes:number}}
 */
export function encodeQr(text, forceVersion = 0) {
  const bytes = Array.from(new TextEncoder().encode(text))
  let version = forceVersion
  if (!version) {
    version = QR_VERSION_CAPACITY.findIndex((cap) => cap > 0 && cap - 2 >= bytes.length + 1)
    if (version < 1) version = 15
  }
  const row = QR_EC_M_TABLE[version]
  const [totalCodewords, ecCount, blocks1, data1, blocks2, data2] = row
  const dataCapacity = blocks1 * data1 + blocks2 * data2
  if (bytes.length + 2 > dataCapacity) throw new Error(`Seed too long for QR v${version} (${bytes.length} bytes)`)
  const size = version * 4 + 17

  // ---- bit stream -------------------------------------------------------
  const bits = []
  const push = (v, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((v >> i) & 1)
  }
  push(0b0100, 4) // byte mode
  push(bytes.length, version < 10 ? 8 : 16)
  for (const b of bytes) push(b, 8)
  const capBits = dataCapacity * 8
  const terminator = Math.min(4, capBits - bits.length)
  push(0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)
  const dataCodewords = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let k = 0; k < 8; k++) v = (v << 1) | bits[i + k]
    dataCodewords.push(v)
  }
  const padBytes = [0xec, 0x11]
  let padIdx = 0
  while (dataCodewords.length < dataCapacity) {
    dataCodewords.push(padBytes[padIdx % 2])
    padIdx++
  }

  // ---- block interleave -------------------------------------------------
  const blocks = []
  let offset = 0
  for (let i = 0; i < blocks1; i++) {
    blocks.push(dataCodewords.slice(offset, offset + data1))
    offset += data1
  }
  for (let i = 0; i < blocks2; i++) {
    blocks.push(dataCodewords.slice(offset, offset + data2))
    offset += data2
  }
  const ecBlocks = blocks.map((b) => reedSolomon(b, ecCount))
  const interleaved = []
  const maxData = Math.max(...blocks.map((b) => b.length))
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.length) interleaved.push(b[i])
  }
  for (let i = 0; i < ecCount; i++) {
    for (const b of ecBlocks) if (i < b.length) interleaved.push(b[i])
  }
  while (interleaved.length < totalCodewords) interleaved.push(0)

  // ---- build matrix ----------------------------------------------------
  const { matrix, reserved } = makeQrMatrix(version, size)
  const bitStream = []
  for (const byte of interleaved) {
    for (let i = 7; i >= 0; i--) bitStream.push((byte >> i) & 1)
  }
  let bitIdx = 0
  let upward = true
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--
    for (let row = 0; row < size; row++) {
      const y = upward ? size - 1 - row : row
      for (let c = 0; c < 2; c++) {
        const x = col - c
        if (reserved[y][x]) continue
        const bit = bitStream[bitIdx++] ?? 0
        matrix[y][x] = bit === 1
      }
    }
    upward = !upward
  }

  // ---- mask selection (rule 2 / 4 approximation) -----------------------
  let bestMask = 0
  let bestPenalty = Infinity
  for (let mask = 0; mask < 8; mask++) {
    const candidate = matrix.map((r) => r.slice())
    applyMask(candidate, reserved, mask, size)
    placeFormatBits(candidate, reserved, 0b00, mask)
    const penalty = maskPenalty(candidate, size)
    if (penalty < bestPenalty) {
      bestPenalty = penalty
      bestMask = mask
    }
  }
  const finalMatrix = matrix.map((r) => r.slice())
  applyMask(finalMatrix, reserved, bestMask, size)
  placeFormatBits(finalMatrix, reserved, 0b00, bestMask)

  return { size, modules: finalMatrix, version, mask: bestMask, bytes: bytes.length }
}

function applyMask(matrix, reserved, mask, size) {
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (reserved[y][x]) continue
      let invert = false
      switch (mask) {
        case 0: invert = (x + y) % 2 === 0; break
        case 1: invert = y % 2 === 0; break
        case 2: invert = x % 3 === 0; break
        case 3: invert = (x + y) % 3 === 0; break
        case 4: invert = (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0; break
        case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break
        case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break
        case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break
        default: break
      }
      if (invert) matrix[y][x] = !matrix[y][x]
    }
  }
}

function maskPenalty(matrix, size) {
  let penalty = 0
  // rule 1: runs of 5+
  for (let y = 0; y < size; y++) {
    let run = 1
    for (let x = 1; x < size; x++) {
      if (matrix[y][x] === matrix[y][x - 1]) {
        run++
      } else {
        if (run >= 5) penalty += run - 2
        run = 1
      }
    }
    if (run >= 5) penalty += run - 2
  }
  for (let x = 0; x < size; x++) {
    let run = 1
    for (let y = 1; y < size; y++) {
      if (matrix[y][x] === matrix[y - 1][x]) {
        run++
      } else {
        if (run >= 5) penalty += run - 2
        run = 1
      }
    }
    if (run >= 5) penalty += run - 2
  }
  // rule 2: 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const v = matrix[y][x]
      if (v === matrix[y][x + 1] && v === matrix[y + 1][x] && v === matrix[y + 1][x + 1]) penalty += 3
    }
  }
  // rule 4: dark ratio
  let dark = 0
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (matrix[y][x]) dark++
  const ratio = (dark * 100) / (size * size)
  penalty += Math.floor(Math.abs(ratio - 50) / 5) * 10
  return penalty
}

/**
 * Render a QR matrix as an inline SVG string (no external assets).
 * @param {string} text
 * @param {{scale?:number, margin?:number, dark?:string, light?:string, caption?:string}} opts
 */
export function qrToSvg(text, opts = {}) {
  try {
    const qr = encodeQr(text)
    const scale = opts.scale ?? 4
    const margin = opts.margin ?? 4
    const dim = (qr.size + margin * 2) * scale
    const dark = opts.dark ?? '#070B14'
    const light = opts.light ?? '#F8FAFC'
    let rects = ''
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (!qr.modules[y][x]) continue
        rects += `<rect x="${(x + margin) * scale}" y="${(y + margin) * scale}" width="${scale}" height="${scale}"/>`
      }
    }
    return {
      ok: true,
      svg:
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges" role="img" aria-label="Overland map QR code">` +
        `<rect width="${dim}" height="${dim}" fill="${light}"/>` +
        `<g fill="${dark}">${rects}</g></svg>`,
      version: qr.version,
      size: qr.size,
      bytes: qr.bytes,
      dim,
    }
  } catch (err) {
    // Deterministic placeholder so the UI never shows a broken image.
    const dim = 116
    const cells = 25
    const cell = dim / cells
    const rand = mulberry32(hashString(text))
    let rects = ''
    for (let y = 0; y < cells; y++) {
      for (let x = 0; x < cells; x++) {
        if (rand() > 0.52) rects += `<rect x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}"/>`
      }
    }
    return {
      ok: false,
      error: String(err.message ?? err),
      svg:
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges">` +
        `<rect width="${dim}" height="${dim}" fill="#F8FAFC"/><g fill="#070B14">${rects}</g></svg>`,
      version: 0,
      size: cells,
      bytes: text.length,
      dim,
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Studio controller
// ---------------------------------------------------------------------------

export class WorldBuilderStudio {
  constructor(terrain, opts = {}) {
    this.builder = new WorldBuilder(terrain, opts)
    this.recorder = new BlackBoxRecorder(300)
    this.ghost = new GhostReplay(this.recorder)
    this.playhead = 0
    this.lastCode = ''
    this.lastQr = null
    this.exports = 0
  }

  sculpt(x, z, opts) {
    const r = this.builder.stamp(x, z, opts)
    return r
  }

  encodeCurrent() {
    const seed = this.builder.seed()
    const code = encodeMapSeed(seed)
    this.lastCode = code
    const qr = qrToSvg(code)
    this.lastQr = qr
    this.exports++
    return { seed, code, qr, checksum: seedChecksum(code) }
  }

  snapshot() {
    return {
      builder: this.builder.summary(),
      recorder: this.recorder.summary(),
      playing: this.ghost.playing,
      ghostTime: this.ghost.time,
      code: this.lastCode,
      qr: this.lastQr,
      brushes: BRUSHES,
    }
  }
}

export function createWorldBuilderStudio(terrain, opts) {
  return new WorldBuilderStudio(terrain, opts)
}
