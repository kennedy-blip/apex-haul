<script setup>
/**
 * APEX-HAUL: OVERLAND — OpenWorldDrivingViewport
 * The 60 FPS WebGL2 stage plus the desktop driving HUD that floats over it.
 *
 * HUD instruments (all spring-smoothed, all fed from core.state):
 *   • speedometer arc + needle + gear/range/splitter annunciator
 *   • tachometer arc with redline, boost gauge, air-brake dual needles
 *   • inclinometer ball (pitch/roll), articulation/jackknife radial
 *   • fuel + DEF + range-to-empty, CTIS + AWD + diff-lock chips
 *   • jake-brake / spring-brake / hydrolock / wet-stack annunciators
 *   • camera selector, time-of-day + weather scrubbers
 *   • compass tape, trail name, nearest landmark and contract banner
 *   • mobile rotary steering wheel + pedals when the device is a handset
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useSpring, useSpring2D, useSpring2D as _s2, SPRING_PRESETS, useAnimationFrame } from '../composables/useSpringPhysics.js'
import { clamp, fmtDuration, msToKmh } from '../engines/mathCore.js'
import { CAMERA_MODES, WEATHER_PRESETS } from '../composables/useSimulationCore.js'

const props = defineProps({
  core: { type: Object, required: true },
  mobileFrame: { type: Boolean, default: false },
})
const emit = defineEmits(['open-panel', 'open-modal'])

const { state, ui } = props.core
const stageHost = ref(null)
// Exposed so the core can append its WebGL2 canvas into this exact element.
defineExpose({ stageHost })

/* ------------------------------------------------------------------ springs */

const speedSpring = useSpring(state.speedKmh, SPRING_PRESETS.needle)
const rpmSpring = useSpring(state.rpm, SPRING_PRESETS.needle)
const boostSpring = useSpring(state.boostKPa, SPRING_PRESETS.needle)
const airSpring = useSpring(state.airPrimaryPsi, SPRING_PRESETS.needle)
const fuelSpring = useSpring(state.fuelPct, SPRING_PRESETS.seat)
const inclino = useSpring2D({ x: 0, y: 0 }, SPRING_PRESETS.inclinometer)
const jackSpring = useSpring(0, SPRING_PRESETS.seat)
const slipSpring = useSpring(0, SPRING_PRESETS.wheel)
const wheelAngle = useSpring(0, SPRING_PRESETS.wheel)

const tickHandle = useAnimationFrame((dt) => {
  speedSpring.target.value = state.speedKmh
  speedSpring.step(dt)
  rpmSpring.target.value = state.rpm
  rpmSpring.step(dt)
  boostSpring.target.value = state.boostKPa
  boostSpring.step(dt)
  airSpring.target.value = state.airPrimaryPsi
  airSpring.step(dt)
  fuelSpring.target.value = state.fuelPct
  fuelSpring.step(dt)
  inclino.target.value = { x: clamp(state.rollDeg / 34, -1, 1) * 32, y: clamp(-state.pitchDeg / 30, -1, 1) * 32 }
  inclino.step(dt)
  jackSpring.target.value = Math.abs(state.articulationDeg) / 72
  jackSpring.step(dt)
  slipSpring.target.value = state.slipPct
  slipSpring.step(dt)
  wheelAngle.target.value = props.core.input?.state.value?.steer != null ? props.core.input.state.value.steer * 210 : 0
  wheelAngle.step(dt)
})

onBeforeUnmount(() => tickHandle?.())

/* ------------------------------------------------------------------ gauges */

const SPEED_MAX = 130
const speedNorm = computed(() => clamp(speedSpring.value.value / SPEED_MAX, 0, 1))
const speedValue = computed(() => Math.round(speedSpring.value.value))
const speedArc = computed(() => arcDash(speedNorm.value, 268))

const rpmNorm = computed(() => {
  const idle = 600
  const red = props.core.engine.value?.spec?.engine?.redlineRpm ?? 2600
  return clamp((rpmSpring.value.value - idle) / (red - idle), 0, 1)
})
const rpmArc = computed(() => arcDash(rpmNorm.value, 214))
const rpmValue = computed(() => Math.round(rpmSpring.value.value))
const redlineNorm = computed(() => {
  const e = props.core.engine.value?.spec?.engine
  if (!e) return 0.86
  return clamp((e.redlineRpm - 600) / (e.redlineRpm - 600), 0, 1)
})

const boostNorm = computed(() => clamp(boostSpring.value.value / (props.core.engine.value?.spec?.engine?.turboMaxKPa ?? 180), 0, 1))
const boostArc = computed(() => arcDash(boostNorm.value, 120))
const airNorm = computed(() => clamp(airSpring.value.value / 135, 0, 1))
const airArc = computed(() => arcDash(airNorm.value, 120))

function arcDash(norm, circumference) {
  return `${(circumference * clamp(norm, 0, 1)).toFixed(2)} ${circumference}`
}

const needleAngle = computed(() => -134 + speedNorm.value * 268)
const rpmNeedleAngle = computed(() => -134 + rpmNorm.value * 268)

const gearLabel = computed(() => state.gear ?? 'N')
const rangeLabel = computed(() => state.range ?? 'HIGH')

/* --------------------------------------------------------------- annunciators */

const annunciators = computed(() => [
  { id: 'jake', label: 'JAKE', on: state.jake, tone: 'amber' },
  { id: 'diff', label: 'DIFF', on: state.diffLocked, tone: 'ok' },
  { id: 'awd', label: state.awd, on: state.awd !== '2WD', tone: 'ok' },
  { id: 'ctis', label: `CTIS ${state.ctisPsi}`, on: state.ctisPsi <= 22, tone: 'amber' },
  { id: '4wd', label: 'LOW', on: state.range.startsWith('LOW'), tone: 'amber' },
  { id: 'air', label: 'AIR LOW', on: state.airPrimaryPsi < 60, tone: 'danger' },
  { id: 'damage', label: 'DAMAGE', on: state.damagePct > 45, tone: 'danger' },
  { id: 'hydro', label: 'HYDROLOCK', on: state.hydrolocked, tone: 'danger' },
  { id: 'slip', label: state.tractionState, on: state.slipPct > 55, tone: 'danger' },
])

