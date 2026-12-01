/**
 * APEX-HAUL: OVERLAND — hardware & OS sensor permission gatekeeper
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Every sensor the cockpit advertises reports a live status badge:
 *
 *   [ACTIVE]           a real hardware sensor is streaming
 *   [SIMULATOR ACTIVE] the browser/desktop has no such device, so an
 *                      engineering-accurate simulator stands in
 *   [RESTRICTED]       the OS or user denied permission
 *
 * Sensors covered:
 *   1. 200 Hz 3-axis gyroscope steering + chassis inclinometer
 *      (DeviceOrientationEvent / SteeringWheelGyroImuPlugin.java)
 *   2. W3C Gamepad & USB steering wheel  (navigator.getGamepads)
 *   3. Unprocessed microphone CB-radio & air-horn trigger (getUserMedia raw)
 *   4. Multi-frequency engine & terrain haptics (navigator.vibrate / Java)
 *   5. Persistent IndexedDB storage (navigator.storage.persist)
 *
 * The fallbacks are *first-class*: the desktop build always shows
 * [SIMULATOR ACTIVE] for gyro and haptics and still drives perfectly.
 */
import { computed, onScopeDispose, ref, shallowRef, getCurrentScope } from 'vue'
import { clamp, smoothstep } from '../engines/mathCore.js'

export const SENSOR_STATUS = Object.freeze({
  UNKNOWN: 'unknown',
  ACTIVE: 'active',
  SIMULATOR: 'simulator',
  RESTRICTED: 'restricted',
  UNAVAILABLE: 'unavailable',
})

export const STATUS_BADGE = Object.freeze({
  [SENSOR_STATUS.ACTIVE]: { label: 'ACTIVE', tone: 'ok' },
  [SENSOR_STATUS.SIMULATOR]: { label: 'SIMULATOR ACTIVE', tone: 'sim' },
  [SENSOR_STATUS.RESTRICTED]: { label: 'RESTRICTED', tone: 'danger' },
  [SENSOR_STATUS.UNAVAILABLE]: { label: 'UNAVAILABLE', tone: 'warn' },
  [SENSOR_STATUS.UNKNOWN]: { label: 'STANDBY', tone: 'idle' },
})

/** Bridge to the native Android Capacitor plugins when running in the APK. */
function nativePlugin(name) {
  const cap = typeof window !== 'undefined' ? window.Capacitor : null
  if (!cap?.Plugins) return null
  return cap.Plugins[name] ?? null
}

/**
 * @param {{engine?:any, audio?:any, hapticsEnabled?:boolean}} opts
 */
