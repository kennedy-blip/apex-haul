<script setup>
/**
 * APEX-HAUL: OVERLAND — MobileDrivingHudOverlay
 *
 * The handset cockpit that sits inside the 390 × 844 phone frame (and on a real
 * Android Capacitor WebView it fills the whole screen). It is deliberately
 * different from the desktop HUD:
 *
 *   • thumb-reachable rotary steering wheel bottom-left, pedals bottom-right
 *   • compact top status pill: speed, gear, fuel, traction
 *   • a single swipeable instrument drawer instead of the desktop gauge cluster
 *   • sensor gatekeeper badges ([ACTIVE] / [SIMULATOR ACTIVE] / [RESTRICTED])
 *   • 200 Hz gyro / rotary wheel / paddle steering selector with calibration
 *   • haptic + audio quick toggles
 */
import { computed, ref } from 'vue'
import { clamp } from '../engines/mathCore.js'
import { STEER_MODES, INPUT_SOURCES } from '../composables/useVehicleInput.js'
import { SENSOR_STATUS, STATUS_BADGE } from '../composables/useSensorGatekeeper.js'

const props = defineProps({ core: { type: Object, required: true } })

const { state, ui } = props.core
const drawerOpen = ref(false)
const drawerTab = ref('telemetry')

const input = computed(() => props.core.input)
const sensors = computed(() => props.core.sensors)

/* ----------------------------------------------------------- status pills */

const tractionTone = computed(() => {
  const s = state.tractionState
  return s === 'GRIP' ? 'ok' : s === 'EDGE' ? 'sim' : 'danger'
})

const fuelTone = computed(() => (state.fuelPct < 15 ? 'danger' : state.fuelPct < 35 ? 'sim' : 'ok'))

const speedValue = computed(() => Math.round(state.speedKmh))
const gearValue = computed(() => state.gear ?? 'N')

/* ----------------------------------------------------------- sensor badges */

const sensorRows = computed(() => {
  const b = sensors.value?.badges?.value ?? []
  return b.map((row) => ({
    ...row,
    badgeLabel: STATUS_BADGE[row.status]?.label ?? row.status,
    badgeTone: STATUS_BADGE[row.status]?.tone ?? 'idle',
  }))
})

const activeCount = computed(() => sensorRows.value.filter((r) => r.status === SENSOR_STATUS.ACTIVE).length)
const simCount = computed(() => sensorRows.value.filter((r) => r.status === SENSOR_STATUS.SIMULATOR).length)

/* ------------------------------------------------------------- steer mode */

const steerMode = computed({
  get: () => input.value?.steerMode?.value ?? 'rotary',
  set: (v) => input.value?.setSteerMode(v),
})

const steerModes = STEER_MODES

const wheelRotation = computed(() => clamp((props.core.state.speedKmh ?? 0) * 0.15, -200, 200))

/* --------------------------------------------------------------- controls */

function enableGyro() {
  sensors.value?.enableGyro?.()
  sensors.value?.enableGyroSimulator?.()
}

function calibrate() {
  sensors.value?.calibrateGyro?.()
  props.core.toast('Gyro neutral point re-zeroed.', 'ok', 1600)
}

function toggleAudio() {
  props.core.setAudioOn(!state.audioOn)
}

function toggleHaptics() {
  props.core.setHaptics(!state.hapticsOn)
}

function openModal(which) {
  ui.modal = which
}

function shift(dir) {
  props.core.handleDiscrete(dir > 0 ? 'shiftUp' : 'shiftDown')
}

const gearChip = computed(() => state.range)

/* ------------------------------------------------------------ swipe drawer */

let touchStartX = 0
let touchStartY = 0
function onTouchStart(e) {
  touchStartX = e.changedTouches[0].clientX
  touchStartY = e.changedTouches[0].clientY
}
function onTouchEnd(e) {
  const dx = e.changedTouches[0].clientX - touchStartX
  const dy = e.changedTouches[0].clientY - touchStartY
  if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4) {
    drawerOpen.value = dx < 0
  }
}