const alarms = computed(() => {
  const out = []
  if (state.jackknife) out.push({ id: 'jack', text: '⚠ JACKKNIFE ANGLE — STOP AND PULL FORWARD', level: 'danger' })
  if (state.hydrolocked) out.push({ id: 'hyd', text: '⛔ ENGINE HYDROLOCKED — WINCH OUT, DO NOT CRANK', level: 'danger' })
  if (state.airPrimaryPsi < 60) out.push({ id: 'air', text: '⛔ SPRING BRAKES — AIR BELOW 60 PSI', level: 'danger' })
  if (state.damagePct > 70) out.push({ id: 'dmg', text: '⚠ STRUCTURAL DAMAGE CRITICAL', level: 'warn' })
  if (state.fuelPct < 14) out.push({ id: 'fuel', text: '⚠ LOW FUEL', level: 'warn' })
  if (state.waterDepth > 0.8) out.push({ id: 'water', text: '⚠ DEEP WATER — 0.8 m+', level: 'warn' })
  if (state.slipPct > 78 && !state.paused) out.push({ id: 'slip', text: '⚠ TRACTION BREAKAWAY', level: 'warn' })
  return out
})

/* ------------------------------------------------------------------ camera */

const cameraOptions = CAMERA_MODES
function pickCamera(id) {
  props.core.setCamera(id)
}
const cameraLabel = computed(() => cameraOptions.find((c) => c.id === state.camera)?.label ?? '')

function orbitDrag(dx, dy) {
  props.core.renderer.value?.orbitCamera?.(dx, dy)
}
function zoomDrag(delta) {
  props.core.renderer.value?.zoomCamera?.(delta)
}

let drag = null
function pointerDown(e) {
  if (e.button !== 0) return
  drag = { x: e.clientX, y: e.clientY, cx: e.clientX, cy: e.clientY }
  window.addEventListener('pointermove', pointerMove)
  window.addEventListener('pointerup', pointerUp)
}
function pointerMove(e) {
  if (!drag) return
  orbitDrag(e.clientX - drag.cx, e.clientY - drag.cy)
  drag.cx = e.clientX
  drag.cy = e.clientY
}
function pointerUp() {
  drag = null
  window.removeEventListener('pointermove', pointerMove)
  window.removeEventListener('pointerup', pointerUp)
}

function onWheel(e) {
  e.preventDefault()
  zoomDrag(e.deltaY * 0.02)
}

/* ------------------------------------------------------------- environment */

const hourLabel = computed(() => {
  const h = Math.floor(state.hour)
  const m = Math.floor((state.hour - h) * 60)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
})
const isNight = computed(() => state.hour < 6 || state.hour > 19)
const weatherList = Object.values(WEATHER_PRESETS)
const weatherIcon = computed(() => WEATHER_PRESETS[state.weather]?.icon ?? '☀️')

function setHour(e) {
  props.core.setHour(Number(e.target.value))
}
function pickWeather(id) {
  props.core.setWeather(id)
}

/* ---------------------------------------------------------------- telemetry */

const slipColor = computed(() => (slipSpring.value.value > 70 ? 'var(--accent-danger)' : slipSpring.value.value > 40 ? 'var(--accent-amber)' : 'var(--accent-ok)'))
const tractionLabel = computed(() => state.tractionState ?? 'GRIP')
const rangeToEmptyKm = computed(() => {
  const lph = Math.max(1.5, state.fuelLph || 10)
  return Math.round((state.fuelL / lph) * 100)
})
const compass = computed(() => {
  const deg = ((state.heading * 180) / Math.PI + 360) % 360
  const points = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
  const idx = Math.round(deg / 45) % 8
  return { deg: Math.round(deg), label: points[idx] }
})
const compassTape = computed(() => {
  const deg = ((state.heading * 180) / Math.PI + 360) % 360
  const ticks = []
  for (let d = -60; d <= 60; d += 15) {
    const a = (deg + d + 360) % 360
    ticks.push({ d, a, label: a % 45 === 0 ? ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(a / 45) % 8] : '' })
  }
  return ticks
})

const contractBanner = computed(() => {
  const c = state.activeContract
  if (!c) return null
  return { title: c.title, progress: Math.round(state.contractProgress), payout: c.payout, icon: c.icon ?? '📦' }
})

const landmarkLabel = computed(() => {
  const lm = state.nearestLandmark
  return lm ? `${lm.icon} ${lm.name} · ${lm.distance} m` : ''
})

const fpsClass = computed(() => (state.fps >= 55 ? 'ok' : state.fps >= 40 ? 'warn' : 'bad'))

/* --------------------------------------------------------------- mobile pad */

const gyroSteer = computed(() => props.core.sensors?.gyroSteer?.value ?? 0)
const steermode = computed(() => props.core.input?.steerMode?.value ?? 'rotary')

function mobileSteer(ev) {
  const el = ev.currentTarget
  const r = el.getBoundingClientRect()
  const x = ev.clientX ?? ev.touches?.[0]?.clientX ?? r.width / 2
  props.core.input.setTouchSteer(clamp((x - (r.left + r.width / 2)) / (r.width / 2), -1, 1))
}
function mobilePedal(throttle, brake) {
  props.core.input.setTouchPedals(throttle, brake)
}
function releasePedals() {
  props.core.input.setTouchPedals(0, 0)
}

/* ------------------------------------------------------------------- misc */

const showInstrumentRail = ref(true)
const hudScale = computed(() => (props.mobileFrame ? 0.82 : 1))

function openPanel(id) {
  emit('open-panel', id)
}

onMounted(() => {
  props.core.resize()
  window.addEventListener('resize', onResize)
})
onBeforeUnmount(() => window.removeEventListener('resize', onResize))
function onResize() {
  props.core.resize()
}

// The renderer is created against the canvas that the core appends into this
// host during boot(); if the host mounts after boot we adopt the canvas.
watch(
  () => props.core.renderer.value,
  () => props.core.resize(),
  { immediate: false }
)
</script>

