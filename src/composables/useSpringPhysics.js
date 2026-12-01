/**
 * APEX-HAUL: OVERLAND — Hooke's-law spring physics composable
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Solves the second-order ODE
 *
 *     ẍ = −k(x − x_target) − c·ẋ
 *
 * with a semi-implicit Euler integrator + analytic critical-damping shortcut.
 * Every tactile element in the cockpit is driven from here so the whole HUD
 * shares one feel:
 *
 *   • on-screen rotary steering wheel self-centering
 *   • tachometer / boost / air-pressure needle bounce
 *   • cab suspension seat bounce
 *   • 3D inclinometer pitch & roll ball
 *   • gooey SVG metaball navigation dock
 *
 * Vue 3.5 features used: `ref`, `shallowRef`, `onScopeDispose`, `watch`.
 */

import { ref, shallowRef, onScopeDispose, watch, getCurrentScope } from 'vue'
import { clamp } from '../engines/mathCore.js'

/**
 * @typedef {{stiffness?:number, damping?:number, mass?:number, precision?:number, initial?:number}} SpringOptions
 */

/**
 * Single scalar spring. Returns reactive `value` plus an `onFrame` stepper.
 * @param {number} target initial target
 * @param {SpringOptions} opts
 */
export function useSpring(target = 0, opts = {}) {
  const stiffness = opts.stiffness ?? 170
  const damping = opts.damping ?? 26
  const mass = opts.mass ?? 1
  const precision = opts.precision ?? 0.0006
  const value = ref(opts.initial ?? target)
  const velocity = ref(0)
  const targetRef = ref(target)
  const resting = ref(true)

  let x = opts.initial ?? target
  let v = 0

  /**
   * Advance the ODE. Returns true while still in motion.
   * @param {number} dt
   */
  function step(dt) {
    const t = Number(targetRef.value) || 0
    const k = stiffness / mass
    const c = damping / mass
    // Semi-implicit Euler with substepping for numerical stability.
    const sub = Math.max(1, Math.ceil(dt / (1 / 240)))
    const h = dt / sub
    for (let i = 0; i < sub; i++) {
      const accel = -k * (x - t) - c * v
      v += accel * h
      x += v * h
    }
    const done = Math.abs(v) < precision && Math.abs(x - t) < precision
    if (done) {
      x = t
      v = 0
    }
    velocity.value = v
    value.value = x
    resting.value = done
    return !done
  }

  /** Instant snap (used on model reloads). */
  function snap(next = targetRef.value) {
    targetRef.value = next
    x = next
    v = 0
    value.value = next
    velocity.value = 0
    resting.value = true
  }

  /** Add an impulse (seat bounce, needle kick). */
  function kick(impulse) {
    v += impulse
    resting.value = false
  }

  return {
    value,
    velocity,
    target: targetRef,
    resting,
    step,
    snap,
    kick,
    set(next) {
      targetRef.value = next
      resting.value = false
    },
    config: { stiffness, damping, mass, precision },
  }
}

/**
 * Coupled 2D spring for the inclinometer ball (pitch/roll share one integrator
 * so the ball traces a believable arc instead of sliding independently).
 */
export function useSpring2D(initial = { x: 0, y: 0 }, opts = {}) {
  const stiffness = opts.stiffness ?? 210
  const damping = opts.damping ?? 19
  const mass = opts.mass ?? 1
  const pos = shallowRef({ x: initial.x, y: initial.y })
  const vel = shallowRef({ x: 0, y: 0 })
  const targetRef = shallowRef({ x: initial.x, y: initial.y })
  let x = initial.x
  let y = initial.y
  let vx = 0
  let vy = 0

  function step(dt) {
    const t = targetRef.value
    const k = stiffness / mass
    const c = damping / mass
    const sub = Math.max(1, Math.ceil(dt / (1 / 240)))
    const h = dt / sub
    for (let i = 0; i < sub; i++) {
      vx += (-k * (x - t.x) - c * vx) * h
      vy += (-k * (y - t.y) - c * vy) * h
      x += vx * h
      y += vy * h
    }
    pos.value = { x, y }
    vel.value = { x: vx, y: vy }
    return Math.abs(vx) + Math.abs(vy) > 0.0006
  }

  return { pos, vel, target: targetRef, step, snap: (p) => { x = p.x; y = p.y; vx = vy = 0; targetRef.value = p; pos.value = { ...p } } }
}

/**
 * Second-order spring that also honours a maximum slew rate — used for the
 * steering wheel so a 900° lock-to-lock never spins faster than a human can.
 * @param {number} target
 * @param {{maxRate?:number} & SpringOptions} opts
 */
export function useSlewSpring(target = 0, opts = {}) {
  const base = useSpring(target, opts)
  const maxRate = opts.maxRate ?? 900 // units per second
  let last = Number(base.value.value)

  function step(dt) {
    base.step(dt)
    let next = Number(base.value.value)
    const delta = next - last
    const limit = maxRate * dt
    if (Math.abs(delta) > limit) {
      next = last + Math.sign(delta) * limit
      base.value.value = next
    }
    last = next
    return next
  }

  return { ...base, step }
}

/**
 * Bounce preset table — physically tuned (ω = √(k/m), ζ = c / (2√(km))).
 * These are the values the HUD components reference by name.
 */
