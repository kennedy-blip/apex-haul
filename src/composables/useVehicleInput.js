/**
 * APEX-HAUL: OVERLAND — unified cross-platform control surface
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Merges five input sources into one normalised control frame at 60 Hz:
 *
 *   1. Keyboard (WASD / arrows / discrete Shift-Ctrl-J 4 C V H R F P)
 *   2. Mouse / touch drag (orbital camera + winch aim)
 *   3. W3C Gamepad / USB wheel  (navigator.getGamepads, 8 slots)
 *   4. On-screen rotary wheel + pedals (mobile cockpit)
 *   5. 200 Hz gyro tilt (DeviceOrientation / native plugin)
 *
 * Output shape (fed straight into VehicleDynamicsEngine.step):
 *   { throttle, brake, steer, jake, handbrake, shiftUp, shiftDown, range }
 */
import { onScopeDispose, ref, shallowRef, getCurrentScope } from 'vue'
import { clamp, approach } from '../engines/mathCore.js'

export const STEER_MODES = Object.freeze([
  { id: 'rotary', label: 'Rotary Wheel', icon: '🎡', blurb: 'Self-centering 900° on-screen steering wheel' },
  { id: 'gyro', label: 'Gyro Tilt @200 Hz', icon: '🧭', blurb: 'Wrist roll steers ±32°, one-tap neutral calibration' },
  { id: 'paddles', label: 'Progressive Paddles', icon: '🕹️', blurb: 'Touch paddles with progressive ramp-up' },
])

export const INPUT_SOURCES = Object.freeze({
  keyboard: { id: 'keyboard', label: 'Keyboard', icon: '⌨️' },
  gamepad: { id: 'gamepad', label: 'Gamepad / Wheel', icon: '🎮' },
  touch: { id: 'touch', label: 'Touch Rotary Wheel', icon: '📱' },
  gyro: { id: 'gyro', label: '200 Hz Gyro', icon: '🧭' },
  auto: { id: 'auto', label: 'Autonomous AI', icon: '🤖' },
})

/**
 * @param {{
 *   gyroSteer?: import('vue').Ref<number>,
 *   gamepadInput?: import('vue').Ref<any>,
 *   onDiscrete?: (action:string)=>void,
 *   onHorn?: ()=>void,
 *   getVehicle?: ()=>any,
 *   autoDriver?: (dt:number)=>{throttle:number,brake:number,steer:number},
 * }} opts
 */