<template>
  <div class="viewport">
    <!-- ============================================================ 3D CANVAS -->
    <div
      ref="stageHost"
      class="viewport__canvas-host"
      @pointerdown="pointerDown"
      @wheel.prevent="onWheel"
      role="application"
      aria-label="3D driving viewport — drag to orbit, scroll to zoom"
    >
      <div v-if="!props.core.renderer.value" class="viewport__fallback">
        <div class="fallback-grid" />
        <div class="fallback-copy">
          <span class="fallback-icon">🛰️</span>
          <p class="fallback-title mono">TELEMETRY VIEW</p>
          <p class="fallback-sub">
            WebGL2 is unavailable in this browser, so the 3D world is replaced by a live instrument view. Every
            physics, winch, crane, freight and audio system is still fully simulated.
          </p>
          <p class="fallback-coords mono">
            X {{ state.x.toFixed(0) }} · Z {{ state.z.toFixed(0) }} · HDG {{ compass.deg }}° {{ compass.label }}
          </p>
        </div>
        <div class="fallback-trail" :style="{ '--hdg': `${compass.deg}deg` }">
          <span class="fallback-truck">🚛</span>
        </div>
      </div>
    </div>

    <!-- ==================================================== CAB INTERIOR OVERLAY -->
    <!-- Dash-mounted instruments and the wiper sweep only exist in the cab cam. -->
    <transition name="fade">
      <div v-if="state.camera === 'cab'" class="cab-overlay" aria-hidden="true">
        <div class="cab-dash">
          <div class="cab-dash__tray" />
          <div class="cab-pod cab-pod--left">
            <svg viewBox="0 0 80 80" class="cab-dial">
              <circle cx="40" cy="40" r="34" fill="rgba(4,10,18,.86)" stroke="var(--border)" />
              <circle
                cx="40" cy="40" r="30" fill="none" stroke="var(--accent)" stroke-width="3" stroke-linecap="round"
                :stroke-dasharray="`${rpmNorm * 188} 188`" transform="rotate(134 40 40)"
              />
              <text x="40" y="44" text-anchor="middle" class="cab-dial__num">{{ rpmValue }}</text>
              <text x="40" y="56" text-anchor="middle" class="cab-dial__unit">RPM ×100</text>
            </svg>
          </div>
          <div class="cab-pod cab-pod--center">
            <div class="cab-msg">
              <span class="cab-msg__row"><b>{{ state.gear }}</b> · {{ state.range }}</span>
              <span class="cab-msg__row mono">{{ speedValue }} km/h · {{ state.fuelPct }}%</span>
              <span class="cab-msg__row cab-msg__leds">
                <i :class="{ on: state.jake }" />J
                <i :class="{ on: state.diffLocked }" />D
                <i :class="{ on: state.awd !== '2WD' }" />{{ state.awd }}
                <i :class="{ on: state.headlights }" />💡
              </span>
            </div>
          </div>
          <div class="cab-pod cab-pod--right">
            <svg viewBox="0 0 80 80" class="cab-dial">
              <circle cx="40" cy="40" r="34" fill="rgba(4,10,18,.86)" stroke="var(--border)" />
              <circle
                cx="40" cy="40" r="30" fill="none"
                :stroke="state.airPrimaryPsi < 60 ? 'var(--accent-danger)' : 'var(--accent-ok)'"
                stroke-width="3" stroke-linecap="round" :stroke-dasharray="`${airNorm * 188} 188`" transform="rotate(134 40 40)"
              />
              <text x="40" y="44" text-anchor="middle" class="cab-dial__num">{{ state.airPrimaryPsi }}</text>
              <text x="40" y="56" text-anchor="middle" class="cab-dial__unit">AIR PSI</text>
            </svg>
          </div>
        </div>
        <div class="cab-wheel">
          <div class="cab-wheel__rim" :style="{ transform: `rotate(${wheelAngle.value.value * 0.4}deg)` }">
            <span class="cab-wheel__spoke" />
            <span class="cab-wheel__spoke cab-wheel__spoke--r" />
          </div>
        </div>
        <div class="cab-wipers" :style="{ '--wiper-speed': `${2.6 - state.wipers * 0.45}s`, '--wiper-angle': `${-8 + state.wipers * 14}deg` }">
          <span class="cab-wiper cab-wiper--l" :class="{ 'is-parked': state.wipers < 0.5 }" />
          <span class="cab-wiper cab-wiper--r" :class="{ 'is-parked': state.wipers < 0.5 }" />
        </div>
        <div class="cab-glass" />
      </div>
    </transition>

    <!-- ============================================================ COMPASS -->
    <div class="hud-compass glass" aria-label="Compass">
      <div class="compass-tape">
        <div
          v-for="t in compassTape"
          :key="t.d"
          class="compass-tick"
          :class="{ 'compass-tick--major': !!t.label }"
          :style="{ transform: `translateX(${t.d * 1.5}px)` }"
        >
          <span v-if="t.label">{{ t.label }}</span>
        </div>
      </div>
      <div class="compass-arrow" />
      <span class="compass-value mono">{{ compass.deg }}°</span>
    </div>

    <!-- ============================================================ TOP RAIL -->
    <div class="hud-top glass">
      <div class="hud-rig">
        <span class="eyebrow">Rig</span>
        <strong class="mono">{{ state.vehicleId.toUpperCase() }}</strong>
        <span class="badge badge--accent">{{ state.compound }}</span>
        <span class="badge badge--idle">{{ state.surface }}</span>
      </div>
      <div class="spacer" />
      <div class="hud-trail mono">{{ state.nearestTrailName || 'Off-trail' }}</div>
      <div class="hud-clock mono" :class="{ 'is-night': isNight }">
        {{ isNight ? '🌙' : '☀️' }} {{ hourLabel }} <span class="text-lo">· Day {{ state.dayCount }}</span>
      </div>
      <button class="chip" :title="`Weather: ${state.weather}`" @click="pickWeather(Object.keys(WEATHER_PRESETS)[(Object.keys(WEATHER_PRESETS).indexOf(state.weather) + 1) % Object.keys(WEATHER_PRESETS).length])">
        {{ weatherIcon }} {{ WEATHER_PRESETS[state.weather]?.label }}
      </button>
      <span class="badge" :class="`badge--${fpsClass === 'ok' ? 'ok' : fpsClass === 'warn' ? 'sim' : 'danger'}`">
        <i class="badge__dot" />{{ state.fps }} FPS
      </span>
    </div>

    <!-- ============================================================ ALARMS -->
    <transition-group name="slide-up" tag="div" class="hud-alarms">
      <div v-for="a in alarms" :key="a.id" class="alarm" :class="`alarm--${a.level}`">
        <span class="alarm__dot" />{{ a.text }}
      </div>
    </transition-group>

    <!-- ==================================================== CONTRACT BANNER -->
    <transition name="slide-up">
      <div v-if="contractBanner" class="hud-contract glass">
        <span class="hud-contract__icon">{{ contractBanner.icon }}</span>
        <div class="hud-contract__body">
          <span class="eyebrow">Active contract</span>
          <strong class="hud-contract__title">{{ contractBanner.title }}</strong>
          <div class="meter meter--sm hud-contract__bar">
            <div class="meter__fill" :style="{ width: contractBanner.progress + '%' }" />
          </div>
        </div>
        <div class="hud-contract__pct mono">{{ contractBanner.progress }}%</div>
      </div>
    </transition>

    <!-- ==================================================== LANDMARK CHIP -->
    <div v-if="landmarkLabel" class="hud-landmark glass mono">{{ landmarkLabel }}</div>

    <!-- ======================================================= CAMERA PICKER -->
    <div class="hud-cameras glass" role="radiogroup" aria-label="Camera mode">
      <button
        v-for="cam in cameraOptions"
        :key="cam.id"
        class="camera-btn"
        :class="{ 'is-active': state.camera === cam.id }"
        :title="cam.blurb"
        :aria-checked="state.camera === cam.id"
        role="radio"
        @click="pickCamera(cam.id)"
      >
        <span class="camera-btn__icon">{{ cam.icon }}</span>
      </button>
      <span class="camera-name mono">{{ cameraLabel }}</span>
    </div>

    <!-- ============================================================ GAUGES -->
    <div class="hud-instruments" :style="{ transform: `scale(${hudScale})`, transformOrigin: 'bottom center' }">
      <!-- Inclinometer + articulation -->
      <div class="instrument instrument--inclino glass" title="Inclinometer / articulation">
        <svg viewBox="0 0 100 100" class="inclino-svg">
          <defs>
            <radialGradient id="inclino-bowl" cx="50%" cy="35%" r="75%">
              <stop offset="0%" stop-color="rgba(255,255,255,.16)" />
              <stop offset="100%" stop-color="rgba(0,0,0,.5)" />
            </radialGradient>
          </defs>
          <circle cx="50" cy="50" r="45" fill="url(#inclino-bowl)" stroke="var(--border)" />
          <line x1="50" y1="6" x2="50" y2="94" stroke="var(--border-lo)" stroke-dasharray="2 3" />
          <line x1="6" y1="50" x2="94" y2="50" stroke="var(--border-lo)" stroke-dasharray="2 3" />
          <circle cx="50" cy="50" r="30" fill="none" stroke="var(--border-lo)" />
          <circle
            :cx="50 + inclino.pos.value.x"
            :cy="50 + inclino.pos.value.y"
            r="8.5"
            fill="var(--accent)"
            opacity="0.9"
            style="filter: drop-shadow(0 0 6px var(--accent-glow))"
          />
        </svg>
        <div class="inclino-readout mono">
          <span>{{ state.pitchDeg.toFixed(1) }}°</span>
          <span class="text-lo">/</span>
          <span>{{ state.rollDeg.toFixed(1) }}°</span>
        </div>
        <span class="instrument__label">INCLINO</span>
      </div>

      <!-- Tachometer -->
      <div class="instrument instrument--tach glass">
        <svg viewBox="0 0 120 120" class="dial-svg">
          <defs>
            <linearGradient id="tach-grad" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0%" stop-color="var(--accent-ok)" />
              <stop offset="60%" stop-color="var(--accent-amber)" />
              <stop offset="100%" stop-color="var(--accent-danger)" />
            </linearGradient>
          </defs>
          <circle cx="60" cy="60" r="52" fill="none" stroke="var(--bg-inset)" stroke-width="6" />
          <circle
            cx="60" cy="60" r="52" fill="none" stroke="url(#tach-grad)" stroke-width="6" stroke-linecap="round"
            stroke-dasharray="214 214" :stroke-dashoffset="214 - rpmArc * 214 / 100 * 0 - (214 * rpmNorm)"
            transform="rotate(134 60 60)"
            opacity="0.95"
          />
          <g :transform="`rotate(${rpmNeedleAngle} 60 60)`">
            <line x1="60" y1="60" x2="60" y2="20" stroke="var(--accent)" stroke-width="2.4" stroke-linecap="round" />
          </g>
          <circle cx="60" cy="60" r="4" fill="var(--text-hi)" />
        </svg>
        <div class="dial-value mono">{{ rpmValue }}<span class="unit">RPM</span></div>
        <span class="instrument__label">TACHO</span>
      </div>

      <!-- Speedometer -->
      <div class="instrument instrument--speed glass">
        <svg viewBox="0 0 140 140" class="dial-svg">
          <defs>
            <linearGradient id="speed-grad" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0%" stop-color="var(--accent)" />
              <stop offset="70%" stop-color="var(--accent-ok)" />
              <stop offset="100%" stop-color="var(--accent-amber)" />
            </linearGradient>
          </defs>
          <circle cx="70" cy="70" r="60" fill="none" stroke="var(--bg-inset)" stroke-width="7" />
          <circle
            cx="70" cy="70" r="60" fill="none" stroke="url(#speed-grad)" stroke-width="7" stroke-linecap="round"
            stroke-dasharray="268 268" :stroke-dashoffset="268 - speedNorm * 268"
            transform="rotate(134 70 70)"
          />
          <g :transform="`rotate(${needleAngle} 70 70)`">
            <line x1="70" y1="70" x2="70" y2="18" stroke="var(--text-hi)" stroke-width="2.6" stroke-linecap="round" />
          </g>
          <circle cx="70" cy="70" r="4.6" fill="var(--accent)" />
          <!-- gear annunciator -->
          <text x="70" y="102" text-anchor="middle" class="dial-gear">{{ gearLabel }}</text>
          <text x="70" y="114" text-anchor="middle" class="dial-range">{{ rangeLabel }}</text>
        </svg>
        <div class="speed-readout">
          <span class="speed-value mono">{{ speedValue }}</span>
          <span class="speed-unit">KM/H</span>
        </div>
        <span class="instrument__label">SPEED</span>
      </div>

      <!-- Boost + air -->
      <div class="instrument instrument--boost glass">
        <div class="mini-gauge">
          <svg viewBox="0 0 80 80">
            <circle cx="40" cy="40" r="33" fill="none" stroke="var(--bg-inset)" stroke-width="5" />
            <circle
              cx="40" cy="40" r="33" fill="none" stroke="var(--accent-violet)" stroke-width="5" stroke-linecap="round"
              :stroke-dasharray="`${boostArc}`" transform="rotate(134 40 40)"
            />
          </svg>
          <span class="mini-value mono">{{ state.boostKPa }}<span class="unit">kPa</span></span>
          <span class="mini-label">BOOST</span>
        </div>
        <div class="mini-gauge">
          <svg viewBox="0 0 80 80">
            <circle cx="40" cy="40" r="33" fill="none" stroke="var(--bg-inset)" stroke-width="5" />
            <circle
              cx="40" cy="40" r="33" fill="none"
              :stroke="state.airPrimaryPsi < 60 ? 'var(--accent-danger)' : 'var(--accent-ok)'"
              stroke-width="5" stroke-linecap="round"
              :stroke-dasharray="`${airArc}`" transform="rotate(134 40 40)"
            />
          </svg>
          <span class="mini-value mono">{{ state.airPrimaryPsi }}<span class="unit">psi</span></span>
          <span class="mini-label">AIR BRAKE</span>
        </div>
      </div>

      <!-- Fuel + range -->
      <div class="instrument instrument--fuel glass">
        <div class="fuel-head">
          <span class="eyebrow">Fuel</span>
          <span class="mono fuel-l">{{ state.fuelL }} L</span>
        </div>
        <div class="meter"><div class="meter__fill" :class="state.fuelPct < 20 ? 'meter__fill--danger' : ''" :style="{ width: state.fuelPct + '%' }" /></div>
        <div class="fuel-foot mono">
          <span>{{ state.fuelLph }} L/h</span>
          <span class="text-lo">≈ {{ rangeToEmptyKm }} km</span>
        </div>
        <div class="slip-head">
          <span class="eyebrow">Slip</span>
          <span class="mono" :style="{ color: slipColor }">{{ Math.round(slipSpring.value.value) }}%</span>
        </div>
        <div class="meter"><div class="meter__fill" :class="slipSpring.value.value > 70 ? 'meter__fill--danger' : 'meter__fill--ok'" :style="{ width: clamp(slipSpring.value.value, 0, 100) + '%' }" /></div>
        <span class="badge" :class="`badge--${tractionLabel === 'GRIP' ? 'ok' : tractionLabel === 'EDGE' ? 'sim' : 'danger'}`">
          {{ tractionLabel }}
        </span>
      </div>
    </div>

    <!-- ====================================================== ANNUNCIATOR ROW -->
    <div class="hud-annunciators">
      <span
        v-for="a in annunciators"
        :key="a.id"
        class="annun"
        :class="[`annun--${a.tone}`, { 'is-on': a.on }]"
      >{{ a.label }}</span>
    </div>

    <!-- ======================================================= TRAILER PANEL -->
    <div v-if="state.articulationDeg !== 0" class="hud-trailer glass" :class="{ 'hud-trailer--danger': Math.abs(state.articulationDeg) > 72 }">
      <span class="eyebrow">Fifth wheel ψ</span>
      <div class="trailer-arc">
        <svg viewBox="0 0 60 40">
          <path d="M6 34 Q30 6 54 34" fill="none" stroke="var(--border)" stroke-width="3" stroke-linecap="round" />
          <line
            x1="30" y1="34" x2="30" y2="10"
            :transform="`rotate(${clamp(state.articulationDeg, -90, 90)} 30 34)`"
            stroke="var(--accent)" stroke-width="2.4" stroke-linecap="round"
          />
        </svg>
      </div>
      <span class="mono" :class="Math.abs(state.articulationDeg) > 72 ? 'text-danger' : 'text-mid'">
        {{ state.articulationDeg.toFixed(0) }}°
      </span>
    </div>

    <!-- ======================================================== QUICK ACTIONS -->
    <div class="hud-actions glass">
      <button class="qa" :class="{ 'is-on': state.jake }" title="Jake brake (J)" @click="props.core.toggleJake()">Jake</button>
      <button class="qa" :class="{ 'is-on': state.diffLocked }" title="Diff lock (L)" @click="props.core.toggleDiff()">Diff</button>
      <button class="qa" :class="{ 'is-on': state.awd !== '2WD' }" title="AWD mode (4)" @click="props.core.toggleAwd()">{{ state.awd }}</button>
      <button class="qa" :class="{ 'is-on': state.ctisPsi <= 22 }" title="CTIS inflate/deflate (C)" @click="props.core.cycleCtis()">CTIS {{ state.ctisPsi }}</button>
      <button class="qa" title="Refuel" @click="props.core.refuel()">⛽</button>
      <button class="qa" title="Repair" @click="props.core.repairVehicle()">🔧</button>
      <button class="qa" :class="{ 'is-on': state.autopilot }" title="AI Trail Driver (F)" @click="props.core.toggleAutopilot()">🤖</button>
      <button class="qa" :class="{ 'is-on': state.headlights }" title="Headlights" @click="props.core.toggleHeadlights()">💡</button>
      <button class="qa" :class="{ 'is-on': state.lightbar }" title="Roof lightbar" @click="props.core.toggleLightbar()">🔆</button>
      <button class="qa" title="Open winch deck" @click="openPanel('winch')">🪝</button>
    </div>

    <!-- ============================================================ MOBILE PAD -->
    <div v-if="props.mobileFrame" class="mobile-controls">
      <div
        class="mobile-wheel"
        @pointerdown="mobileSteer"
        @pointermove="(e) => e.buttons && mobileSteer(e)"
        @pointerup="props.core.input.setTouchSteer(0)"
      >
        <svg viewBox="0 0 120 120" :style="{ transform: `rotate(${wheelAngle.value.value}deg)` }">
          <circle cx="60" cy="60" r="50" fill="none" stroke="var(--border)" stroke-width="9" />
          <circle cx="60" cy="60" r="50" fill="none" stroke="var(--accent)" stroke-width="2" opacity="0.5" />
          <line x1="60" y1="60" x2="60" y2="14" stroke="var(--text-mid)" stroke-width="6" stroke-linecap="round" />
          <line x1="60" y1="60" x2="20" y2="84" stroke="var(--text-mid)" stroke-width="6" stroke-linecap="round" />
          <line x1="60" y1="60" x2="100" y2="84" stroke="var(--text-mid)" stroke-width="6" stroke-linecap="round" />
          <circle cx="60" cy="60" r="13" fill="var(--bg-panel-solid)" stroke="var(--accent)" stroke-width="2" />
        </svg>
      </div>
      <div class="mobile-pedals">
        <button
          class="pedal pedal--brake"
          @pointerdown="mobilePedal(0, 1)"
          @pointerup="releasePedals"
          @pointerleave="releasePedals"
        >BRAKE</button>
        <button
          class="pedal pedal--gas"
          @pointerdown="mobilePedal(1, 0)"
          @pointerup="releasePedals"
          @pointerleave="releasePedals"
        >THROTTLE</button>
      </div>
      <div class="mobile-steer-mode mono">🧭 {{ steermode }}</div>
    </div>
  </div>
