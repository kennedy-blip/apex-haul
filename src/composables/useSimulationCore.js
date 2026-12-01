/**
 * APEX-HAUL: OVERLAND — simulation core / game orchestrator
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * This is the single object every Vue component talks to. It owns:
 *
 *   • the 4,096 m² open-world terrain + 256² rut deformation field
 *   • the active rig (VehicleDynamicsEngine), the 60 Hz fixed-step clock
 *   • the WebGL2 renderer (OpenWorldRenderer) and its lifecycle
 *   • the procedural diesel audio graph
 *   • winch / crane / trailer recovery
 *   • freight economy + A* dispatch + AI wingman convoy
 *   • the world builder studio + black-box recorder + ghost replay
 *   • the IndexedDB vault, RBAC tier, sensor gatekeeper and input surface
 *   • weather / time-of-day, season, damage, careers, contracts, achievements
 *
 * Design rules that keep 60 FPS:
 *   1. Physics runs at a fixed 120 Hz substep inside a rAF accumulator, so the
 *      truck behaves identically on a 60 Hz laptop and a 144 Hz monitor.
 *   2. Nothing in the hot path allocates: telemetry, wheels and particles are
 *      pre-allocated scratch objects reused every frame.
 *   3. Every subsystem is optional and guarded: a missing WebGL2 context, a
 *      blocked microphone or a broken sensor can never stop the simulation.
 *   4. All state that matters is serialisable via `saveState()` / `loadState()`.
 */
import { reactive, ref, shallowRef } from 'vue'
import {
  clamp, saturate, lerp, smoothstep, approach, wrapAngle, G, msToKmh,
  fmtMoney, fmtDuration, mulberry32, hashString,
} from '../engines/mathCore.js'
import {
  WORLD_SIZE, WORLD_HALF, WATER_LEVEL, TERRAIN_RES, SURFACES, BIOMES,
  TRAILS, LANDMARKS, TerrainField, RutDeformationField, scatterScenery,
  nearestTrail, distanceToTrail, getSurfaceByKey,
} from '../engines/terrainField.js'
import { VEHICLES, VEHICLE_LIST, TIRE_COMPOUNDS, PAINT_SCHEMES, SNORKEL_OPTIONS, getVehicle } from '../engines/vehicleConfigs.js'
import { VehicleDynamicsEngine, purePursuitSteer } from '../engines/vehicleDynamicsEngine.js'
import { OpenWorldRenderer } from '../engines/openWorld3DRenderer.js'
import { RecoveryController, findNearbyAnchors, MAX_WINCH_RANGE_M } from '../engines/winchArticulatedTrailerEngine.js'
import { DieselAudioEngine, AUDIO_SYNTH_SPEC } from '../engines/dieselPowertrainAudioEngine.js'
import {
  DispatchController, CONTRACTS, CONTRACT_BY_ID, MATERIALS, REGIONS,
  buildNavGrid, planRoute, describeRoute, ConvoyWingman,
} from '../engines/freightEconomyConvoyEngine.js'
import {
  WorldBuilder, BlackBoxRecorder, GhostReplay, WorldBuilderStudio,
  encodeMapSeed, decodeMapSeed, seedChecksum, encodeQr, qrToSvg, BRUSHES,
} from '../engines/terrainWorldBuilderEngine.js'
import { getVault, localMirror, STORES } from '../db/indexedDbVault.js'
import { useSensorGatekeeper } from '../composables/useSensorGatekeeper.js'
import { useVehicleInput, createAiTrailDriver } from '../composables/useVehicleInput.js'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const THEMES = Object.freeze([
  {
    id: 'obsidian',
    label: 'Overland Obsidian',
    icon: '🌑',
    blurb: 'Graphite panelwork with traction-cyan telemetry. The night-haul default.',
    accent: '#00f0ff',
  },
  {
    id: 'alpine',
    label: 'Alpine Daylight Frost',
    icon: '🏔️',
    blurb: 'Glacier-white glass for snowfield daylight. Maximum contrast on whiteout.',
    accent: '#0d7fd6',
  },
  {
    id: 'cabdash',
    label: 'Nocturnal Cab Dash',
    icon: '🔴',
    blurb: '615 nm amber-red instrument lighting that preserves night vision.',
    accent: '#ff6a1a',
  },
  {
    id: 'ecoglass',
    label: 'Eco-Glass 60 FPS',
    icon: '🌿',
    blurb: 'Blur-free glass and reduced motion — locked 60 FPS on a phone battery.',
    accent: '#14f195',
  },
])

export const CAMERA_MODES = Object.freeze([
  { id: 'cab', label: 'Cab Interior', icon: '🪑', blurb: 'Dashboard gauges, wipers and A-pillar view.' },
  { id: 'chase', label: 'Orbital Chase', icon: '🎥', blurb: 'Spring-damped third-person orbit with yaw/zoom.' },
  { id: 'mudcam', label: 'Wheel & Mud Cam', icon: '🛞', blurb: 'Low nose cam watching the lugs claw through the bog.' },
  { id: 'topdown', label: 'Hitch / Winch Top-Down', icon: '🛰️', blurb: 'Overhead view for fifth-wheel coupling and winch rigging.' },
  { id: 'cinematic', label: 'Cinematic Drone', icon: '🚁', blurb: 'Lazy auto-orbiting aerial for the replay reel.' },
])

export const RANGE_MODES = Object.freeze(['LOW-', 'LOW', 'LOW+', 'AUTO', 'HIGH', 'REVERSE'])

export const WEATHER_PRESETS = Object.freeze({
  clear: { id: 'clear', label: 'Clear', icon: '☀️', rain: 0, snow: 0, storm: 0, fog: 0.00058, wind: 0.6 },
  overcast: { id: 'overcast', label: 'Overcast', icon: '☁️', rain: 0, snow: 0, storm: 0.15, fog: 0.0011, wind: 1.4 },
  rain: { id: 'rain', label: 'Driving Rain', icon: '🌧️', rain: 0.85, snow: 0, storm: 0.35, fog: 0.0017, wind: 2.2 },
  storm: { id: 'storm', label: 'Thunderstorm', icon: '⛈️', rain: 1, snow: 0, storm: 0.9, fog: 0.0024, wind: 4.1 },
  snow: { id: 'snow', label: 'Alpine Snow', icon: '🌨️', rain: 0, snow: 0.9, storm: 0.2, fog: 0.0021, wind: 2.8 },
  blizzard: { id: 'blizzard', label: 'Whiteout Blizzard', icon: '🌪️', rain: 0, snow: 1, storm: 0.8, fog: 0.0038, wind: 5.6 },
})