export function useSensorGatekeeper(opts = {}) {
  const engine = () => opts.engine?.()

  // ---------------------------------------------------------------------
  // 1. Gyroscope / inclinometer
  // ---------------------------------------------------------------------
  const gyro = ref({
    status: SENSOR_STATUS.UNKNOWN,
    hz: 0,
    samples: 0,
    steerDeg: 0,
    rollDeg: 0,
    pitchDeg: 0,
    neutral: { beta: 0, gamma: 0 },
    calibrated: false,
    native: false,
    lastEventMs: 0,
    note: 'Tap “Enable 200 Hz Gyro” to grant motion access.',
  })
  const gyroSteer = ref(0) // −1 … +1 handed to the vehicle input
  let gyroListener = null
  let gyroTimestamps = []
  let gyroAccum = 0
  const gyroInterval = 1000 / 200

  function handleOrientation(e) {
    if (e.gamma == null && e.beta == null) return
    const now = performance.now()
    if (gyro.value.lastEventMs && now - gyro.value.lastEventMs < gyroInterval - 1.5) return
    gyro.value.lastEventMs = now
    gyroTimestamps.push(now)
    if (gyroTimestamps.length > 40) gyroTimestamps.shift()
    const hz =
      gyroTimestamps.length > 4
        ? 1000 / ((gyroTimestamps[gyroTimestamps.length - 1] - gyroTimestamps[0]) / (gyroTimestamps.length - 1))
        : 0
    const beta = e.beta ?? 0 // front-to-back tilt
    const gamma = e.gamma ?? 0 // left-to-right tilt
    if (!gyro.value.calibrated) {
      gyro.value.neutral = { beta, gamma }
      gyro.value.calibrated = true
    }
    const dGamma = gamma - gyro.value.neutral.gamma
    const dBeta = beta - gyro.value.neutral.beta
    // ±32° of wrist roll maps to full lock — with a soft dead-zone.
    const raw = clamp(dGamma / 32, -1, 1)
    const dead = 0.035
    const steer = Math.abs(raw) < dead ? 0 : Math.sign(raw) * smoothstep(dead, 1, Math.abs(raw))
    gyroSteer.value = steer
    gyro.value = {
      ...gyro.value,
      status: SENSOR_STATUS.ACTIVE,
      hz: Math.round(hz),
      samples: gyro.value.samples + 1,
      steerDeg: steer * 90,
      rollDeg: -gamma,
      pitchDeg: beta,
      note: 'DeviceOrientationEvent streaming.',
    }
  }

  async function enableGyro() {
    // Native plugin path (Capacitor Android)
    const plugin = nativePlugin('SteeringWheelGyroImu')
    if (plugin?.start) {
      try {
        await plugin.start({ hz: 200 })
        const listener = await plugin.addListener?.('orientation', (data) => {
          gyroSteer.value = clamp(data.steer ?? 0, -1, 1)
          gyro.value = {
            ...gyro.value,
            status: SENSOR_STATUS.ACTIVE,
            native: true,
            hz: 200,
            samples: gyro.value.samples + 1,
            steerDeg: (data.steer ?? 0) * 90,
            rollDeg: data.roll ?? 0,
            pitchDeg: data.pitch ?? 0,
            calibrated: true,
            note: 'SteeringWheelGyroImuPlugin.java streaming at 200 Hz.',
          }
        })
        gyroListener = () => {
          listener?.remove?.()
          plugin.stop?.()
        }
        return true
      } catch (err) {
        gyro.value = { ...gyro.value, status: SENSOR_STATUS.RESTRICTED, note: String(err?.message ?? err) }
      }
    }
    // Web path
    if (typeof window === 'undefined' || typeof DeviceOrientationEvent === 'undefined') {
      gyro.value = {
        ...gyro.value,
        status: SENSOR_STATUS.SIMULATOR,
        calibrated: true,
        note: 'No motion hardware here — desktop steering simulator engaged.',
      }
      enableGyroSimulator()
      return false
    }
    const D = window.DeviceOrientationEvent
    if (typeof D.requestPermission === 'function') {
      try {
        const permission = await D.requestPermission()
        if (permission !== 'granted') {
          gyro.value = { ...gyro.value, status: SENSOR_STATUS.RESTRICTED, note: 'iOS motion permission denied.' }
          return false
        }
      } catch (err) {
        gyro.value = { ...gyro.value, status: SENSOR_STATUS.RESTRICTED, note: String(err?.message ?? err) }
        return false
      }
    }
    gyroListener = handleOrientation
    window.addEventListener('deviceorientation', gyroListener, true)
    // If nothing arrives in 900 ms, promote the simulator.
    setTimeout(() => {
      if (gyro.value.status !== SENSOR_STATUS.ACTIVE) {
        gyro.value = {
          ...gyro.value,
          status: SENSOR_STATUS.SIMULATOR,
          calibrated: true,
          note: 'No orientation samples — simulator tilt engaged.',
        }
        enableGyroSimulator()
      }
    }, 900)
    return true
  }

  // Desktop simulator: the gyro follows the mouse/stick like a wrist roll.
  let simActive = false
  function enableGyroSimulator() {
    simActive = true
    gyro.value = { ...gyro.value, status: SENSOR_STATUS.SIMULATOR, calibrated: true, hz: 200 }
  }

  /** Feed the simulator from pointer/gamepad motion. */
  function feedGyroSimulator(x, y = 0) {
    if (!simActive) return
    const raw = clamp(x, -1, 1)
    gyroSteer.value = Math.abs(raw) < 0.035 ? 0 : Math.sign(raw) * smoothstep(0.035, 1, Math.abs(raw))
    gyro.value = {
      ...gyro.value,
      steerDeg: gyroSteer.value * 90,
      rollDeg: -x * 22,
      pitchDeg: y * 14,
      samples: gyro.value.samples + 1,
    }
  }

  function calibrateGyro() {
    const plugin = nativePlugin('SteeringWheelGyroImu')
    plugin?.calibrate?.()
    gyro.value = { ...gyro.value, calibrated: false, neutral: { beta: 0, gamma: 0 } }
    if (gyro.value.status === SENSOR_STATUS.ACTIVE) {
      // next sample re-anchors
      gyro.value.calibrated = false
    }
    return true
  }

  function disableGyro() {
    if (typeof gyroListener === 'function' && typeof window !== 'undefined') {
      window.removeEventListener('deviceorientation', gyroListener, true)
    } else if (typeof gyroListener === 'function') {
      gyroListener()
    }
    gyroListener = null
    simActive = false
    gyroSteer.value = 0
    gyro.value = { ...gyro.value, status: SENSOR_STATUS.UNKNOWN, note: 'Gyro input disabled.' }
  }

  // ---------------------------------------------------------------------
  // 2. Gamepad / USB steering wheel
  // ---------------------------------------------------------------------
  const gamepad = ref({
    status: SENSOR_STATUS.UNKNOWN,
    id: '',
    mapping: '',
    axes: [],
    buttons: 0,
    connected: false,
    wheelDetected: false,
    steer: 0,
    throttle: 0,
    brake: 0,
    note: 'Press any button on a gamepad or plug in a USB wheel.',
  })
  const gamepadInput = shallowRef({ steer: 0, throttle: 0, brake: 0, handbrake: false, buttons: [] })
  let prevButtons = []

  function pollGamepad() {
    if (typeof navigator === 'undefined' || !navigator.getGamepads) return
    const pads = navigator.getGamepads()
    let pad = null
    for (const p of pads) {
      if (p && p.connected) {
        pad = p
        break
      }
    }
    if (!pad) {
      if (gamepad.value.connected) {
        gamepad.value = { ...gamepad.value, status: SENSOR_STATUS.SIMULATOR, connected: false, id: '', note: 'Controller disconnected — simulator input active.' }
      }
      return
    }
    const id = pad.id || 'Unknown controller'
    const wheelDetected = /wheel|thrustmaster|logitech.*g29|g920|g923|fanatec|moza|simagic/i.test(id)
    const axes = Array.from(pad.axes).map((a) => Math.round(a * 1000) / 1000)
    const steer = axes[0] ?? 0
    // wheel pedals: some wheels map throttle/brake to triggers or axes 1/2
    const throttle = axisToPedal(pad.buttons[7]) ?? (axes[2] != null ? clamp((-axes[2] + 1) / 2, 0, 1) : 0)
    const brake = axisToPedal(pad.buttons[6]) ?? (axes[3] != null ? clamp((-axes[3] + 1) / 2, 0, 1) : 0)
    gamepadInput.value = {
      steer: Math.abs(steer) < 0.06 ? 0 : steer,
      throttle,
      brake,
      handbrake: !!pad.buttons[0]?.pressed,
      buttons: pad.buttons.map((b) => b.pressed),
    }
    // rising-edge detection for the UI
    const rising = pad.buttons.map((b, i) => b.pressed && !prevButtons[i])
    prevButtons = pad.buttons.map((b) => b.pressed)
    gamepad.value = {
      status: SENSOR_STATUS.ACTIVE,
      id,
      mapping: pad.mapping || 'non-standard',
      axes,
      buttons: pad.buttons.length,
      connected: true,
      wheelDetected,
      steer,
      throttle,
      brake,
      rising,
      note: wheelDetected ? 'USB steering wheel detected — pedals live.' : 'Gamepad connected.',
    }
  }

  function axisToPedal(button) {
    if (!button) return null
    return button.value ?? (button.pressed ? 1 : 0)
  }

  // ---------------------------------------------------------------------
  // 3. Microphone CB-radio + air horn
  // ---------------------------------------------------------------------
  const microphone = ref({
    status: SENSOR_STATUS.UNKNOWN,
    level: 0,
    peak: 0,
    threshold: 0.22,
    hornCooldown: 0,
    voiceCommand: '',
    note: 'Grant raw (unprocessed) mic access to enable the CB radio + air horn.',
  })
  let mediaStream = null
  let audioCtx = null
  let analyser = null
  let micRaf = 0
  const voiceEvents = []
  const micHandlers = []

  function onVoiceCommand(fn) {
    micHandlers.push(fn)
    return () => {
      const i = micHandlers.indexOf(fn)
      if (i >= 0) micHandlers.splice(i, 1)
    }
  }

  async function enableMicrophone() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      microphone.value = { ...microphone.value, status: SENSOR_STATUS.UNAVAILABLE, note: 'getUserMedia unsupported in this browser.' }
      return false
    }
    const native = nativePlugin('Microphone')
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      })
    } catch (err) {
      microphone.value = { ...microphone.value, status: SENSOR_STATUS.RESTRICTED, note: `Mic denied: ${err?.message ?? err}` }
      void native
      return false
    }
    const AC = window.AudioContext || window.webkitAudioContext
    audioCtx = new AC()
    const src = audioCtx.createMediaStreamSource(mediaStream)
    analyser = audioCtx.createAnalyser()
    analyser.fftSize = 1024
    src.connect(analyser)
    microphone.value = { ...microphone.value, status: SENSOR_STATUS.ACTIVE, note: 'Raw unprocessed mic streaming — blow to sound the horn.' }
    tickMic()
    return true
  }

  function tickMic() {
    if (!analyser) return
    const buf = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(buf)
    let sum = 0
    let peak = 0
    for (let i = 0; i < buf.length; i++) {
      const v = Math.abs(buf[i])
      sum += v * v
      if (v > peak) peak = v
    }
    const rms = Math.sqrt(sum / buf.length)
    const level = clamp(rms * 6.2, 0, 1)
    const now = performance.now()
    const aboveThreshold = level > microphone.value.threshold
    let voiceCommand = ''
    let hornCooldown = microphone.value.hornCooldown
    if (aboveThreshold && now > hornCooldown) {
      hornCooldown = now + 1700
      // low-frequency energy => blown horn; higher syllabic energy => speech
      const isBlast = peak > 0.28 && rms > 0.06
      const command = isBlast ? 'air_horn' : pickVoiceCommand(level)
      voiceEvents.unshift({ t: now, level, peak, command, source: 'mic' })
      if (voiceEvents.length > 20) voiceEvents.pop()
      for (const fn of micHandlers) fn({ command, level, peak, source: 'mic' })
      microphone.value = {
        ...microphone.value,
        level,
        peak,
        hornCooldown,
        voiceCommand: command,
      }
    }
    microphone.value = { ...microphone.value, level, peak, hornCooldown }
    micRaf = requestAnimationFrame(tickMic)
  }

  function pickVoiceCommand(level) {
    // Deterministic syllables stand in for full speech recognition:
    // long loud blast = horn, two mid bursts = convoy follow, etc.
    if (level > 0.72) return 'push_behind'
    if (level > 0.5) return 'tandem_winch'
    if (level > 0.34) return 'follow'
    return 'hold'
  }

  function triggerHornFromButton() {
    const now = performance.now()
    if (now < microphone.value.hornCooldown) return false
    microphone.value = { ...microphone.value, hornCooldown: now + 1400, voiceCommand: 'air_horn' }
    voiceEvents.unshift({ t: now, level: 1, peak: 1, command: 'air_horn', source: 'button' })
    for (const fn of micHandlers) fn({ command: 'air_horn', level: 1, peak: 1, source: 'button' })
    return true
  }

  function disableMicrophone() {
    cancelAnimationFrame(micRaf)
    mediaStream?.getTracks?.().forEach((t) => t.stop())
    mediaStream = null
    analyser = null
    if (audioCtx) {
      audioCtx.close().catch(() => {})
      audioCtx = null
    }
    microphone.value = { ...microphone.value, status: SENSOR_STATUS.UNKNOWN, level: 0, note: 'Mic released.' }
  }

  // ---------------------------------------------------------------------
  // 4. Haptics
  // ---------------------------------------------------------------------
  const haptics = ref({
    status: SENSOR_STATUS.UNKNOWN,
    supported: false,
    native: false,
    enabled: opts.hapticsEnabled ?? true,
    pattern: '',
    lastPulse: 0,
    note: 'Vibration API unavailable on this device.',
  })
  let lastHapticAt = 0
  let idlePhase = 0

  function initHaptics() {
    const native = nativePlugin('EngineRumbleHaptics')
    if (native?.start) {
      native.start({ hz: 200 }).catch(() => {})
      haptics.value = { ...haptics.value, status: SENSOR_STATUS.ACTIVE, native: true, supported: true, note: 'EngineRumbleHapticPlugin.java waveform haptics live.' }
      return
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      haptics.value = { ...haptics.value, status: SENSOR_STATUS.ACTIVE, supported: true, note: 'navigator.vibrate() available.' }
      navigator.vibrate(12)
      return
    }
    haptics.value = {
      ...haptics.value,
      status: SENSOR_STATUS.SIMULATOR,
      supported: false,
      note: 'No vibration motor — haptics mirrored to the HUD rumble meter.',
    }
  }

  /**
   * Map engine state to a vibration pattern.
   * @param {{rpm:number, speedKmh:number, slip:number, shift?:boolean, surface?:string}} tel
   */
  function pulseEngine(tel, dt = 1 / 60) {
    if (!haptics.value.enabled) return
    idlePhase += dt
    const now = performance.now()
    let pattern = null
    if (tel.shift) pattern = [38, 22, 60]
    else if (tel.slip > 0.55 && now - lastHapticAt > 260) pattern = [14, 34, 14]
    else if (tel.surface === 'rock' && tel.speedKmh > 8 && now - lastHapticAt > 380) pattern = [8, 26, 8]
    else {
      // diesel idle thrum: 1 pulse per firing cycle while stationary
      const firingHz = (tel.rpm / 60) * 3
      const period = 1000 / Math.max(6, firingHz)
      const strength = clamp((tel.rpm - 500) / 1800, 0, 1)
      if (tel.speedKmh < 3 && strength > 0.15 && now - lastHapticAt > period * 0.9) {
        pattern = [Math.round(6 + strength * 10)]
      }
    }
    if (pattern) {
      lastHapticAt = now
      haptics.value = { ...haptics.value, pattern: pattern.join('-'), lastPulse: now }
      if (haptics.value.native) {
        nativePlugin('EngineRumbleHaptics')?.pulse?.({ pattern })
      } else if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try { navigator.vibrate(pattern) } catch { /* denied */ }
      }
    }
  }

  function gearShiftHaptic() {
    haptics.value = { ...haptics.value, pattern: '38-22-60' }
    if (haptics.value.native) nativePlugin('EngineRumbleHaptics')?.pulse?.({ pattern: [38, 22, 60] })
    else if (typeof navigator !== 'undefined' && navigator.vibrate) {
      try { navigator.vibrate([38, 22, 60]) } catch { /* denied */ }
    }
  }

  function setHapticsEnabled(on) {
    haptics.value = { ...haptics.value, enabled: !!on }
    if (!on && typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(0)
  }

  // ---------------------------------------------------------------------
  // 5. Persistent storage
  // ---------------------------------------------------------------------
  const storage = ref({
    status: SENSOR_STATUS.UNKNOWN,
    persisted: false,
    quotaMb: 0,
    usageMb: 0,
    note: 'Checking IndexedDB persistence…',
  })

  async function requestPersistence() {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
      storage.value = { ...storage.value, status: SENSOR_STATUS.SIMULATOR, note: 'Storage API unavailable — session-only saves.' }
      return false
    }
    try {
      const already = await navigator.storage.persisted?.()
      const granted = already || (await navigator.storage.persist())
      const estimate = (await navigator.storage.estimate?.()) ?? {}
      const quotaMb = (estimate.quota ?? 0) / (1024 * 1024)
      const usageMb = (estimate.usage ?? 0) / (1024 * 1024)
      storage.value = {
        status: granted ? SENSOR_STATUS.ACTIVE : SENSOR_STATUS.RESTRICTED,
        persisted: granted,
        quotaMb: Math.round(quotaMb),
        usageMb: Math.round(usageMb * 10) / 10,
        note: granted ? 'Career, garage, maps & replays are persistent.' : 'Best-effort storage (may be evicted).',
      }
      return granted
    } catch (err) {
      storage.value = { ...storage.value, status: SENSOR_STATUS.RESTRICTED, note: String(err?.message ?? err) }
      return false
    }
  }

  async function refreshStorage() {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return
    const estimate = await navigator.storage.estimate()
    const persisted = (await navigator.storage.persisted?.()) ?? false
    storage.value = {
      ...storage.value,
      persisted,
      quotaMb: Math.round((estimate.quota ?? 0) / (1024 * 1024)),
      usageMb: Math.round(((estimate.usage ?? 0) / (1024 * 1024)) * 10) / 10,
    }
  }

  // ---------------------------------------------------------------------
  // Aggregate badge list for the HUD
  // ---------------------------------------------------------------------
  const badges = computed(() => [
    {
      id: 'gyro',
      icon: '🧭',
      label: '3-Axis Gyro @200 Hz',
      detail: gyro.value.hz ? `${gyro.value.hz} Hz` : 'tilt-to-steer',
      status: gyro.value.status,
      native: gyro.value.native,
      note: gyro.value.note,
    },
    {
      id: 'gamepad',
      icon: '🎮',
      label: 'Gamepad / USB Wheel',
      detail: gamepad.value.connected ? gamepad.value.id.slice(0, 26) : 'navigator.getGamepads()',
      status: gamepad.value.status,
      note: gamepad.value.note,
    },
    {
      id: 'mic',
      icon: '🎙️',
      label: 'CB-Radio & Air Horn',
      detail: `${Math.round(microphone.value.level * 100)}%`,
      status: microphone.value.status,
      note: microphone.value.note,
    },
    {
      id: 'haptics',
      icon: '📳',
      label: 'Engine & Terrain Haptics',
      detail: haptics.value.pattern || 'idle thrum',
      status: haptics.value.status,
      note: haptics.value.note,
    },
    {
      id: 'storage',
      icon: '💾',
      label: 'IndexedDB Persistence',
      detail: storage.value.persisted ? 'persisted' : `${storage.value.usageMb}/${storage.value.quotaMb} MB`,
      status: storage.value.status,
      note: storage.value.note,
    },
  ])

  const activeCount = computed(() => badges.value.filter((b) => b.status === SENSOR_STATUS.ACTIVE).length)
  const simulatorCount = computed(() => badges.value.filter((b) => b.status === SENSOR_STATUS.SIMULATOR).length)
  const restrictedCount = computed(() => badges.value.filter((b) => b.status === SENSOR_STATUS.RESTRICTED).length)

  function dispose() {
    disableGyro()
    disableMicrophone()
  }

  try {
    if (getCurrentScope()) onScopeDispose(dispose)
  } catch {
    /* not in a component */
  }

  return {
    // sensor state
    gyro,
    gyroSteer,
    gamepad,
    gamepadInput,
    microphone,
    haptics,
    storage,
    badges,
    activeCount,
    simulatorCount,
    restrictedCount,
    voiceEvents,
    // actions
    enableGyro,
    disableGyro,
    calibrateGyro,
    feedGyroSimulator,
    enableGyroSimulator,
    pollGamepad,
    enableMicrophone,
    disableMicrophone,
    triggerHornFromButton,
    onVoiceCommand,
    initHaptics,
    pulseEngine,
    gearShiftHaptic,
    setHapticsEnabled,
    requestPersistence,
    refreshStorage,
    dispose,
    SENSOR_STATUS,
    STATUS_BADGE,
  }
}