</template>

<style scoped>
.viewport {
  position: absolute;
  inset: 0;
  overflow: hidden;
}

.viewport__canvas-host {
  position: absolute;
  inset: 0;
  cursor: grab;
}
.viewport__canvas-host:active {
  cursor: grabbing;
}

.viewport__canvas-host :deep(canvas.world-canvas) {
  width: 100%;
  height: 100%;
  display: block;
  touch-action: none;
}

/* --------------------------------------------------------------- fallback */

.viewport__fallback {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background:
    radial-gradient(900px 600px at 50% 20%, color-mix(in srgb, var(--accent) 12%, transparent), transparent 70%),
    linear-gradient(180deg, #050a12, #0a1220 60%, #060b12);
  overflow: hidden;
}

.fallback-grid {
  position: absolute;
  inset: -30% -30% -10% -30%;
  background-image:
    linear-gradient(color-mix(in srgb, var(--accent) 16%, transparent) 1px, transparent 1px),
    linear-gradient(90deg, color-mix(in srgb, var(--accent) 16%, transparent) 1px, transparent 1px);
  background-size: 64px 64px;
  transform: perspective(420px) rotateX(62deg);
  transform-origin: center 80%;
  mask-image: linear-gradient(180deg, transparent, #000 40%, transparent 92%);
  opacity: 0.5;
  animation: grid-drift 18s linear infinite;
}

@keyframes grid-drift {
  from { background-position: 0 0, 0 0; }
  to { background-position: 0 64px, 64px 0; }
}

.fallback-copy {
  position: relative;
  z-index: 1;
  text-align: center;
  max-width: 420px;
  padding: 0 22px;
}

.fallback-icon {
  font-size: 40px;
  filter: drop-shadow(0 0 22px var(--accent-glow));
}

.fallback-title {
  margin-top: 8px;
  font-size: 13px;
  letter-spacing: 0.28em;
  color: var(--accent);
}

.fallback-sub {
  margin-top: 8px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-lo);
}

.fallback-coords {
  margin-top: 12px;
  font-size: 10px;
  letter-spacing: 0.14em;
  color: var(--text-mid);
}

.fallback-trail {
  position: absolute;
  bottom: 16%;
  left: 50%;
  transform: translateX(-50%) rotate(var(--hdg));
  transition: transform 120ms linear;
  font-size: 30px;
  filter: drop-shadow(0 0 16px var(--accent-glow));
}

.fallback-truck {
  display: block;
  transform: rotate(-90deg);
}

/* ------------------------------------------------------------ cab interior */

.cab-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 4;
}