export const ACHIEVEMENTS = Object.freeze([
  { id: 'first_haul', label: 'First Load', icon: '📦', hint: 'Deliver your first contract.', xp: 120 },
  { id: 'gorge_rebuilt', label: 'Gorge Runner', icon: '🌉', hint: 'Rebuild the Pine Gorge bridge.', xp: 400 },
  { id: 'mud_king', label: 'Mud King', icon: '🟤', hint: 'Drive 500 m with >70 % slip.', xp: 260 },
  { id: 'winch_wizard', label: 'Winch Wizard', icon: '🪝', hint: 'Complete 10 winch recoveries.', xp: 320 },
  { id: 'jackknife_survivor', label: 'Tetris Trucker', icon: '🚛', hint: 'Recover from a >60° jackknife.', xp: 300 },
  { id: 'crane_ace', label: 'Crane Ace', icon: '🏗️', hint: 'Place 5 loads without tipping.', xp: 340 },
  { id: 'altitude', label: 'Thin Air', icon: '⛰️', hint: 'Reach Whiteout Summit.', xp: 220 },
  { id: 'mapmaker', label: 'Cartographer', icon: '🗺️', hint: 'Share a custom OVERLAND-MAP seed.', xp: 260 },
  { id: 'ghost_rider', label: 'Ghost Rider', icon: '👻', hint: 'Beat your own ghost by 5 seconds.', xp: 380 },
  { id: 'night_shift', label: 'Night Shift', icon: '🌙', hint: 'Haul 8 km after 22:00.', xp: 240 },
  { id: 'fleet_captain', label: 'Fleet Captain', icon: '🏅', hint: 'Unlock the Heavy-Haul tier.', xp: 500 },
  { id: 'superheavy', label: 'Super-Heavy Rated', icon: '🛻', hint: 'Deliver the 85 t hydro stator.', xp: 900 },
])

// ---------------------------------------------------------------------------
// Tiny reactive store factory
// ---------------------------------------------------------------------------