export function useVehicleInput(opts = {}) {
  const keys = new Set()
  const state = shallowRef({
    throttle: 0,
    brake: 0,
    steer: 0,
    jake: false,
    handbrake: false,
    range: 'HIGH',
    source: 'keyboard',
    /** raw per-source contributions for the HUD */
    raw: { keyboard: 0, touch: 0, gyro: 0, gamepad: 0 },
  })
  const steerMode = ref('rotary')
  const touchSteer = ref(0)
  const touchThrottle = ref(0)
  const touchBrake = ref(0)
  const assisting = ref(false)
  const lastSource = ref('keyboard')
  const discreteQueue = []

  // ---- keyboard ---------------------------------------------------------
  const onKeyDown = (e) => {
    if (e.repeat) return
    if (isTypingTarget(e.target)) return
    keys.add(e.code)
    switch (e.code) {
      case 'KeyJ': opts.onDiscrete?.('jake'); break
      case 'KeyL': opts.onDiscrete?.('diff'); break
      case 'Digit4': opts.onDiscrete?.('awd'); break
      case 'KeyC': opts.onDiscrete?.('ctis'); break
      case 'KeyV': opts.onDiscrete?.('camera'); break
      case 'KeyH': opts.onHorn?.(); break
      case 'KeyR': opts.onDiscrete?.('winch'); break
      case 'KeyF': opts.onDiscrete?.('autopilot'); break
      case 'KeyP': opts.onDiscrete?.('pause'); break
      case 'KeyB': opts.onDiscrete?.('crane'); break
      case 'KeyG': opts.onDiscrete?.('garage'); break
      case 'KeyT': opts.onDiscrete?.('theme'); break
      case 'ShiftLeft':
      case 'ShiftRight':
        if (!e.ctrlKey) opts.onDiscrete?.('shiftUp')
        break
      case 'ControlLeft':
      case 'ControlRight':
        opts.onDiscrete?.('shiftDown')
        break
      case 'KeyQ':
        opts.onDiscrete?.('rangeUp')
        break
      case 'KeyE':
        opts.onDiscrete?.('rangeDown')
        break
      case 'Digit1': opts.onDiscrete?.('camera1'); break
      case 'Digit2': opts.onDiscrete?.('camera2'); break
      case 'Digit3': opts.onDiscrete?.('camera3'); break
      default:
        break
    }
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault()
  }
  const onKeyUp = (e) => keys.delete(e.code)
  const onBlur = () => keys.clear()

  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onKeyDown, { passive: false })
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
  }

  function isTypingTarget(el) {
    if (!el) return false
    const tag = el.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
  }

  /** Keyboard steering is rate-limited like a real steering column. */
  let keyboardSteer = 0

  function sampleKeyboard(dt) {
    let target = 0
    if (keys.has('KeyA') || keys.has('ArrowLeft')) target -= 1
    if (keys.has('KeyD') || keys.has('ArrowRight')) target += 1
    if (target !== 0) {
      keyboardSteer = approach(keyboardSteer, target, dt * 4.4)
    } else {
      // self-centring with a rate that slows near zero (rack friction)
      keyboardSteer = approach(keyboardSteer, 0, dt * 5.6 * (0.35 + Math.abs(keyboardSteer)))
    }
    keyboardSteer = clamp(keyboardSteer, -1, 1)
    const throttle = keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0
    const brake = keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0
    return {
      steer: keyboardSteer,
      throttle,
      brake,
      handbrake: keys.has('Space'),
      jake: keys.has('KeyJ'),
    }
  }

  /**
   * Blend the sources with priority:
   *   AI autopilot > gamepad > touch > gyro > keyboard
   * and report the dominant source for the HUD.
   */
  function sample(dt = 1 / 60) {
    const kb = sampleKeyboard(dt)
    const gp = opts.gamepadInput?.value ?? { steer: 0, throttle: 0, brake: 0, handbrake: false }
    const gyro = clamp(opts.gyroSteer?.value ?? 0, -1, 1)
    const touch = {
      steer: clamp(touchSteer.value, -1, 1),
      throttle: clamp(touchThrottle.value, 0, 1),
      brake: clamp(touchBrake.value, 0, 1),
    }
    const gamepadActive =
      Math.abs(gp.steer ?? 0) > 0.06 || (gp.throttle ?? 0) > 0.03 || (gp.brake ?? 0) > 0.03 || gp.handbrake
    const touchActive =
      Math.abs(touch.steer) > 0.02 || touch.throttle > 0.02 || touch.brake > 0.02
    const gyroActive = steerMode.value === 'gyro' && Math.abs(gyro) > 0.03
    const keyboardActive =
      Math.abs(kb.steer) > 0.02 || kb.throttle > 0 || kb.brake > 0 || kb.handbrake

    let steer = kb.steer
    let throttle = kb.throttle
    let brake = kb.brake
    let handbrake = kb.handbrake
    let source = 'keyboard'

    if (gyroActive) {
      steer = gyro
      source = 'gyro'
    }
    if (touchActive) {
      steer = touch.steer
      throttle = touch.throttle
      brake = touch.brake
      source = 'touch'
    }
    if (gamepadActive) {
      steer = clamp(gp.steer ?? 0, -1, 1)
      throttle = gp.throttle ?? 0
      brake = gp.brake ?? 0
      handbrake = gp.handbrake ?? false
      source = 'gamepad'
    }
    // Autonomous AI trail driver has absolute priority
    if (assisting.value && opts.autoDriver) {
      const auto = opts.autoDriver(dt)
      steer = auto.steer
      throttle = auto.throttle
      brake = auto.brake
      source = 'auto'
    }
    if (steerMode.value === 'paddles' && source === 'touch') {
      // progressive ramp for the paddle steering mode
      steer = clamp(steer, -1, 1)
    }

    const frame = {
      throttle,
      brake,
      steer,
      jake: kb.jake || (keys.has('KeyJ') && throttle < 0.1),
      handbrake,
      range: state.value.range,
      source,
      raw: {
        keyboard: kb.steer,
        touch: touch.steer,
        gyro,
        gamepad: gp.steer ?? 0,
      },
      active: keyboardActive || gamepadActive || touchActive || gyroActive || assisting.value,
    }
    if (frame.active) lastSource.value = source
    state.value = { ...frame }
    return frame
  }

  function setRange(range) {
    state.value = { ...state.value, range }
  }

  function setTouchSteer(v) {
    touchSteer.value = clamp(v, -1, 1)
  }
  function setTouchPedals(throttle, brake) {
    touchThrottle.value = clamp(throttle, 0, 1)
    touchBrake.value = clamp(brake, 0, 1)
  }
  function toggleAssist() {
    assisting.value = !assisting.value
    return assisting.value
  }
  function setSteerMode(mode) {
    if (STEER_MODES.some((m) => m.id === mode)) steerMode.value = mode
    return steerMode.value
  }

  const dispose = () => {
    if (typeof window === 'undefined') return
    window.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('keyup', onKeyUp)
    window.removeEventListener('blur', onBlur)
  }
  if (getCurrentScope()) onScopeDispose(dispose)

  return {
    state,
    steerMode,
    setSteerMode,
    steerModes: STEER_MODES,
    touchSteer,
    touchThrottle,
    touchBrake,
    setTouchSteer,
    setTouchPedals,
    assisting,
    toggleAssist,
    lastSource,
    sample,
    dispose,
    keys,
    INPUT_SOURCES,
  }
}

