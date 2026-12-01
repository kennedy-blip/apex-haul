/**
 * APEX-HAUL: OVERLAND — deterministic math core
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Allocation-free helpers used at 60 Hz by the terrain sampler, the WebGL2
 * renderer and every physics engine. Everything here is mirrored by
 * rust-overland/src/lib.rs so native and JS paths agree bit-for-bit within f32.
 */

export const TAU = Math.PI * 2
export const DEG2RAD = Math.PI / 180
export const RAD2DEG = 180 / Math.PI
export const G = 9.80665

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
export const saturate = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)
export const lerp = (a, b, t) => a + (b - a) * t
export const invLerp = (a, b, v) => (b === a ? 0 : (v - a) / (b - a))
export const mix = lerp
export const fract = (v) => v - Math.floor(v)
export const sign = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0)
export const approach = (cur, target, maxDelta) => {
  const d = target - cur
  if (Math.abs(d) <= maxDelta) return target
  return cur + Math.sign(d) * maxDelta
}
export const smoothstep = (e0, e1, x) => {
  const t = saturate((x - e0) / (e1 - e0 || 1e-9))
  return t * t * (3 - 2 * t)
}
export const smootherstep = (e0, e1, x) => {
  const t = saturate((x - e0) / (e1 - e0 || 1e-9))
  return t * t * t * (t * (t * 6 - 15) + 10)
}
/** @returns {number} angle wrapped to (-PI, PI] */
export function wrapAngle(a) {
  let x = (a + Math.PI) % TAU
  if (x < 0) x += TAU
  return x - Math.PI
}
export function lerpAngle(a, b, t) {
  return a + wrapAngle(b - a) * t
}
export function moveTowardsAngle(a, b, maxDelta) {
  const d = wrapAngle(b - a)
  if (Math.abs(d) <= maxDelta) return b
  return a + Math.sign(d) * maxDelta
}

/** Mulberry32 seeded PRNG — fast, deterministic, good enough for scenery. */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 32-bit FNV-1a string hash, used for map seeds and colour jitter. */
export function hashString(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** Deterministic 2D value noise (integer lattice, cubic interpolation). */
export function hash2(ix, iy, seed = 1337) {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(seed | 0, 2246822519)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Smooth 2D value noise in [0,1]. */
export function valueNoise2(x, y, seed = 1337) {
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)
  const a = hash2(ix, iy, seed)
  const b = hash2(ix + 1, iy, seed)
  const c = hash2(ix, iy + 1, seed)
  const d = hash2(ix + 1, iy + 1, seed)
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uy)
}

/** Fractal Brownian motion over value noise. */
export function fbm2(x, y, octaves = 4, lacunarity = 2.03, gain = 0.5, seed = 1337) {
  let amp = 0.5
  let freq = 1
  let sum = 0
  let norm = 0
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2(x * freq, y * freq, seed + i * 1013)
    norm += amp
    amp *= gain
    freq *= lacunarity
  }
  return sum / norm
}

/** Ridged multifractal — good for alpine switchback spines. */
export function ridged2(x, y, octaves = 4, seed = 4242) {
  let amp = 0.5
  let freq = 1
  let sum = 0
  let norm = 0
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise2(x * freq, y * freq, seed + i * 733) * 2 - 1)
    sum += amp * n * n
    norm += amp
    amp *= 0.52
    freq *= 2.11
  }
  return sum / norm
}

/** Numerically stable 3x3 inverse (row-major) used by the renderer. */
export function mat3Invert(m, out = new Float32Array(9)) {
  const a = m[0], b = m[1], c = m[2]
  const d = m[3], e = m[4], f = m[5]
  const g = m[6], h = m[7], i = m[8]
  const A = e * i - f * h
  const B = -(d * i - f * g)
  const C = d * h - e * g
  let det = a * A + b * B + c * C
  if (Math.abs(det) < 1e-12) {
    out.fill(0)
    return out
  }
  det = 1 / det
  out[0] = A * det
  out[1] = -(b * i - c * h) * det
  out[2] = (b * f - c * e) * det
  out[3] = B * det
  out[4] = (a * i - c * g) * det
  out[5] = -(a * f - c * d) * det
  out[6] = C * det
  out[7] = -(a * h - b * g) * det
  out[8] = (a * e - b * d) * det
  return out
}

/** Ring buffer that never allocates. Used by telemetry + black-box recorder. */
export class RingBuffer {
  constructor(capacity) {
    this.capacity = Math.max(2, capacity | 0)
    this.data = new Float32Array(this.capacity)
    this.head = 0
    this.size = 0
  }
  push(v) {
    this.data[this.head] = v
    this.head = (this.head + 1) % this.capacity
    if (this.size < this.capacity) this.size++
  }
  /** 0 = newest, 1 = one sample ago … */
  at(i) {
    return this.data[(this.head - 1 - i + this.capacity * 2) % this.capacity]
  }
  get newest() {
    return this.at(0)
  }
  mean() {
    if (this.size === 0) return 0
    let s = 0
    for (let i = 0; i < this.size; i++) s += this.at(i)
    return s / this.size
  }
  clear() {
    this.head = 0
    this.size = 0
    this.data.fill(0)
  }
}

/** One-pole low-pass filter with dt compensation. */
export class LowPass {
  constructor(tau, initial = 0) {
    this.tau = tau
    this.value = initial
  }
  update(target, dt) {
    const k = 1 - Math.exp(-dt / Math.max(1e-5, this.tau))
    this.value += (target - this.value) * k
    return this.value
  }
}

/**
 * Semi-implicit Euler integrator for Hooke's-law spring chains.
 * Shared shape with src/composables/useSpringPhysics.js so the physics core and
 * HUD springs feel identical.
 */
export function springStep(state, target, stiffness, damping, dt) {
  const accel = -stiffness * (state.x - target) - damping * state.v
  state.v += accel * dt
  state.x += state.v * dt
  return state
}

/** Exponential smoothing factor for a given time constant and dt. */
export const lowpassStep = (dt, tau) => 1 - Math.exp(-dt / Math.max(1e-5, tau))

/** Convert metres per second to km/h. */
export const msToKmh = (v) => v * 3.6
/** Convert kW to imperial horsepower. */
export const kwToHp = (kw) => kw * 1.34102
/** Convert Newton-metres to pound-feet. */
export const nmToLbFt = (nm) => nm * 0.737562
/** Barometric-ish air density at altitude (m), sea-level 1.225 kg/m³. */
export function airDensity(altitudeM) {
  return 1.225 * Math.exp(-altitudeM / 8500)
}

/** Format helpers shared by HUD + dispatch panels. */
export function fmtMoney(v) {
  const n = Math.round(v)
  return '$' + n.toLocaleString('en-US')
}
export function fmtInt(v) {
  return Math.round(v).toLocaleString('en-US')
}
export function fmtFixed(v, digits = 1) {
  return Number(v).toFixed(digits)
}
export function fmtTime(seconds) {
  const s = Math.max(0, seconds)
  const m = Math.floor(s / 60)
  const r = s - m * 60
  return `${String(m).padStart(2, '0')}:${r.toFixed(1).padStart(4, '0')}`
}
export function fmtDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0 ? `${h}h ${m}m` : `${m}m ${String(sec).padStart(2, '0')}s`
}