function createSimCore() {
  const vault = getVault()

  // ---- boot flags -------------------------------------------------------
  const ready = ref(false)
  const bootPhase = ref('booting')
  const bootMs = ref(0)
  const fatal = ref(null)

  // ---- world ------------------------------------------------------------
  const terrain = shallowRef(null)
  const rutField = shallowRef(null)
  const scenery = shallowRef(null)
  const builder = shallowRef(null)
  const studio = shallowRef(null)

  // ---- rig --------------------------------------------------------------
  const engine = shallowRef(null)
  const recovery = shallowRef(null)
  const renderer = shallowRef(null)
  const audio = shallowRef(null)
  const dispatch = shallowRef(null)
  const recorder = shallowRef(null)
  const ghost = shallowRef(null)
  const aiDriver = shallowRef(null)

  // ---- live state (reactive mirrors; updated in one batch per frame) ----
  const state = reactive({
    // clock / environment
    simTimeS: 0,
    frame: 0,
    fps: 60,
    frameMs: 16.7,
    physicsMs: 0,
    hour: 9.5,
    dayCount: 1,
    weather: 'clear',
    season: 'autumn',

    // rig identity
    vehicleId: 'kodiak',
    compound: 'allterrain',
    paint: 'forest',
    snorkel: 'roof',
    camera: 'chase',
    theme: 'obsidian',
    device: 'desktop',

    // motion
    x: 0, y: 0, z: 452,
    heading: Math.PI,
    speedKmh: 0,
    rpm: 720,
    gear: 'N',
    range: 'HIGH',
    awd: '4WD',
    diffLocked: false,
    ctisPsi: 38,
    jake: false,
    airPrimaryPsi: 122,
    airSecondaryPsi: 120,
    fuelLctis: 0,
    fuelL: 100,
    fuelPct: 82,
    fuelLph: 17,
    boostKPa: 0,
    torqueNm: 0,
    slipPct: 0,
    tractionState: 'GRIP',
    pitchDeg: 0,
    rollDeg: 0,
    articulationDeg: 0,
    jackknife: 0,
    sinkageMm: 0,
    damagePct: 0,
    odometerKm: 0,
    engineOn: true,
    hydrolocked: false,
    surface: 'grass',
    biome: 'timberland',
    waterDepth: 0,
    winchTensionKn: 0,

    // mission / career
    cash: 24800,
    xp: 1240,
    rank: 'Trail Driver',
    role: 'trail_driver',
    activeContract: null,
    contractProgress: 0,
    contractsCompleted: [],
    wingman: null,
    achievements: [],
    nearestLandmark: null,
    nearestTrailName: '',

    // systems
    paused: false,
    autopilot: false,
    headlights: true,
    lightbar: false,
    wipers: 1,
    cameraShake: 0,
    winchAttached: false,
    ghostT: 0,
    ghostPlaying: false,
    craneDeployed: false,
    recorderOn: false,
    recorderSeconds: 0,
    quality: 'high',
    audioOn: true,
    hapticsOn: true,
    fpsBudgetPct: 100,
  })

  // ---- UI-only reactive state ------------------------------------------
  const ui = reactive({
    activeView: 'viewport',
    modal: null,
    toasts: [],
    showHelp: false,
    sidebar: false,
    mobileHudCompact: false,
    inspectorTab: 'physics',
    dockOpen: true,
    lastError: null,
  })

  // ---- sensors / input --------------------------------------------------
  const sensors = useSensorGatekeeper({ engine: () => engine.value })
  const input = useVehicleInput({
    gyroSteer: sensors.gyroSteer,
    getVehicle: () => engine.value,
    onDiscrete: (action) => handleDiscrete(action),
    onHorn: () => audio.value?.playAirHorn(),
    autoDriver: (dt) => (aiDriver.value ? aiDriver.value(dt) : { throttle: 0, brake: 0, steer: 0 }),
  })

  // ---- non-reactive scratch --------------------------------------------
  let accumulator = 0
  let lastFrameTime = 0
  let rafId = 0
  let bootStart = 0
  const recentFrameMs = []
  const PHYSICS_HZ = 120
  const FIXED_DT = 1 / PHYSICS_HZ
  const MAX_SUBSTEPS = 8
  let containerEl = null
  let canvasEl = null
  let pausedBeforeHidden = false
  const telemetryHistory = []
  const MAX_TELEMETRY = 240

  // ---- helpers ----------------------------------------------------------
  function toast(message, tone = 'info', ttl = 3600) {
    const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    ui.toasts.push({ id, message, tone, at: Date.now() })
    if (ui.toasts.length > 5) ui.toasts.shift()
    if (ttl > 0) {
      setTimeout(() => {
        const i = ui.toasts.findIndex((t) => t.id === id)
        if (i >= 0) ui.toasts.splice(i, 1)
      }, ttl)
    }
    return id
  }

  function dismissToast(id) {
    const i = ui.toasts.findIndex((t) => t.id === id)
    if (i >= 0) ui.toasts.splice(i, 1)
  }

  function setTheme(themeId) {
    const theme = THEMES.find((t) => t.id === themeId) ?? THEMES[0]
    state.theme = theme.id
    if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme.id
    localMirror.set('theme', theme.id)
    return theme.id
  }

  function cycleTheme() {
    const idx = THEMES.findIndex((t) => t.id === state.theme)
    return setTheme(THEMES[(idx + 1) % THEMES.length].id)
  }

  /**
   * Boot the simulator.
   * @param {HTMLElement} host container for the WebGL canvas
   * @param {{vehicleId?:string, theme?:string, device?:string, lowPower?:boolean}} opts
   */
  async function boot(host, opts = {}) {
    bootStart = performance.now()
    bootPhase.value = 'terrain'
    try {
      containerEl = host ?? null

      // ---- 1. terrain + rut field ---------------------------------------
      const tf = new TerrainField({ res: opts.lowPower ? 320 : TERRAIN_RES })
      tf.build()
      terrain.value = tf
      const rut = new RutDeformationField(256, 320)
      rutField.value = rut
      scenery.value = scatterScenery(tf, { spacing: opts.lowPower ? 64 : 38, seed: 90210 })

      bootPhase.value = 'engines'

      // ---- 2. world builder studio --------------------------------------
      const wb = new WorldBuilder(tf, { name: 'Overland Free Roam' })
      builder.value = wb
      studio.value = new WorldBuilderStudio(tf, { builder: wb })

      // ---- 3. rig -------------------------------------------------------
      const career = await vault.loadCareer()
      const vehicleId = opts.vehicleId ?? career.unlockedVehicles?.[0] ?? 'kodiak'
      const build = await vault.loadGarageBuild(vehicleId).catch(() => null)
      const eng = new VehicleDynamicsEngine({
        terrain: tf,
        rutField: rut,
        vehicleId,
        compound: build?.compound ?? 'allterrain',
        paint: build?.paint ?? getVehicle(vehicleId).paintDefault,
        snorkel: build?.snorkel ?? (getVehicle(vehicleId).roofSnorkel ? 'roof' : 'none'),
        x: 0,
        z: 452,
        heading: Math.PI,
      })
      if (build?.ctisPsi) eng.setCtis(build.ctisPsi)
      engine.value = eng
      state.vehicleId = vehicleId
      state.compound = eng.compoundId
      state.paint = eng.paint
      state.snorkel = eng.snorkelId

      // ---- 4. recovery --------------------------------------------------
      recovery.value = new RecoveryController(eng, tf, scenery.value)

      // ---- 5. audio -----------------------------------------------------
      try {
        audio.value = new DieselAudioEngine()
      } catch {
        audio.value = null
      }

      // ---- 6. freight economy -------------------------------------------
      dispatch.value = new DispatchController(tf, {
        seed: 36,
        cash: career.cash ?? 24800,
        xp: career.xp ?? 1240,
        completed: career.completedContracts ?? [],
      })
      state.cash = dispatch.value.cash
      state.xp = dispatch.value.xp
      state.contractsCompleted = [...dispatch.value.completed]

      // ---- 7. recorder --------------------------------------------------
      recorder.value = new BlackBoxRecorder(300)
      ghost.value = new GhostReplay(recorder.value)

      // ---- 8. AI trail driver ------------------------------------------
      aiDriver.value = createAiTrailDriver(eng, tf, TRAILS)

      // ---- 9. renderer (optional: needs WebGL2) -------------------------
      bootPhase.value = 'webgl2'
      if (containerEl) {
        try {
          const canvas = document.createElement('canvas')
          canvas.className = 'world-canvas'
          canvas.setAttribute('aria-label', 'APEX-HAUL open-world 3D viewport')
          containerEl.appendChild(canvas)
          canvasEl = canvas
          const r = new OpenWorldRenderer(canvas, {
            terrain: tf,
            rutField: rut,
            quality: opts.lowPower ? 'low' : 'high',
          })
          renderer.value = r
          if (!r.status.ok) toast(`WebGL2: ${r.status.message}`, 'warn', 7000)
        } catch (err) {
          renderer.value = null
          toast(`3D viewport unavailable — telemetry-only mode (${err.message})`, 'warn', 8000)
        }
      }

      // ---- 10. restore session -----------------------------------------
      const savedTheme = opts.theme ?? localMirror.get('theme', 'obsidian')
      setTheme(savedTheme)
      state.role = localMirror.get('role', career.role ?? 'trail_driver')
      document.body.dataset.device = opts.device ?? 'desktop'
      state.device = opts.device ?? 'desktop'
      if (career.contractsHauled) {
        state.achievements = localMirror.get('achievements', [])
      }

      // ---- 11. go -------------------------------------------------------
      bootMs.value = Math.round(performance.now() - bootStart)
      bootPhase.value = 'ready'
      ready.value = true
      startLoop()
      toast(`Cockpit online — ${Math.round(bootMs.value)} ms terrain bake`, 'ok')
      return { ok: true, bootMs: bootMs.value, vehicle: vehicleId, renderer: !!renderer.value }
    } catch (err) {
      fatal.value = { message: String(err?.message ?? err), stack: String(err?.stack ?? '') }
      bootPhase.value = 'failed'
      return { ok: false, error: fatal.value.message }
    }
  }

  // -----------------------------------------------------------------------
  // Simulation loop
  // -----------------------------------------------------------------------

  function startLoop() {
    if (rafId) return
    lastFrameTime = performance.now()
    const tick = (now) => {
      rafId = requestAnimationFrame(tick)
      const rawDt = (now - lastFrameTime) / 1000
      lastFrameTime = now
      // Guard against tab-restore frame spikes.
      const dt = clamp(rawDt, 0, 1 / 20)
      stepFrame(dt)
    }
    rafId = requestAnimationFrame(tick)
  }

  function stopLoop() {
    if (rafId) cancelAnimationFrame(rafId)
    rafId = 0
  }

  /**
   * One animation frame: fixed-step physics, then render, then HUD sync.
   * @param {number} dt wall-clock delta (already clamped)
   */
  function stepFrame(dt) {
    const eng = engine.value
    if (!eng || !ready.value) return
    const frameStart = performance.now()

    // ---- input -----------------------------------------------------------
    const control = input.sample(dt)
    eng.jakeBrake = control.jake
    if (state.paused) {
      syncHud(eng, dt)
      renderIfPossible(dt)
      return
    }

    // ---- fixed-step physics ---------------------------------------------
    if (control.active || Math.abs(eng.vx) > 0.02 || state.autopilot) {
      accumulator += dt
      let steps = 0
      while (accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
        eng.step(FIXED_DT, {
          throttle: control.throttle,
          brake: control.brake,
          steer: control.steer,
          jake: control.jake,
          range: control.range,
        })
        accumulator -= FIXED_DT
        steps++
      }
      if (steps >= MAX_SUBSTEPS) accumulator = 0
    } else {
      accumulator = 0
      eng.updateTelemetry?.()
    }

    // ---- subsystems ------------------------------------------------------
    recovery.value?.update(dt)
    dispatch.value?.updateWingman(dt, eng)
    recorder.value?.capture(eng, dt)
    ghost.value?.update(dt)
    audio.value?.update(eng, { muted: !state.audioOn })
    rutField.value?.decay?.(dt, state.theme === 'ecoglass' ? 0.008 : 0.006)
    sensors.pollGamepad?.()
    sensors.pulseEngine?.(eng)

    // ---- world mutations from contracts ---------------------------------
    if (dispatch.value?.active) {
      dispatch.value.progress(eng.x, eng.z)
      state.contractProgress = dispatch.value.active.progressPct
      checkContractArrival(eng)
    }

    // ---- achievements / stats -------------------------------------------
    updateProgression(eng, dt)

    // ---- camera / environment -------------------------------------------
    state.simTimeS += dt
    state.frame++
    const hourAdvance = state.simTimeS * (1 / 60) // 1 real second = 1 sim minute
    state.hour = (9.5 + hourAdvance / 60) % 24
    renderer.value?.setTimeOfDay?.(state.hour)

    // ---- render ----------------------------------------------------------
    renderIfPossible(dt)

    // ---- HUD sync (one reactive batch per frame) -------------------------
    syncHud(eng, dt)

    const spent = performance.now() - frameStart
    recentFrameMs.push(spent)
    if (recentFrameMs.length > 60) recentFrameMs.shift()
    const avg = recentFrameMs.reduce((a, b) => a + b, 0) / recentFrameMs.length
    state.frameMs = Math.round(avg * 100) / 100
    state.fps = Math.round(1000 / Math.max(1, avg))
  }

  function renderIfPossible(dt) {
    const r = renderer.value
    const eng = engine.value
    if (!r || !eng || !r.status?.ok) return
    try {
      r.render(dt, eng, {
        hour: state.hour,
        weather: WEATHER_PRESETS[state.weather] ?? WEATHER_PRESETS.clear,
        headlights: state.headlights,
        lightbar: state.lightbar,
        wipers: state.wipers,
        day: state.dayCount,
        ghost: ghost.value?.sample?.() ?? null,
        ghostPlaying: state.ghostPlaying,
        recorderSeconds: state.recorderSeconds,
      })
    } catch (err) {
      // A lost context or a bad uniform must never kill the loop.
      ui.lastError = String(err?.message ?? err)
      renderer.value = null
      toast('3D renderer stopped — switching to telemetry-only mode.', 'danger', 9000)
    }
  }

  function syncHud(eng, dt) {
    const t = eng.telemetry
    state.speedKmh = t.speedKmh
    state.rpm = Math.round(t.rpm)
    state.gear = t.gear
    state.range = t.range
    state.awd = t.awd
    state.diffLocked = t.diffLocked
    state.ctisPsi = Math.round(t.ctisPsi)
    state.jake = t.jake
    state.airPrimaryPsi = Math.round(t.airPrimaryPsi)
    state.airSecondaryPsi = Math.round(t.airSecondaryPsi)
    state.fuelL = Math.round(t.fuelL)
    state.fuelPct = Math.round(t.fuelPct)
    state.fuelLph = Math.round((t.fuelBurnLph ?? 0) * 10) / 10
    state.boostKPa = Math.round(t.boostKPa)
    state.torqueNm = Math.round(t.torqueNm ?? 0)
    state.slipPct = Math.round(t.slipPct)
    state.tractionState = t.tractionState ?? 'GRIP'
    state.pitchDeg = Math.round(t.pitchDeg * 10) / 10
    state.rollDeg = Math.round(t.rollDeg * 10) / 10
    state.articulationDeg = Math.round((t.articulationDeg ?? 0) * 10) / 10
    state.jackknife = t.jackknife ? 1 : 0
    state.sinkageMm = Math.round(t.sinkageMm ?? 0)
    state.damagePct = Math.round(t.damagePct ?? 0)
    state.odometerKm = Math.round((t.odometerKm ?? 0) * 10) / 10
    state.engineOn = t.engineOn
    state.hydrolocked = t.hydrolocked
    state.surface = t.surface
    state.biome = t.biome
    state.waterDepth = Math.round((t.waterDepth ?? 0) * 100) / 100
    state.winchTensionKn = Math.round(((eng.winchTensionN ?? 0) / 1000) * 10) / 10
    state.x = Math.round(eng.x * 10) / 10
    state.y = Math.round(eng.y * 10) / 10
    state.z = Math.round(eng.z * 10) / 10
    state.heading = eng.heading
    state.paused = state.paused
    state.recorderOn = recorder.value?.recording ?? false
    state.recorderSeconds = recorder.value?.durationS ?? 0
    state.autopilot = input.assisting.value
    state.winchAttached = !!recovery.value?.winch?.attached
    state.craneDeployed = !!recovery.value?.crane?.deployed
    state.ghostT = ghost.value?.t ?? 0
    state.ghostPlaying = !!ghost.value?.playing
    state.headlights = eng.headlightsOn !== false
    state.lightbar = !!eng.lightbarOn
    // Wipers track the weather: 4 speeds in the storm, parked when clear.
    const wx = WEATHER_PRESETS[state.weather] ?? WEATHER_PRESETS.clear
    const wiperTarget = wx.rain > 0.6 ? 4 : wx.rain > 0.2 ? 2 : wx.snow > 0.4 ? 3 : 0
    state.wipers = approach(state.wipers ?? 0, wiperTarget, dt * 2)
    // Camera shake follows the terrain: ruts, bumps and impacts.
    const rough = (1 - (engine.value?.lastSurfaceMu ?? 0.7)) * 0.4 + (t.slipPct ?? 0) / 220 + Math.abs(t.pitchDeg ?? 0) / 90
    state.cameraShake = clamp(rough * clamp(Math.abs(eng.vx) / 12, 0, 1), 0, 1)
    if (renderer.value?.kickShake && state.cameraShake > 0.42) renderer.value.kickShake(state.cameraShake * 0.05)

    const wm = dispatch.value?.wingman?.snapshot?.()
    if (wm) state.wingman = wm
    const near = nearestLandmark(eng.x, eng.z)
    state.nearestLandmark = near
    state.nearestTrailName = nearestTrail(eng.x, eng.z).trail?.name ?? ''

    // rolling telemetry history for the strip chart / oscilloscope
    telemetryHistory.push({ t: state.simTimeS, slip: t.slipPct, speed: t.speedKmh, boost: t.boostKPa, fuel: t.fuelPct })
    if (telemetryHistory.length > MAX_TELEMETRY) telemetryHistory.shift()
  }

  function nearestLandmark(x, z) {
    let best = null
    let bestD = Infinity
    for (const lm of LANDMARKS) {
      const d = Math.hypot(lm.x - x, lm.z - z)
      if (d < bestD) {
        bestD = d
        best = { ...lm, distance: Math.round(d) }
      }
    }
    return best
  }

  function checkContractArrival(eng) {
    const d = dispatch.value
    if (!d?.active) return
    const to = LANDMARKS.find((l) => l.id === d.active.to)
    if (!to) return
    const dist = Math.hypot(to.x - eng.x, to.z - eng.z)
    if (dist > 42) return
    // Damage penalty scales with how badly the load was shaken.
    d.active.cargoDamagePct = Math.min(60, d.active.cargoDamagePct + eng.damagePct * 0.1)
    const res = d.arrive(eng.x, eng.z)
    if (!res.ok) return
    state.cash = d.cash
    state.xp = d.xp
    state.contractsCompleted = [...d.completed]
    if (res.unlocked) {
      terrain.value.repairLandmark?.(res.unlocked)
      terrain.value.rebuildMesh?.()
      renderer.value?.rebuildTerrainMesh?.()
      builder.value.dirty = true
      toast(`🌉 ${res.reward}`, 'ok', 6000)
      unlockAchievement('gorge_rebuilt')
    }
    toast(`Contract delivered — ${fmtMoney(res.payout)} paid (${res.xp} XP)`, 'ok', 6000)
    unlockAchievement('first_haul')
    vault.saveCareer({
      cash: d.cash,
      xp: d.xp,
      completedContracts: [...d.completed],
      contractsHauled: (d.stats.contractsCompleted ?? 0),
      cargoDeliveredT: Math.round(d.stats.cargoDeliveredT ?? 0),
      odometerKm: Math.round((state.odometerKm ?? 0) * 10) / 10,
    }).catch(() => {})
    audio.value?.playPayout()
    state.activeContract = null
  }

  function unlockAchievement(id) {
    const a = ACHIEVEMENTS.find((x) => x.id === id)
    if (!a || state.achievements.includes(id)) return false
    state.achievements.push(id)
    state.xp += a.xp
    localMirror.set('achievements', state.achievements)
    toast(`${a.icon} Achievement — ${a.label} (+${a.xp} XP)`, 'ok', 5000)
    return true
  }

  let progressionTimer = 0
  function updateProgression(eng, dt) {
    progressionTimer += dt
    if (progressionTimer < 1) return
    progressionTimer = 0
    if (state.slipPct > 70) {
      state._mudMetres = (state._mudMetres ?? 0) + Math.abs(eng.vx) * 1
      if (state._mudMetres > 500) unlockAchievement('mud_king')
    }
    if (state.jackknife && Math.abs(state.articulationDeg) > 60) state._jackFlag = true
    if (state._jackFlag && Math.abs(state.articulationDeg) < 20) {
      unlockAchievement('jackknife_survivor')
      state._jackFlag = false
    }
    if (state.xp > 4000 && state.role === 'trail_driver') unlockAchievement('fleet_captain')
    const summit = LANDMARKS.find((l) => l.id === 'summit')
    if (summit && Math.hypot(eng.x - summit.x, eng.z - summit.z) < 120) unlockAchievement('altitude')
    if (state.hour > 22 || state.hour < 5) {
      state._nightKm = (state._nightKm ?? 0) + (Math.abs(eng.vx) / 1000)
      if (state._nightKm > 8) unlockAchievement('night_shift')
    }
  }

  // -----------------------------------------------------------------------
  // Commands
  // -----------------------------------------------------------------------

  function handleDiscrete(action) {
    const eng = engine.value
    if (!eng) return
    switch (action) {
      case 'jake':
        eng.jakeBrake = !eng.jakeBrake
        toast(`Jake brake ${eng.jakeBrake ? 'engaged' : 'released'}`, 'info', 1600)
        break
      case 'diff':
        eng.toggleDiffLock()
        toast(`Diff lock ${eng.diffLocked ? 'LOCKED' : 'open'}`, eng.diffLocked ? 'ok' : 'info', 1600)
        break
      case 'awd':
        eng.toggleAwD()
        toast(`Drivetrain ${eng.spec.awdModes[eng.awdModeIndex]}`, 'ok', 1600)
        break
      case 'ctis':
        cycleCtis()
        break
      case 'camera':
        cycleCamera()
        break
      case 'camera1':
        setCamera('cab')
        break
      case 'camera2':
        setCamera('chase')
        break
      case 'camera3':
        setCamera('mudcam')
        break
      case 'rangeUp':
        cycleRange(1)
        break
      case 'rangeDown':
        cycleRange(-1)
        break
      case 'shiftUp':
        eng.shiftUp()
        audio.value?.playGearClunk()
        break
      case 'shiftDown':
        eng.shiftDown()
        audio.value?.playGearClunk()
        break
      case 'winch':
        toggleWinch()
        break
      case 'crane':
        toggleCrane()
        break
      case 'autopilot':
        toggleAutopilot()
        break
      case 'pause':
        togglePause()
        break
      case 'theme':
        const next = cycleTheme()
        toast(`Theme — ${THEMES.find((t) => t.id === next).label}`, 'info', 1800)
        break
      case 'garage':
        ui.modal = 'garage'
        break
      default:
        break
    }
  }

  function cycleCtis() {
    const eng = engine.value
    if (!eng) return
    const min = eng.spec.tires.minPsi
    const max = eng.spec.tires.maxPsi
    const steps = [max, 45, 30, 22, 15].filter((p) => p >= min && p <= max)
    const idx = steps.findIndex((p) => Math.abs(p - eng.ctisPsi) < 1)
    const next = steps[(idx + 1) % steps.length]
    eng.setCtis(next)
    toast(`CTIS ${next} PSI — contact patch ${(eng.ctisPsi <= 20 ? '+65' : 'nominal')}`, 'info', 1800)
    audio.value?.playAirHiss(0.5)
  }

  function setCtis(psi) {
    engine.value?.setCtis(clamp(psi, engine.value?.spec.tires.minPsi ?? 9, engine.value?.spec.tires.maxPsi ?? 120))
  }

  function setCamera(mode) {
    if (!CAMERA_MODES.some((c) => c.id === mode)) return null
    state.camera = mode
    renderer.value?.setCameraMode?.(mode)
    return mode
  }

  function cycleCamera() {
    const idx = CAMERA_MODES.findIndex((c) => c.id === state.camera)
    return setCamera(CAMERA_MODES[(idx + 1) % CAMERA_MODES.length].id)
  }

  function setWeather(id) {
    if (!WEATHER_PRESETS[id]) return null
    state.weather = id
    const preset = WEATHER_PRESETS[id]
    renderer.value?.setWeather?.({ rain: preset.rain, snow: preset.snow, storm: preset.storm })
    return id
  }

  function setHour(hour) {
    state.hour = clamp(hour, 0, 23.99)
    renderer.value?.setTimeOfDay?.(state.hour)
    return state.hour
  }

  function cycleRange(dir = 1) {
    const eng = engine.value
    if (!eng) return null
    const idx = RANGE_MODES.indexOf(eng.rangeMode)
    const next = RANGE_MODES[clamp(idx + dir, 0, RANGE_MODES.length - 1)]
    eng.setRange(next)
    toast(`Range ${next}`, 'info', 1400)
    return next
  }

  function setRange(mode) {
    const eng = engine.value
    if (!eng || !RANGE_MODES.includes(mode)) return null
    eng.setRange(mode)
    return mode
  }

  function togglePause() {
    state.paused = !state.paused
    return state.paused
  }

  function toggleAutopilot() {
    const on = input.toggleAssist()
    state.autopilot = on
    toast(on ? '🤖 AI Trail Driver engaged — throttle, brakes and line are autonomous.' : 'Manual control restored.', on ? 'ok' : 'info', 2400)
    return on
  }

  function toggleHeadlights() {
    const eng = engine.value
    if (!eng) return false
    eng.headlightsOn = eng.headlightsOn === false
    state.headlights = eng.headlightsOn
    renderer.value?.setHeadlights?.(state.headlights)
    return state.headlights
  }

  function toggleLightbar() {
    const eng = engine.value
    if (!eng) return false
    eng.lightbarOn = !eng.lightbarOn
    state.lightbar = eng.lightbarOn
    return state.lightbar
  }

  function toggleWinch() {
    const rec = recovery.value
    if (!rec) return
    if (rec.winch.attached) {
      if (rec.winch.motorDir === 0) {
        rec.winch.setMotor(-1)
        audio.value?.startWinchMotor()
        toast('Winch spooling in — 35 m line, 3 snatch blocks max.', 'info', 2200)
      } else {
        rec.winch.setMotor(0)
        audio.value?.stopWinchMotor()
        toast('Winch holding tension.', 'info', 1600)
      }
      return
    }
    const anchors = rec.scanAnchors(true)
    if (anchors.length === 0) {
      toast('No anchor within 35 m — get closer to a tree, stump or boulder.', 'warn', 2600)
      return
    }
    const best = anchors[0]
    if (rec.attach(best.id)) {
      toast(`Line anchored to ${best.label} (${best.distance.toFixed(0)} m, ${best.strengthKn} kN).`, 'ok', 2600)
      audio.value?.startWinchMotor()
    } else {
      toast('Anchor out of range.', 'warn', 2200)
    }
  }

  function toggleCrane() {
    const rec = recovery.value
    if (!rec) return
    if (!rec.crane.available) {
      toast('This rig has no knuckle-boom crane — try the Titan 6×6.', 'warn', 2600)
      return
    }
    if (rec.crane.deployed) {
      rec.crane.retract()
      toast('Crane stowed, outriggers retracted.', 'info', 2000)
    } else {
      rec.crane.deployOutriggers(true)
      toast('Four outriggers down — ZMP polygon live.', 'ok', 2200)
      audio.value?.playAirHiss(0.8)
    }
  }

  function selectAnchor(anchorId) {
    return recovery.value?.attach(anchorId) ?? false
  }

  function addSnatchBlock(x, z) {
    return recovery.value?.winch.addSnatchBlock(x, z) ?? false
  }

  function toggleEngineAssist() {
    return recovery.value?.winch.toggleEngineAssist() ?? false
  }

  function toggleJake() {
    const eng = engine.value
    if (!eng) return
    eng.jakeBrake = !eng.jakeBrake
    return eng.jakeBrake
  }

  function toggleDiff() {
    const eng = engine.value
    if (!eng) return
    eng.toggleDiffLock()
    return eng.diffLocked
  }

  function toggleAwd() {
    const eng = engine.value
    if (!eng) return
    eng.toggleAwD()
    return eng.spec.awdModes[eng.awdModeIndex]
  }

  // -----------------------------------------------------------------------
  // Vehicle switching / garage
  // -----------------------------------------------------------------------

  async function switchVehicle(vehicleId, overrides = {}) {
    if (!VEHICLES[vehicleId]) return { ok: false, reason: 'Unknown vehicle' }
    const tf = terrain.value
    const eng = engine.value
    if (!tf || !eng) return { ok: false, reason: 'Not booted' }
    const build = overrides.build ?? (await vault.loadGarageBuild(vehicleId).catch(() => null))
    const next = new VehicleDynamicsEngine({
      terrain: tf,
      rutField: rutField.value,
      vehicleId,
      compound: overrides.compound ?? build?.compound ?? VEHICLES[vehicleId].tires.compound,
      paint: overrides.paint ?? build?.paint ?? VEHICLES[vehicleId].paintDefault,
      snorkel: overrides.snorkel ?? build?.snorkel ?? (VEHICLES[vehicleId].roofSnorkel ? 'roof' : 'none'),
      x: eng.x,
      z: eng.z,
      heading: eng.heading,
    })
    next.vx = eng.vx
    next.vy = eng.vy
    next.fuelL = VEHICLES[vehicleId].fuelTankL * 0.82
    engine.value = next
    state.vehicleId = vehicleId
    state.compound = next.compoundId
    state.paint = next.paint
    state.snorkel = next.snorkelId
    recovery.value = new RecoveryController(next, tf, scenery.value)
    recovery.value.scanAnchors(true)
    aiDriver.value = createAiTrailDriver(next, tf, TRAILS)
    renderer.value?.buildVehicle?.(next)
    toast(`Rig swapped — ${VEHICLES[vehicleId].name}`, 'ok', 2600)
    audio.value?.playGearClunk()
    return { ok: true, vehicleId }
  }

  async function applyBuild(vehicleId, build) {
    const record = {
      id: `build-${vehicleId}`,
      vehicleId,
      compound: build.compound,
      ctisPsi: build.ctisPsi,
      paint: build.paint,
      snorkel: build.snorkel,
      tune: build.tune ?? 'stock',
      turboKPa: build.turboKPa,
      suspension: build.suspension,
      updatedAt: new Date().toISOString(),
    }
    await vault.saveGarageBuild(record)
    if (vehicleId === state.vehicleId) {
      const eng = engine.value
      if (eng) {
        eng.compoundId = build.compound ?? eng.compoundId
        eng.paint = build.paint ?? eng.paint
        eng.snorkelId = build.snorkel ?? eng.snorkelId
        if (build.ctisPsi) eng.setCtis(build.ctisPsi)
        state.compound = eng.compoundId
        state.paint = eng.paint
        state.snorkel = eng.snorkelId
        renderer.value?.buildVehicle?.(eng)
      }
    }
    toast('Garage build saved to the vault.', 'ok', 2200)
    return record
  }

  // -----------------------------------------------------------------------
  // Contracts / dispatch
  // -----------------------------------------------------------------------

  function quoteContract(contractId) {
    const c = CONTRACT_BY_ID[contractId]
    if (!c || !dispatch.value) return null
    return dispatch.value.economy.quote(c, engine.value?.spec ?? null)
  }

  function planContractRoute(contractId) {
    const c = CONTRACT_BY_ID[contractId]
    if (!c || !dispatch.value) return null
    return dispatch.value.planFor(c)
  }

  function acceptContract(contractId) {
    const d = dispatch.value
    const eng = engine.value
    if (!d || !eng) return { ok: false, reason: 'Not booted' }
    const res = d.accept(contractId, state.role, state.vehicleId)
    if (!res.ok) {
      toast(`Cannot accept — ${res.reason}`, 'warn', 3400)
      return res
    }
    state.activeContract = { ...res.contract }
    state.contractProgress = 0
    toast(`Contract accepted — ${res.contract.title}. Route ${Math.round(res.route?.distanceKm ?? 0)} km.`, 'ok', 4000)
    // Contracts are convoy work: spawn the wingman and open the radio.
    const wm = d.spawnWingman(eng, 'titan')
    wm.issueCommand('follow')
    audio.value?.playCbChirp()
    return res
  }

  function abandonContract() {
    const d = dispatch.value
    if (!d?.active) return false
    d.active = null
    d.route = null
    state.activeContract = null
    state.contractProgress = 0
    toast('Contract abandoned — no payout.', 'warn', 2600)
    return true
  }

  function wingmanCommand(cmdId, src = 'ui-button') {
    const wm = dispatch.value?.wingman
    if (!wm) return false
    const ok = wm.issueCommand(cmdId, src)
    if (ok) {
      audio.value?.playCbChirp()
      const cmd = wm.radioLog[0]
      toast(`CB-radio → wingman: “${cmd.label}”`, 'info', 2400)
    }
    return ok
  }

  async function refuel() {
    const eng = engine.value
    if (!eng) return false
    const cost = Math.round(eng.spec.fuelTankL * 1.45)
    if (dispatch.value && dispatch.value.cash >= cost) {
      dispatch.value.cash -= cost
      state.cash = dispatch.value.cash
      await vault.saveCareer({ cash: state.cash })
    }
    eng.fuelL = eng.spec.fuelTankL
    eng.hydrolocked = false
    eng.stallReason = ''
    if (!eng.engineOn) eng.startEngine()
    toast(`Refuelled ${eng.spec.fuelTankL} L for ${fmtMoney(cost)}.`, 'ok', 2600)
    audio.value?.playAirHiss(0.6)
    return true
  }

  async function repairVehicle() {
    const eng = engine.value
    if (!eng) return false
    const cost = Math.round(eng.damagePct * 380)
    if (dispatch.value && dispatch.value.cash >= cost) {
      dispatch.value.cash -= cost
      state.cash = dispatch.value.cash
      await vault.saveCareer({ cash: state.cash })
    }
    eng.damagePct = 0
    toast(`Damage repaired for ${fmtMoney(cost)}.`, 'ok', 2600)
    return true
  }

  // -----------------------------------------------------------------------
  // World builder / replay
  // -----------------------------------------------------------------------

  function stampTerrain(x, z, opts) {
    const b = builder.value
    if (!b) return null
    const res = b.stamp(x, z, opts)
    terrain.value.version++
    renderer.value?.rebuildTerrainMesh?.()
    return res
  }

  function undoStamp() {
    const b = builder.value
    if (!b) return false
    const ok = b.undo()
    if (ok) renderer.value?.rebuildTerrainMesh?.()
    return ok
  }

  function exportMapCode() {
    const b = builder.value
    if (!b) return null
    try {
      return encodeMapSeed(b.seed())
    } catch {
      return null
    }
  }

  function importMapCode(code) {
    const b = builder.value
    if (!b) return { ok: false }
    try {
      const decoded = decodeMapSeed(code)
      if (!decoded) return { ok: false, reason: 'Bad seed' }
      b.loadSeed(decoded)
      terrain.value.version++
      renderer.value?.rebuildTerrainMesh?.()
      toast(`Map loaded — “${decoded.name ?? 'Custom'}”.`, 'ok', 2600)
      return { ok: true, seed: decoded }
    } catch (err) {
      return { ok: false, reason: String(err?.message ?? err) }
    }
  }

  /** Inline SVG markup for the current map seed (never throws, may be a placeholder). */
  function mapQrSvg() {
    const code = exportMapCode()
    if (!code) return ''
    return qrToSvg(code, { scale: 4, margin: 3 }).svg
  }

  /** QR metadata (version, module count, byte length, success flag). */
  function mapQrMeta() {
    const code = exportMapCode()
    if (!code) return null
    const { svg, ...meta } = qrToSvg(code, { scale: 4, margin: 3 })
    void svg
    return meta
  }

  async function saveMapToVault(name) {
    const b = builder.value
    if (!b) return null
    return vault.saveMap({
      name: name ?? b.name,
      stamps: b.stampCount,
      seedCode: exportMapCode(),
      obstacles: b.obstacles.length,
      checkpoints: b.checkpoints.length,
      createdAt: new Date().toISOString(),
    })
  }

  function startRecording(name) {
    recorder.value?.start(name ?? 'Free Roam')
    state.recorderOn = true
    toast('⏺ Black-box recording at 60 Hz.', 'ok', 2000)
  }

  function stopRecording() {
    const summary = recorder.value?.stop()
    state.recorderOn = false
    if (summary) {
      vault.saveReplay({
        name: summary.name,
        contractId: state.activeContract?.id ?? null,
        frames: recorder.value?.export().frames ?? [],
        peakSpeedKmh: summary.peakSpeedKmh,
        durationS: summary.durationS,
      }).catch(() => {})
      toast(`Recording saved — ${summary.frames} frames / ${fmtDuration(summary.durationS)}.`, 'ok', 3200)
    }
    return summary
  }

  function playGhost() {
    ghost.value?.play()
    return true
  }

  function pauseGhost() {
    ghost.value?.pause()
    return true
  }

  function seekGhost(t) {
    ghost.value?.seek(t)
    return t
  }

  // -----------------------------------------------------------------------
  // Persistence / export
  // -----------------------------------------------------------------------

  async function exportDossier() {
    const dossier = await vault.exportDossier()
    return { ...dossier, live: { ...toJSON() } }
  }

  async function exportDossierReport() {
    return vault.exportReport()
  }

  async function saveCareerNow() {
    return vault.saveCareer({
      cash: dispatch.value?.cash ?? state.cash,
      xp: dispatch.value?.xp ?? state.xp,
      completedContracts: [...(dispatch.value?.completed ?? [])],
      role: state.role,
      odometerKm: state.odometerKm,
      contractsHauled: dispatch.value?.stats.contractsCompleted ?? 0,
      settings: {
        theme: state.theme,
        quality: state.quality,
        audio: state.audioOn,
        haptics: state.hapticsOn,
        steerMode: input.steerMode.value,
        weather: state.weather,
      },
    })
  }

  function toJSON() {
    return {
      build: '1.0.0-build.36',
      vehicleId: state.vehicleId,
      pose: { x: state.x, y: state.y, z: state.z, heading: state.heading },
      speedKmh: state.speedKmh,
      gear: state.gear,
      range: state.range,
      cash: state.cash,
      xp: state.xp,
      role: state.role,
      hour: Math.round(state.hour * 100) / 100,
      weather: state.weather,
      theme: state.theme,
      fps: state.fps,
      frameMs: state.frameMs,
      achievements: [...state.achievements],
      activeContract: state.activeContract?.id ?? null,
    }
  }

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------

  function setDevice(device) {
    state.device = device === 'mobile' ? 'mobile' : 'desktop'
    if (typeof document !== 'undefined') document.body.dataset.device = state.device
    return state.device
  }

  function setQuality(quality) {
    if (!['low', 'medium', 'high'].includes(quality)) return state.quality
    state.quality = quality
    renderer.value?.setQuality?.(quality)
    return quality
  }

  function resize() {
    renderer.value?.resize?.()
  }

  function setAudioOn(on) {
    state.audioOn = !!on
    audio.value?.setMuted?.(!state.audioOn)
    return state.audioOn
  }

  function setHaptics(on) {
    state.hapticsOn = !!on
    sensors.setHapticsEnabled?.(state.hapticsOn)
    return state.hapticsOn
  }

  function onVisibilityChange() {
    if (typeof document === 'undefined') return
    if (document.hidden) {
      pausedBeforeHidden = state.paused
      state.paused = true
    } else if (!pausedBeforeHidden) {
      state.paused = false
    }
    lastFrameTime = performance.now()
    accumulator = 0
  }

  function dispose() {
    stopLoop()
    renderer.value?.dispose?.()
    audio.value?.dispose?.()
    input.dispose?.()
    sensors.dispose?.()
    renderer.value = null
    if (canvasEl?.parentNode) canvasEl.parentNode.removeChild(canvasEl)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('resize', resize)
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('resize', resize)
  }

  return {
    // refs
    ready,
    bootPhase,
    bootMs,
    fatal,
    terrain,
    rutField,
    scenery,
    builder,
    studio,
    engine,
    recovery,
    renderer,
    audio,
    dispatch,
    recorder,
    ghost,
    aiDriver,
    sensors,
    input,
    vault,
    // reactive state
    state,
    ui,
    telemetryHistory,
    // lifecycle
    boot,
    dispose,
    // commands
    toast,
    dismissToast,
    setTheme,
    cycleTheme,
    setCamera,
    cycleCamera,
    setWeather,
    setHour,
    cycleRange,
    setRange,
    setCtis,
    togglePause,
    toggleAutopilot,
    toggleWinch,
    toggleCrane,
    selectAnchor,
    addSnatchBlock,
    toggleEngineAssist,
    toggleJake,
    toggleDiff,
    toggleHeadlights,
    toggleLightbar,
    toggleAwd,
    handleDiscrete,
    switchVehicle,
    applyBuild,
    quoteContract,
    planContractRoute,
    acceptContract,
    abandonContract,
    wingmanCommand,
    refuel,
    repairVehicle,
    stampTerrain,
    undoStamp,
    exportMapCode,
    importMapCode,
    mapQrSvg,
    mapQrMeta,
    saveMapToVault,
    startRecording,
    stopRecording,
    playGhost,
    pauseGhost,
    seekGhost,
    exportDossier,
    exportDossierReport,
    saveCareerNow,
    toJSON,
    setDevice,
    setQuality,
    setAudioOn,
    setHaptics,
    resize,
    unlockAchievement,
    nearestLandmark,
    // constants
    THEMES,
    CAMERA_MODES,
    RANGE_MODES,
    WEATHER_PRESETS,
    ACHIEVEMENTS,
    MAX_WINCH_RANGE_M,
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let core = null

/** Get (or lazily create) the singleton simulation core. */
export function useSimulationCore() {
  if (!core) core = createSimCore()
  return core
}

export function resetSimulationCore() {
  core?.dispose?.()
  core = null
}

export { createSimCore }
export default useSimulationCore