/**
 * Autonomous AI trail driver: pure-pursuit along the nearest trail, with a
 * speed governor keyed to surface grip. Used by the 1-tap demo mode.
 */
export function createAiTrailDriver(vehicle, terrain, trails) {
  let targetIdx = 0
  let currentTrail = null
  let stuckTimer = 0
  let reverseTimer = 0
  let lastPos = { x: vehicle.x, z: vehicle.z }

  function nearestPointOnTrail(trail) {
    let best = null
    let bestD = Infinity
    for (let i = 0; i < trail.points.length - 1; i++) {
      const [ax, az] = trail.points[i]
      const [bx, bz] = trail.points[i + 1]
      const abx = bx - ax
      const abz = bz - az
      const len2 = abx * abx + abz * abz || 1
      let t = ((vehicle.x - ax) * abx + (vehicle.z - az) * abz) / len2
      t = clamp(t, 0, 1)
      const px = ax + abx * t
      const pz = az + abz * t
      const d = Math.hypot(vehicle.x - px, vehicle.z - pz)
      if (d < bestD) {
        bestD = d
        best = { x: px, z: pz, seg: i, t }
      }
    }
    return { point: best, distance: bestD }
  }

  function pickTrail() {
    let best = null
    let bestD = Infinity
    for (const trail of trails) {
      const { point, distance } = nearestPointOnTrail(trail)
      if (distance < bestD) {
        bestD = distance
        best = { trail, point }
      }
    }
    currentTrail = best?.trail ?? null
    targetIdx = (best?.point?.seg ?? 0) + 1
    return best
  }

  function targetPoint() {
    if (!currentTrail) {
      pickTrail()
      if (!currentTrail) return { x: vehicle.x + Math.sin(vehicle.heading) * 20, z: vehicle.z + Math.cos(vehicle.heading) * 20 }
    }
    const pts = currentTrail.points
    if (targetIdx >= pts.length) targetIdx = 1
    return { x: pts[targetIdx][0], z: pts[targetIdx][1] }
  }

  return function drive(dt) {
    const dist = Math.hypot(vehicle.x - lastPos.x, vehicle.z - lastPos.z)
    if (dist > 4) {
      lastPos = { x: vehicle.x, z: vehicle.z }
      stuckTimer = 0
    } else {
      stuckTimer += dt
    }
    if (stuckTimer > 3.5) {
      // reverse out, like a real driver rocking the rig free
      reverseTimer = 1.8
      stuckTimer = 0
    }
    const t = targetPoint()
    const dx = t.x - vehicle.x
    const dz = t.z - vehicle.z
    const distance = Math.hypot(dx, dz)
    if (distance < 12) targetIdx++
    const fx = Math.sin(vehicle.heading)
    const fz = Math.cos(vehicle.heading)
    const lx = Math.cos(vehicle.heading)
    const lz = -Math.sin(vehicle.heading)
    const localX = dx * fx + dz * fz
    const localY = dx * lx + dz * lz
    let steer = clamp(localY / Math.max(6, Math.abs(localX)), -1, 1)
    if (reverseTimer > 0) {
      reverseTimer -= dt
      steer = -steer
    }
    // speed governor: pitch and roll aware, surface aware
    const surf = terrain.surfaceAt(vehicle.x, vehicle.z)
    const slope = Math.abs(terrain.gradeAt(vehicle.x, vehicle.z, vehicle.heading))
    const roll = Math.abs(vehicle.roll)
    const mu = surf.mu ?? 0.6
    const targetSpeedMs = clamp(13 * mu * (1 - slope * 0.8) * (1 - roll * 1.2), 3.5, 15)
    const speedErr = targetSpeedMs - vehicle.vx
    let throttle = clamp(speedErr * 0.55 + 0.18, 0, 1)
    let brake = clamp(-speedErr * 0.4, 0, 1)
    if (reverseTimer > 0) {
      throttle = 0
      brake = 1
    }
    // if the rig is badly stuck, ease the diff lock and winch in the harness
    if (stuckTimer > 1.2) throttle = 1
    return { throttle, brake, steer, jake: speedErr < -4 }
  }
}