const dps = computed(() => {
  if (state.winchTensionKn > 0.2) return { label: 'Winch', value: `${state.winchTensionKn.toFixed(1)} kN`, tone: 'amber' }
  if (state.slipPct > 40) return { label: 'Traction', value: `${state.slipPct}% slip`, tone: 'danger' }
  return { label: 'Grade', value: `${state.pitchDeg > 0 ? '+' : ''}${state.pitchDeg.toFixed(0)}°`, tone: 'ok' }
})
</script>

<template>
  <div class="mob">
    <!-- ============================================================ TOP PILL -->
    <div class="mob-top">
      <div class="mob-speed">
        <span class="mob-speed__val mono">{{ speedValue }}</span>
        <span class="mob-speed__unit">km/h</span>
      </div>
      <div class="mob-gear mono">{{ gearValue }}</div>
      <div class="mob-pills">
        <span class="badge" :class="`badge--${fuelTone}`">⛽ {{ Math.round(state.fuelPct) }}%</span>
        <span class="badge" :class="`badge--${tractionTone}`">{{ state.tractionState }}</span>
        <span class="badge badge--idle">{{ gearChip }}</span>
      </div>
      <button class="mob-icon-btn" title="Settings" @click="openModal('apk')">⚙️</button>
    </div>

    <!-- ======================================================== SENSOR STRIP -->
    <button class="mob-sensors" @click="drawerOpen = !drawerOpen; drawerTab = 'sensors'">
      <span class="badge badge--ok"><i class="badge__dot" />{{ activeCount }} ACTIVE</span>
      <span class="badge badge--sim">{{ simCount }} SIM</span>
      <span class="badge" :class="state.audioOn ? 'badge--accent' : 'badge--idle'">{{ state.audioOn ? '🔊' : '🔇' }}</span>
      <span class="badge" :class="state.hapticsOn ? 'badge--accent' : 'badge--idle'">{{ state.hapticsOn ? '📳' : '📴' }}</span>
      <span class="mob-dps mono" :class="`text-${dps.tone}`">{{ dps.label }} {{ dps.value }}</span>
    </button>

    <!-- ============================================================== DRAWER -->
    <transition name="slide-up">
      <div v-if="drawerOpen" class="mob-drawer glass" @touchstart="onTouchStart" @touchend="onTouchEnd">
        <div class="mob-drawer__handle" />
        <div class="seg mob-drawer__tabs">
          <button class="seg__btn" :class="{ 'is-active': drawerTab === 'telemetry' }" @click="drawerTab = 'telemetry'">Telemetry</button>
          <button class="seg__btn" :class="{ 'is-active': drawerTab === 'sensors' }" @click="drawerTab = 'sensors'">Sensors</button>
          <button class="seg__btn" :class="{ 'is-active': drawerTab === 'steer' }" @click="drawerTab = 'steer'">Steering</button>
        </div>

        <!-- telemetry -->
        <div v-if="drawerTab === 'telemetry'" class="mob-grid">
          <div class="mob-stat"><span class="eyebrow">RPM</span><strong class="mono">{{ state.rpm }}</strong></div>
          <div class="mob-stat"><span class="eyebrow">Boost</span><strong class="mono">{{ state.boostKPa }}<small>kPa</small></strong></div>
          <div class="mob-stat"><span class="eyebrow">Air</span><strong class="mono">{{ state.airPrimaryPsi }}<small>psi</small></strong></div>
          <div class="mob-stat"><span class="eyebrow">Slip</span><strong class="mono">{{ state.slipPct }}<small>%</small></strong></div>
          <div class="mob-stat"><span class="eyebrow">Pitch</span><strong class="mono">{{ state.pitchDeg.toFixed(1) }}°</strong></div>
          <div class="mob-stat"><span class="eyebrow">Roll</span><strong class="mono">{{ state.rollDeg.toFixed(1) }}°</strong></div>
          <div class="mob-stat"><span class="eyebrow">Sinkage</span><strong class="mono">{{ state.sinkageMm }}<small>mm</small></strong></div>
          <div class="mob-stat"><span class="eyebrow">Damage</span><strong class="mono">{{ state.damagePct }}<small>%</small></strong></div>
        </div>

        <!-- sensors -->
        <div v-else-if="drawerTab === 'sensors'" class="mob-sensor-list">
          <div v-for="s in sensorRows" :key="s.id" class="mob-sensor">
            <span class="mob-sensor__icon">{{ s.icon }}</span>
            <div class="mob-sensor__meta">
              <strong>{{ s.label }}</strong>
              <span class="text-lo">{{ s.note }}</span>
            </div>
            <span class="badge" :class="`badge--${s.badgeTone}`">{{ s.badgeLabel }}</span>
          </div>
          <div class="mob-sensor-actions">
            <button class="btn btn--sm btn--primary" @click="enableGyro">Enable 200 Hz Gyro</button>
            <button class="btn btn--sm" @click="calibrate">Recalibrate</button>
            <button class="btn btn--sm" @click="toggleHaptics">{{ state.hapticsOn ? 'Disable' : 'Enable' }} Haptics</button>
            <button class="btn btn--sm" @click="toggleAudio">{{ state.audioOn ? 'Mute' : 'Unmute' }}</button>
          </div>
        </div>

        <!-- steering -->
        <div v-else class="mob-steer-modes">
          <button
            v-for="m in steerModes"
            :key="m.id"
            class="mob-mode"
            :class="{ 'is-active': steerMode === m.id }"
            @click="steerMode = m.id"
          >
            <span class="mob-mode__icon">{{ m.icon }}</span>
            <div>
              <strong>{{ m.label }}</strong>
              <span class="text-lo">{{ m.blurb }}</span>
            </div>
          </button>
          <p class="mob-hint mono">
            Current: {{ INPUT_SOURCES[steerMode === 'gyro' ? 'gyro' : 'touch'].label }} ·
            {{ steerMode === 'gyro' ? 'disabled=sim' : 'live' }} on this device
          </p>
        </div>
      </div>
    </transition>

    <!-- ============================================================ CONTROLS -->
    <div class="mob-controls">
      <!-- steering -->
      <div class="mob-wheel-wrap">
        <div
          class="mob-wheel"
          @pointerdown="ui.mobileHudCompact = false"
          @pointermove="(e) => { const r = e.currentTarget.getBoundingClientRect(); input.setTouchSteer(clamp((e.clientX - (r.left + r.width / 2)) / (r.width / 2), -1, 1)) }"
          @pointerup="input.setTouchSteer(0)"
          @pointercancel="input.setTouchSteer(0)"
        >
          <svg viewBox="0 0 120 120" :style="{ transform: `rotate(${wheelRotation}deg)` }">
            <circle cx="60" cy="60" r="52" fill="none" stroke="var(--border)" stroke-width="10" />
            <circle cx="60" cy="60" r="52" fill="none" stroke="var(--accent)" stroke-width="1.6" opacity="0.35" />
            <line x1="60" y1="60" x2="60" y2="12" stroke="var(--text-mid)" stroke-width="6" stroke-linecap="round" />
            <line x1="60" y1="60" x2="18" y2="84" stroke="var(--text-mid)" stroke-width="6" stroke-linecap="round" />
            <line x1="60" y1="60" x2="102" y2="84" stroke="var(--text-mid)" stroke-width="6" stroke-linecap="round" />
            <circle cx="60" cy="60" r="14" fill="var(--bg-panel-solid)" stroke="var(--accent)" stroke-width="2" />
            <circle cx="60" cy="60" r="4" fill="var(--accent)" />
          </svg>
        </div>
        <span class="mob-wheel-label mono">{{ steerMode }}</span>
      </div>

      <!-- gear + widgets -->
      <div class="mob-mid">
        <button class="mob-shift" @click="shift(1)">▲</button>
        <button class="mob-shift" @click="shift(-1)">▼</button>
        <button class="mob-chip" :class="{ 'is-on': state.jake }" @click="props.core.toggleJake()">J</button>
        <button class="mob-chip" :class="{ 'is-on': state.diffLocked }" @click="props.core.toggleDiff()">D</button>
        <button class="mob-chip" :class="{ 'is-on': state.autopilot }" @click="props.core.toggleAutopilot()">🤖</button>
      </div>

      <!-- pedals -->
      <div class="mob-pedals">
        <button
          class="mob-pedal mob-pedal--brake"
          @pointerdown="input.setTouchPedals(0, 1)"
          @pointerup="input.setTouchPedals(0, 0)"
          @pointerleave="input.setTouchPedals(0, 0)"
        >
          <span>BRAKE</span>
        </button>
        <button
          class="mob-pedal mob-pedal--gas"
          @pointerdown="input.setTouchPedals(1, 0)"
          @pointerup="input.setTouchPedals(0, 0)"
          @pointerleave="input.setTouchPedals(0, 0)"
        >
          <span>THROTTLE</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mob {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 25;
  font-size: 11px;
}