.cab-dash {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 27%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  gap: clamp(18px, 7vw, 90px);
  padding: 0 4% 3%;
  background: linear-gradient(180deg, transparent, rgba(4, 8, 14, 0.55) 22%, rgba(3, 6, 11, 0.94) 62%);
}

.cab-dash__tray {
  position: absolute;
  left: 16%;
  right: 16%;
  bottom: 6%;
  height: 34%;
  border-radius: 26px 26px 6px 6px;
  background: linear-gradient(175deg, rgba(24, 32, 44, 0.9), rgba(8, 12, 19, 0.96));
  border: 1px solid rgba(140, 180, 220, 0.14);
  box-shadow: inset 0 2px 0 rgba(255, 255, 255, 0.06), 0 -12px 40px rgba(0, 0, 0, 0.6);
}

.cab-pod { position: relative; z-index: 1; }
.cab-dial { width: clamp(62px, 7vw, 88px); height: clamp(62px, 7vw, 88px); }

.cab-dial__num {
  font-family: var(--font-mono);
  font-size: 15px;
  font-weight: 800;
  fill: var(--text-hi);
}

.cab-dial__unit {
  font-family: var(--font-mono);
  font-size: 5.4px;
  letter-spacing: 0.14em;
  fill: var(--text-lo);
}