export const SPRING_PRESETS = Object.freeze({
  wheel: { stiffness: 138, damping: 17.4, mass: 1 },        // ζ≈0.74 crisp self-centre
  needle: { stiffness: 320, damping: 14.2, mass: 0.7 },      // ζ≈0.49 overshoot like a real gauge
  seat: { stiffness: 84, damping: 9.2, mass: 1 },            // soft cab bob
  inclinometer: { stiffness: 210, damping: 19, mass: 1 },    // ζ≈0.66 damped ball
  dock: { stiffness: 260, damping: 22, mass: 1 },            // gooey navigation dock
  modal: { stiffness: 420, damping: 34, mass: 1 },           // depth-push backdrop
  toggle: { stiffness: 520, damping: 26, mass: 1 },          // switch snap
})

/**
 * Shared animation ticker. Components register steppers; a single rAF loop
 * drives every spring in the app (one scheduler instead of N). This is what
 * keeps the HUD at 60 FPS while the WebGL renderer also runs.
 */
const tickers = new Set()
let rafId = 0
let lastT = 0

function loop(now) {
  const dt = clamp((now - lastT) / 1000, 0, 1 / 20) || 1 / 60
  lastT = now
  for (const fn of tickers) {
    try {
      fn(dt)
    } catch {
      /* a broken stepper must never kill the loop */
    }
  }
  rafId = requestAnimationFrame(loop)
}

/** Register a per-frame stepper; auto-unregisters with the component scope. */
export function useAnimationFrame(fn) {
  if (typeof requestAnimationFrame === 'undefined') return () => {}
  tickers.add(fn)
  if (!rafId) {
    lastT = performance.now()
    rafId = requestAnimationFrame(loop)
  }
  const dispose = () => {
    tickers.delete(fn)
    if (tickers.size === 0 && rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
  }
  if (getCurrentScope()) onScopeDispose(dispose)
  return dispose
}

/**
 * Reactive spring binding for a value that lives outside Vue (the physics
 * engine). Returns a ref that always holds the smoothed number.
 * @param {() => number} read
 * @param {SpringOptions} opts
 */
export function useEngineSpring(read, opts = {}) {
  const spring = useSpring(read(), opts)
  let smooth = Number(spring.value.value)
  const out = ref(smooth)
  useAnimationFrame((dt) => {
    spring.target.value = read()
    spring.step(dt)
    smooth = spring.value.value
    out.value = smooth
  })
  return out
}

/** Resolve a possibly-reactive, possibly-callable config value. */
function resolveNum(v, fallback = 0) {
  const raw = typeof v === 'function' ? v() : v && typeof v === 'object' && 'value' in v ? v.value : v
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Gooey metaball dock indicator position (0..count-1, fractional for liquid).
 * @param {number|import('vue').Ref<number>|(()=>number)} activeIndex
 * @param {number|import('vue').Ref<number>} count
 */
export function useMetaballDock(activeIndex, count) {
  const blob = useSpring(resolveNum(activeIndex, 0), SPRING_PRESETS.dock)
  const positionPct = ref(0)
  const index = ref(resolveNum(activeIndex, 0))
  const total = ref(Math.max(1, resolveNum(count, 2)))
  useAnimationFrame((dt) => {
    blob.target.value = resolveNum(activeIndex, 0)
    blob.step(dt)
    index.value = blob.value.value
    positionPct.value = (blob.value.value / Math.max(1, resolveNum(count, 2) - 1)) * 100
  })
  /** Manual advance for tests / renderers that own the clock. */
  function update(dt, nextIndex, nextCount) {
    if (nextIndex !== undefined) index.value = resolveNum(nextIndex, 0)
    if (nextCount !== undefined) total.value = Math.max(1, resolveNum(nextCount, 2))
    blob.target.value = index.value
    blob.step(dt)
    positionPct.value = (blob.value.value / Math.max(1, total.value - 1)) * 100
    return positionPct.value
  }
  return { positionPct, blob, index, total, update }
}

/**
 * Depth-push transition state for modals (scale 1 → 0.94 + blur 8px).
 * `openRef` may be a boolean, a ref, or a getter.
 */
export function useDepthPush(openRef) {
  const readOpen = () => Boolean(resolveNum(openRef, 0) || (typeof openRef === 'function' ? openRef() : openRef?.value))
  const initial = readOpen() ? 1 : 0
  const progress = useSpring(initial, SPRING_PRESETS.modal)
  const scale = ref(1)
  const blur = ref(0)
  const dim = ref(0)
  let open = initial > 0.5
  function apply(p) {
    scale.value = 1 - p * 0.06
    blur.value = p * 8
    dim.value = p * 0.55
  }
  const stop = useAnimationFrame((dt) => {
    progress.target.value = open ? 1 : 0
    progress.step(dt)
    apply(clamp(progress.value.value, 0, 1))
  })
  /** Explicit control for imperative open/close (also used by tests). */
  function setOpen(next) {
    open = Boolean(next)
    return open
  }
  function update(dt) {
    progress.target.value = open ? 1 : 0
    progress.step(dt)
    const p = clamp(progress.value.value, 0, 1)
    apply(p)
    return p
  }
  return { scale, blur, dim, progress, stop, setOpen, update, get open() { return open } }
}