.mob > * { pointer-events: auto; }

/* ---------------------------------------------------------------- top pill */

.mob-top {
  position: absolute;
  top: calc(6px + var(--safe-top));
  left: calc(6px + var(--safe-left));
  right: calc(6px + var(--safe-right));
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 14px;
  background: color-mix(in srgb, var(--bg-deep) 74%, transparent);
  border: 1px solid var(--border-lo);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}

.mob-speed { display: flex; align-items: baseline; gap: 2px; }
.mob-speed__val { font-size: 22px; font-weight: 800; letter-spacing: -0.05em; color: var(--text-hi); }
.mob-speed__unit { font-size: 8px; color: var(--text-lo); letter-spacing: 0.1em; }

.mob-gear {
  min-width: 28px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--accent-soft);
  border: 1px solid var(--border-hi);
  font-size: 13px;
  font-weight: 800;
  color: var(--accent);
}

.mob-pills { display: flex; gap: 3px; flex: 1 1 auto; overflow: hidden; }
.mob-pills .badge { font-size: 8px; height: 16px; padding: 0 5px; }

.mob-icon-btn {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  font-size: 13px;
  background: var(--bg-inset);
  border: 1px solid var(--border-lo);
}

/* ------------------------------------------------------------ sensor strip */

.mob-sensors {
  position: absolute;
  top: calc(48px + var(--safe-top));
  left: calc(6px + var(--safe-left));
  right: calc(6px + var(--safe-right));
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border-radius: 11px;
  background: color-mix(in srgb, var(--bg-deep) 62%, transparent);
  border: 1px solid var(--border-lo);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  overflow: hidden;
}