.cab-msg {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 14px;
  border-radius: 10px;
  background: rgba(2, 8, 6, 0.9);
  border: 1px solid rgba(0, 240, 255, 0.22);
  box-shadow: inset 0 0 20px rgba(0, 240, 255, 0.08);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--accent);
  text-shadow: 0 0 8px var(--accent-glow);
}

.cab-msg__row b { font-size: 15px; }
.cab-msg__leds { display: flex; align-items: center; gap: 4px; font-size: 7.5px; color: var(--text-lo); }
.cab-msg__leds i {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 3px;
  border-radius: 2px;
  background: rgba(120, 140, 160, 0.28);
}
.cab-msg__leds i.on { background: var(--accent); box-shadow: 0 0 8px var(--accent); }

.cab-wheel {
  position: absolute;
  bottom: -34%;
  left: 50%;
  transform: translateX(-50%);
  width: 46%;
  aspect-ratio: 1;
  border-radius: 50%;
  border: 13px solid rgba(12, 16, 22, 0.95);
  border-bottom-color: transparent;
  box-shadow: 0 -6px 26px rgba(0, 0, 0, 0.7);
  opacity: 0.9;
}

.cab-wheel__rim { position: absolute; inset: 6%; border-radius: 50%; }
.cab-wheel__spoke {
  position: absolute;
  left: 50%;
  top: 46%;
  width: 46%;
  height: 7%;
  border-radius: 4px;
  background: rgba(30, 38, 48, 0.95);
  transform-origin: left center;
  transform: translateY(-50%) rotate(12deg);
}
.cab-wheel__spoke--r { transform: translateY(-50%) rotate(168deg); }

.cab-glass {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(120% 70% at 50% 0%, transparent 62%, rgba(0, 0, 0, 0.34)),
    linear-gradient(180deg, rgba(120, 180, 220, 0.05), transparent 26%);
}