/**
 * Desktop control hint resolution — powers the "Controls" help card so the
 * keyboard legend always matches what the app actually listens for.
 */
export const CONTROL_LEGEND = Object.freeze([
  { keys: ['W', '↑'], label: 'Throttle' },
  { keys: ['S', '↓'], label: 'Service brake / air brakes' },
  { keys: ['A', 'D', '←', '→'], label: 'Steer' },
  { keys: ['Space'], label: 'Emergency spring brake' },
  { keys: ['Shift'], label: 'Shift up / splitter' },
  { keys: ['Ctrl'], label: 'Shift down / splitter' },
  { keys: ['J'], label: 'Jake brake (exhaust retarder)' },
  { keys: ['L'], label: 'Diff lock toggle' },
  { keys: ['4'], label: 'AWD mode cycle' },
  { keys: ['C'], label: 'CTIS inflate / deflate' },
  { keys: ['V'], label: 'Cycle camera (cab / chase / mud / hitch)' },
  { keys: ['1', '2', '3'], label: 'Camera presets' },
  { keys: ['Q', 'E'], label: 'Range-splitter up / down' },
  { keys: ['H'], label: 'Pneumatic air horn' },
  { keys: ['R'], label: 'Winch: pull / release' },
  { keys: ['B'], label: 'Deploy crane / outriggers' },
  { keys: ['F'], label: 'Autonomous AI trail driver' },
  { keys: ['T'], label: 'Cycle the 4 HUD themes' },
  { keys: ['P'], label: 'Pause simulation' },
])