.mob-sensors .badge { font-size: 8px; height: 16px; }

.mob-dps { margin-left: auto; font-size: 8.5px; white-space: nowrap; }

/* ------------------------------------------------------------------ drawer */

.mob-drawer {
  position: absolute;
  left: calc(4px + var(--safe-left));
  right: calc(4px + var(--safe-right));
  bottom: calc(150px + var(--safe-bottom));
  max-height: 46vh;
  padding: 8px 10px 12px;
  border-radius: 20px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: color-mix(in srgb, var(--bg-deep) 86%, transparent);
  border: 1px solid var(--border);
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
}

.mob-drawer__handle {
  width: 34px;
  height: 3px;
  border-radius: 99px;
  background: var(--border-hi);
  margin: 0 auto 2px;
}

.mob-drawer__tabs { width: 100%; }
.mob-drawer__tabs .seg__btn { flex: 1 1 auto; text-align: center; font-size: 10px; }

.mob-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; }

.mob-stat {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 6px;
  border-radius: 9px;
  background: var(--bg-inset);
  border: 1px solid var(--border-lo);
}

.mob-stat strong { font-size: 13px; font-weight: 700; }
.mob-stat small { font-size: 7px; color: var(--text-lo); margin-left: 1px; }

.mob-sensor-list { display: flex; flex-direction: column; gap: 4px; max-height: 24vh; overflow: auto; }