.cab-wipers { position: absolute; inset: 0; }
.cab-wiper {
  position: absolute;
  bottom: 26%;
  width: 30%;
  height: 2.5px;
  border-radius: 2px;
  background: linear-gradient(90deg, rgba(12, 16, 22, 0.95), rgba(30, 38, 48, 0.7));
  transform-origin: left center;
  animation: wiper-sweep var(--wiper-speed, 2.4s) ease-in-out infinite alternate;
  opacity: 0.85;
}
.cab-wiper--l { left: 8%; animation-delay: 0s; }
.cab-wiper--r { right: 8%; transform-origin: right center; animation-delay: 0.12s; animation-direction: alternate-reverse; }
.cab-wiper.is-parked { animation-play-state: paused; transform: rotate(var(--wiper-angle, 0deg)); opacity: 0.35; }

@keyframes wiper-sweep {
  from { transform: rotate(-6deg); }
  to { transform: rotate(58deg); }
}

/* ---------------------------------------------------------------- compass */

.hud-compass {
  position: absolute;
  top: 66px;
  left: 50%;
  transform: translateX(-50%);
  width: 208px;
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 99px;
  padding: 0 12px;
  background: color-mix(in srgb, var(--bg-deep) 62%, transparent);
  overflow: hidden;
}

.compass-tape {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  mask-image: linear-gradient(90deg, transparent, #000 26%, #000 74%, transparent);
}

.compass-tick {
  position: absolute;
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--text-lo);
  transition: transform 90ms linear;
}

.compass-tick--major {
  color: var(--text-mid);
}

.compass-tick::after {
  content: '';
  display: block;
  width: 1px;
  height: 5px;
  margin: 1px auto 0;
  background: var(--text-lo);
  opacity: 0.5;
}

.compass-arrow {
  position: absolute;
  top: 2px;
  width: 6px;
  height: 6px;
  border-left: 4px solid transparent;
  border-right: 4px solid transparent;
  border-top: 5px solid var(--accent);
  filter: drop-shadow(0 0 5px var(--accent));
}

.compass-value {
  position: relative;
  z-index: 1;
  font-size: 10px;
  font-weight: 700;
  color: var(--accent);
  background: color-mix(in srgb, var(--bg-deep) 88%, transparent);
  padding: 1px 6px;
  border-radius: 99px;
}

/* --------------------------------------------------------------- top rail */

.hud-top {
  position: absolute;
  top: 10px;
  left: 10px;
  right: 10px;
  height: 44px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 12px;
  border-radius: var(--radius);
  background: color-mix(in srgb, var(--bg-deep) 54%, transparent);
  font-size: 11px;
}

.hud-rig {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11px;
}

.hud-trail {
  font-size: 10px;
  letter-spacing: 0.08em;
  color: var(--text-lo);
  text-transform: uppercase;
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hud-clock {
  font-size: 11px;
  color: var(--text-mid);
  white-space: nowrap;
}

.hud-clock.is-night {
  color: var(--accent-violet);
}

/* ----------------------------------------------------------------- alarms */

.hud-alarms {
  position: absolute;
  top: 68px;
  left: 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-width: 320px;
  z-index: 6;
}

.alarm {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 11px;
  border-radius: 10px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
  background: color-mix(in srgb, var(--bg-deep) 86%, transparent);
  border: 1px solid var(--accent-amber);
  color: var(--accent-amber);
  backdrop-filter: blur(8px);
}

.alarm--danger {
  border-color: var(--accent-danger);
  color: var(--accent-danger);
  animation: warning-flash 1.2s ease-in-out infinite;
}

.alarm__dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  box-shadow: 0 0 8px currentColor;
  flex: none;
}

/* --------------------------------------------------------------- contract */

.hud-contract {
  position: absolute;
  top: 66px;
  right: 10px;
  width: min(300px, 42vw);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-radius: var(--radius);
  background: color-mix(in srgb, var(--bg-deep) 66%, transparent);
}

.hud-contract__icon {
  font-size: 19px;
}

.hud-contract__body {
  flex: 1 1 auto;
  min-width: 0;
}

.hud-contract__title {
  display: block;
  font-size: 11.5px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hud-contract__bar {
  margin-top: 4px;
}

.hud-contract__pct {
  font-size: 12px;
  font-weight: 700;
  color: var(--accent);
}

.hud-landmark {
  position: absolute;
  top: 116px;
  right: 10px;
  padding: 5px 10px;
  border-radius: 9px;
  font-size: 10px;
  color: var(--text-mid);
  background: color-mix(in srgb, var(--bg-deep) 58%, transparent);
  border: 1px solid var(--border-lo);
}

/* ---------------------------------------------------------------- cameras */

.hud-cameras {
  position: absolute;
  left: 50%;
  bottom: 12px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 8px;
  border-radius: 99px;
  background: color-mix(in srgb, var(--bg-deep) 64%, transparent);
}

.camera-btn {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 13px;
  color: var(--text-lo);
  transition: all var(--dur-fast) var(--ease-out);
}

.camera-btn:hover {
  background: var(--bg-hover);
  color: var(--text-hi);
}

.camera-btn.is-active {
  background: var(--accent-soft);
  color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--border-hi), 0 0 14px -4px var(--accent-glow);
}

.camera-name {
  font-size: 9px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-lo);
  padding-right: 4px;
  max-width: 130px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* -------------------------------------------------------------- instruments */

.hud-instruments {
  position: absolute;
  right: 10px;
  bottom: 56px;
  display: flex;
  align-items: flex-end;
  gap: 7px;
  transition: transform var(--dur-slow) var(--ease-out);
}

.instrument {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  border-radius: var(--radius);
  padding: 7px;
  background: color-mix(in srgb, var(--bg-deep) 62%, transparent);
}

.instrument__label {
  font-size: 7.5px;
  font-weight: 800;
  letter-spacing: 0.16em;
  color: var(--text-lo);
  margin-top: 2px;
}

.dial-svg {
  width: 100%;
  height: 100%;
  overflow: visible;
}

.instrument--speed {
  width: 118px;
  height: 118px;
}

.instrument--tach {
  width: 92px;
  height: 92px;
}

.instrument--inclino {
  width: 74px;
  height: 74px;
}

.inclinio-svg,
.inclino-svg {
  width: 46px;
  height: 46px;
}

.inclino-readout {
  display: flex;
  gap: 2px;
  font-size: 8.5px;
  color: var(--text-mid);
  margin-top: 1px;
}

.dial-value {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -64%);
  font-size: 11px;
  font-weight: 700;
  color: var(--text-hi);
  display: flex;
  flex-direction: column;
  align-items: center;
  line-height: 1;
}

.dial-gear {
  font-family: var(--font-mono);
  font-size: 17px;
  font-weight: 800;
  fill: var(--accent);
}

.dial-range {
  font-family: var(--font-mono);
  font-size: 7.5px;
  letter-spacing: 0.16em;
  fill: var(--text-lo);
}

.speed-readout {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -58%);
  display: flex;
  flex-direction: column;
  align-items: center;
  line-height: 1;
}

.speed-value {
  font-size: 25px;
  font-weight: 800;
  letter-spacing: -0.04em;
  color: var(--text-hi);
}

.speed-unit {
  font-size: 7px;
  letter-spacing: 0.18em;
  color: var(--text-lo);
  margin-top: 1px;
}

.instrument--boost {
  width: 84px;
  height: 106px;
  gap: 4px;
}

.mini-gauge {
  position: relative;
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
}

.mini-gauge svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

.mini-value {
  position: relative;
  font-size: 8.5px;
  font-weight: 700;
  display: flex;
  flex-direction: column;
  align-items: center;
  line-height: 1;
  color: var(--text-hi);
}

.mini-label {
  position: absolute;
  bottom: -7px;
  font-size: 6px;
  letter-spacing: 0.1em;
  color: var(--text-lo);
  white-space: nowrap;
}

.instrument--fuel {
  width: 132px;
  gap: 4px;
  align-items: stretch;
}

.fuel-head,
.fuel-foot,
.slip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 9px;
}

.fuel-l {
  color: var(--text-hi);
  font-weight: 700;
}

.fuel-foot {
  font-size: 8.5px;
  color: var(--text-lo);
}

/* ------------------------------------------------------------ annunciators */

.hud-annunciators {
  position: absolute;
  left: 10px;
  bottom: 12px;
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  max-width: 44%;
}

.annun {
  padding: 3px 7px;
  border-radius: 5px;
  font-family: var(--font-mono);
  font-size: 8px;
  font-weight: 800;
  letter-spacing: 0.1em;
  border: 1px solid var(--border-lo);
  color: var(--text-lo);
  background: color-mix(in srgb, var(--bg-deep) 62%, transparent);
  transition: all var(--dur-fast) var(--ease-out);
  white-space: nowrap;
}

.annun.is-on.annun--ok {
  color: var(--accent-ok);
  border-color: var(--accent-ok);
  background: var(--accent-ok-soft);
}

.annun.is-on.annun--amber {
  color: var(--accent-amber);
  border-color: var(--accent-amber);
  background: var(--accent-amber-soft);
}

.annun.is-on.annun--danger {
  color: var(--accent-danger);
  border-color: var(--accent-danger);
  background: var(--accent-danger-soft);
  animation: warning-flash 1s ease-in-out infinite;
}

/* ---------------------------------------------------------------- trailer */

.hud-trailer {
  position: absolute;
  right: 10px;
  bottom: 190px;
  width: 92px;
  padding: 6px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--bg-deep) 62%, transparent);
}

.hud-trailer--danger {
  border-color: var(--accent-danger);
  animation: warning-flash 1s ease-in-out infinite;
}

.trailer-arc svg {
  width: 58px;
  height: 36px;
}

/* ------------------------------------------------------------- quick actions */

.hud-actions {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 5px;
  border-radius: var(--radius);
  background: color-mix(in srgb, var(--bg-deep) 52%, transparent);
}

.qa {
  min-width: 46px;
  height: 26px;
  padding: 0 7px;
  border-radius: 7px;
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--text-lo);
  background: var(--bg-inset);
  border: 1px solid transparent;
  transition: all var(--dur-fast) var(--ease-out);
}

.qa:hover {
  color: var(--text-hi);
  border-color: var(--border);
}

.qa.is-on {
  color: var(--accent);
  border-color: var(--border-hi);
  background: var(--accent-soft);
  box-shadow: 0 0 12px -4px var(--accent-glow);
}

/* ------------------------------------------------------------------ mobile */

.mobile-controls {
  position: absolute;
  inset: auto 0 0 0;
  height: 150px;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  padding: 0 14px 12px;
  pointer-events: none;
  z-index: 7;
}

.mobile-wheel {
  width: 108px;
  height: 108px;
  pointer-events: auto;
  touch-action: none;
  filter: drop-shadow(0 8px 20px rgba(0, 0, 0, 0.6));
}

.mobile-wheel svg {
  width: 100%;
  height: 100%;
  transition: transform 90ms linear;
}

.mobile-pedals {
  display: flex;
  gap: 8px;
  pointer-events: auto;
}

.pedal {
  width: 62px;
  height: 74px;
  border-radius: 16px;
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 0.1em;
  color: var(--text-hi);
  background: color-mix(in srgb, var(--bg-deep) 74%, transparent);
  border: 1px solid var(--border);
  backdrop-filter: blur(10px);
  transition: transform var(--dur-fast), background var(--dur-fast);
  touch-action: none;
}

.pedal:active {
  transform: scale(0.95);
}

.pedal--gas:active {
  background: var(--accent-ok-soft);
  border-color: var(--accent-ok);
}

.pedal--brake:active {
  background: var(--accent-danger-soft);
  border-color: var(--accent-danger);
}

.mobile-steer-mode {
  position: absolute;
  top: -18px;
  left: 14px;
  font-size: 8px;
  letter-spacing: 0.14em;
  color: var(--text-lo);
  text-transform: uppercase;
}

/* --------------------------------------------------------------- responsive */

@media (max-width: 1180px) {
  .instrument--boost { display: none; }
  .hud-instruments { gap: 5px; }
}

@media (max-width: 900px) {
  .hud-compass { width: 160px; }
  .hud-trail { display: none; }
  .instrument--inclino { display: none; }
  .hud-actions { display: none; }
  .hud-annunciators { max-width: 40%; }
  .hud-trailer { display: none; }
}

@media (max-width: 700px) {
  .hud-top { flex-wrap: nowrap; gap: 6px; font-size: 10px; }
  .hud-rig .badge:nth-of-type(2) { display: none; }
  .hud-contract { width: calc(100% - 20px); left: 10px; top: 60px; }
  .hud-cameras { padding: 4px 6px; }
  .camera-name { display: none; }
  .instrument--speed { width: 92px; height: 92px; }
  .instrument--tach { width: 74px; height: 74px; }
  .instrument--fuel { width: 110px; }
  .speed-value { font-size: 19px; }
}
</style>