.mob-sensor {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 7px;
  border-radius: 8px;
  background: var(--bg-inset);
}

.mob-sensor__icon { font-size: 13px; flex: none; }
.mob-sensor__meta { flex: 1 1 auto; display: flex; flex-direction: column; min-width: 0; }
.mob-sensor__meta strong { font-size: 10px; }
.mob-sensor__meta span { font-size: 8.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mob-sensor .badge { font-size: 7.5px; height: 15px; padding: 0 4px; flex: none; }

.mob-sensor-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.mob-sensor-actions .btn { font-size: 10px; min-height: 26px; padding: 3px 8px; }

.mob-steer-modes { display: flex; flex-direction: column; gap: 5px; }
.mob-mode {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px;
  border-radius: 9px;
  border: 1px solid var(--border-lo);
  background: var(--bg-inset);
  text-align: left;
}
.mob-mode.is-active { border-color: var(--accent); background: var(--accent-soft); }
.mob-mode__icon { font-size: 16px; }
.mob-mode strong { display: block; font-size: 10.5px; }
.mob-mode span { font-size: 8.5px; color: var(--text-lo); }
.mob-hint { font-size: 8.5px; color: var(--text-lo); }

/* ---------------------------------------------------------------- controls */

.mob-controls {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(6px + var(--safe-bottom));
  height: 146px;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  padding: 0 10px;
  pointer-events: none;
}

.mob-controls > * { pointer-events: auto; }

.mob-wheel-wrap { display: flex; flex-direction: column; align-items: center; gap: 3px; }

.mob-wheel {
  width: 104px;
  height: 104px;
  touch-action: none;
  filter: drop-shadow(0 8px 22px rgba(0, 0, 0, 0.7));
}

.mob-wheel svg { width: 100%; height: 100%; transition: transform 90ms linear; }

.mob-wheel-label {
  font-size: 7.5px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--text-lo);
}

.mob-mid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  align-self: center;
  margin-bottom: 22px;
}

.mob-shift, .mob-chip {
  width: 34px;
  height: 26px;
  border-radius: 8px;
  font-size: 11px;
  font-weight: 800;
  color: var(--text-mid);
  background: color-mix(in srgb, var(--bg-deep) 74%, transparent);
  border: 1px solid var(--border-lo);
  backdrop-filter: blur(8px);
}

.mob-chip { font-size: 10px; }
.mob-chip.is-on { color: var(--accent); border-color: var(--border-hi); background: var(--accent-soft); }

.mob-pedals { display: flex; gap: 7px; align-items: flex-end; }

.mob-pedal {
  width: 58px;
  height: 76px;
  border-radius: 14px;
  font-size: 8px;
  font-weight: 800;
  letter-spacing: 0.1em;
  color: var(--text-hi);
  background: color-mix(in srgb, var(--bg-deep) 76%, transparent);
  border: 1px solid var(--border);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  touch-action: none;
  transition: transform var(--dur-fast), background var(--dur-fast);
}

.mob-pedal:active { transform: scale(0.95); }
.mob-pedal--gas:active { background: var(--accent-ok-soft); border-color: var(--accent-ok); }
.mob-pedal--brake:active { background: var(--accent-danger-soft); border-color: var(--accent-danger); }

@media (max-height: 700px) {
  .mob-controls { height: 128px; }
  .mob-wheel { width: 88px; height: 88px; }
  .mob-pedal { width: 50px; height: 66px; }
  .mob-drawer { bottom: calc(132px + var(--safe-bottom)); }
}
</style>
