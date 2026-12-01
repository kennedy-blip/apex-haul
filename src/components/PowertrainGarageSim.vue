<script setup>
/**
 * APEX-HAUL: OVERLAND — PowertrainGarageSim
 * Dyno bench, ECU/tyre/suspension tuning, CTIS presets, snorkel depth rating
 * and paint shop. Every slider writes straight through to the live engine or
 * the IndexedDB garage build so the rig you tune on the bench is the rig you
 * drive on the trail.
 */
import { computed, reactive, ref, watch } from 'vue'
import { clamp, kwToHp, nmToLbFt, fmtMoney } from '../engines/mathCore.js'
import { VEHICLE_LIST, TIRE_COMPOUND_LIST, PAINT_SCHEMES, SNORKEL_OPTIONS, getVehicle } from '../engines/vehicleConfigs.js'

const props = defineProps({ core: { type: Object, required: true } })
const emit = defineEmits(['close'])

const { state } = props.core
const tab = ref('dyno')
const vehicle = computed(() => props.core.engine.value?.spec ?? getVehicle(state.vehicleId))

const build = reactive({
  compound: state.compound,
  ctisPsi: state.ctisPsi,
  paint: state.paint,
  snorkel: state.snorkel,
  tune: 'stock',
  turboKPa: 0,
  suspension: 50,
})

watch(
  () => props.core.state.compound,
  (v) => (build.compound = v)
)
watch(
  () => props.core.state.snorkel,
  (v) => (build.snorkel = v)
)

/* ------------------------------------------------------------------- dyno */

const dynoRunning = ref(false)
const dynoTargetRpm = ref(1200)
const dynoHistory = ref([])
let dynoRaf = 0

const TUNE_PRESETS = [
  { id: 'stock', label: 'Stock', torque: 1, boost: 0, fuel: 1, blurb: 'Factory calibration. Warranty intact.' },
  { id: 'tow', label: 'Heavy Tow', torque: 1.18, boost: 0.1, fuel: 1.14, blurb: '+18 % low-RPM torque, cooler EGTs, burns more fuel.' },
  { id: 'economy', label: 'Expedition Eco', torque: 0.94, boost: -0.05, fuel: 0.86, blurb: 'Softer spool for 14 % better fuel range.' },
  { id: 'race', label: 'Dyno Race', torque: 1.32, boost: 0.28, fuel: 1.38, blurb: 'Maximum boost and timing. Head gaskets sold separately.' },
]

const dynoCurve = computed(() => {
  const e = vehicle.value?.engine
  if (!e) return []
  const tune = TUNE_PRESETS.find((t) => t.id === build.tune) ?? TUNE_PRESETS[0]
  const points = []
  for (let rpm = 600; rpm <= (e.governorRpm ?? e.redlineRpm); rpm += 100) {
    const n = clamp((rpm - e.idleRpm) / (e.redlineRpm - e.idleRpm), 0, 1)
    // Torque plateaus near peak-torque RPM and falls off above it.
    const peak = 1 - Math.pow(clamp((rpm - (e.peakTorqueRpm ?? 1800)) / 2400, 0, 1), 1.7) * 0.42
    const low = 0.55 + 0.45 * Math.pow(n, 0.55)
    const nm = e.peakTorqueNm * clamp(peak * low, 0, 1.2) * tune.torque * (1 - (build.turboKPa / 400))
    const kw = (nm * rpm * Math.PI * 2) / 60 / 1000
    points.push({ rpm, nm, kw })
  }
  return points
})

const peakTorque = computed(() => dynoCurve.value.reduce((m, p) => Math.max(m, p.nm), 0))
const peakPower = computed(() => dynoCurve.value.reduce((m, p) => Math.max(m, p.kw), 0))

function curvePath(metric, w = 260, h = 90) {
  const pts = dynoCurve.value
  if (!pts.length) return ''
  const maxY = Math.max(...pts.map((p) => p[metric])) * 1.08
  return pts
    .map((p, i) => {
      const x = (i / (pts.length - 1)) * w
      const y = h - (p[metric] / maxY) * h
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

function runDyno() {
  if (dynoRunning.value) return
  dynoRunning.value = true
  dynoHistory.value = []
  const t0 = performance.now()
  const sweep = () => {
    const t = (performance.now() - t0) / 1000
    const rpm = vehicle.value.engine.idleRpm + t * 3200
    dynoTargetRpm.value = Math.min(vehicle.value.engine.governorRpm ?? vehicle.value.engine.redlineRpm, rpm)
    dynoHistory.value.push({ t, rpm: dynoTargetRpm.value })
    if (t < 0.85) dynoRaf = requestAnimationFrame(sweep)
    else dynoRunning.value = false
  }
  dynoRaf = requestAnimationFrame(sweep)
}

/* ------------------------------------------------------------------ apply */

async function saveBuild() {
  await props.core.applyBuild(state.vehicleId, { ...build })
}

function applyCompound(id) {
  build.compound = id
  const eng = props.core.engine.value
  if (eng) {
    eng.compoundId = id
    props.core.state.compound = id
  }
  props.core.toast(`Tyres — ${TIRE_COMPOUND_LIST.find((t) => t.id === id)?.label}`, 'info', 2000)
}

function applyPaint(id) {
  build.paint = id
  const eng = props.core.engine.value
  if (eng) {
    eng.paint = id
    props.core.state.paint = id
    props.core.renderer.value?.buildVehicle?.(eng)
  }
}

function applySnorkel(id) {
  build.snorkel = id
  const eng = props.core.engine.value
  if (eng) {
    eng.snorkelId = id
    props.core.state.snorkel = id
  }
  const opt = SNORKEL_OPTIONS.find((s) => s.id === id)
  props.core.toast(`Snorkel — ${opt?.label} · rated ${opt?.intakeHeight?.toFixed(2)} m`, 'info', 2600)
}

function setCtis(v) {
  build.ctisPsi = Number(v)
  props.core.setCtis(Number(v))
}

async function swapVehicle(id) {
  const res = await props.core.switchVehicle(id)
  if (!res.ok) props.core.toast(`Cannot swap — ${res.reason}`, 'warn', 2600)
}

const cost = computed(() => {
  const compound = TIRE_COMPOUND_LIST.find((t) => t.id === build.compound)
  const paint = PAINT_SCHEMES.find((p) => p.id === build.paint)
  return 4800 + (compound?.wearPerKm ?? 1) * 640 + (paint ? 2200 : 0) + (build.tune === 'race' ? 9200 : 0)
})

const spec = computed(() => {
  const v = vehicle.value
  if (!v) return null
  return [
    { label: 'Layout', value: v.engine.layout },
    { label: 'Displacement', value: `${v.engine.displacementL} L` },
    { label: 'Cylinders', value: v.engine.cylinders },
    { label: 'Peak torque', value: `${v.engine.peakTorqueNm} Nm / ${Math.round(nmToLbFt(v.engine.peakTorqueNm))} lb·ft` },
    { label: 'Peak power', value: `${v.engine.peakPowerKw} kW / ${Math.round(kwToHp(v.engine.peakPowerKw))} hp` },
    { label: 'Redline', value: `${v.engine.redlineRpm} rpm` },
    { label: 'Turbo max', value: `${v.engine.turboMaxKPa} kPa` },
    { label: 'Gearbox', value: v.gearbox.name },
    { label: 'Mass', value: `${v.massKg.toLocaleString('en-US')} kg` },
    { label: 'Wheelbase', value: `${v.wheelbaseM} m` },
    { label: 'Axles', value: `${v.axles.length} (${v.awdModes.join(' / ')})` },
    { label: 'Snorkel rated', value: `${(SNORKEL_OPTIONS.find((s) => s.id === build.snorkel)?.intakeHeight ?? 1.05).toFixed(2)} m` },
  ]
})

const snorkelDepth = computed(() => SNORKEL_OPTIONS.find((s) => s.id === build.snorkel)?.intakeHeight ?? 1.05)
const ctisRange = computed(() => ({ min: vehicle.value?.tires?.minPsi ?? 9, max: vehicle.value?.tires?.maxPsi ?? 120 }))
const ctisPct = computed(() => {
  const { min, max } = ctisRange.value
  return Math.round(((build.ctisPsi - min) / (max - min)) * 100)
})
</script>

<template>
  <div class="garage">
    <div class="seg garage__tabs">
      <button class="seg__btn" :class="{ 'is-active': tab === 'dyno' }" @click="tab = 'dyno'">📈 Dyno</button>
      <button class="seg__btn" :class="{ 'is-active': tab === 'tune' }" @click="tab = 'tune'">🎛️ Tune</button>
      <button class="seg__btn" :class="{ 'is-active': tab === 'fleet' }" @click="tab = 'fleet'">🚚 Fleet</button>
    </div>

    <!-- ============================================================= DYNO -->
    <template v-if="tab === 'dyno'">
      <div class="garage-card">
        <div class="row row--between">
          <div>
            <span class="eyebrow">Dyno bench</span>
            <div class="dyno-nums mono">
              <div><strong class="text-accent">{{ Math.round(peakTorque) }}</strong> Nm peak</div>
              <div><strong class="text-amber">{{ peakPower.toFixed(0) }}</strong> kW peak</div>
            </div>
          </div>
          <button class="btn btn--primary btn--sm" :disabled="dynoRunning" @click="runDyno">
            {{ dynoRunning ? 'Sweeping…' : '▶ Run Pull' }}
          </button>
        </div>

        <svg viewBox="0 0 260 96" class="dyno-svg" preserveAspectRatio="none">
          <defs>
            <linearGradient id="dyno-nm" x1="0" x2="1">
              <stop offset="0%" stop-color="var(--accent)" />
              <stop offset="100%" stop-color="var(--accent-violet)" />
            </linearGradient>
            <linearGradient id="dyno-kw" x1="0" x2="1">
              <stop offset="0%" stop-color="var(--accent-amber)" />
              <stop offset="100%" stop-color="var(--accent-ok)" />
            </linearGradient>
          </defs>
          <g stroke="var(--border-lo)" stroke-width="0.5">
            <line v-for="i in 4" :key="i" x1="0" :y1="i * 18" x2="260" :y2="i * 18" />
          </g>
          <path :d="curvePath('nm')" fill="none" stroke="url(#dyno-nm)" stroke-width="2" />
          <path :d="curvePath('kw')" fill="none" stroke="url(#dyno-kw)" stroke-width="2" stroke-dasharray="4 3" />
        </svg>
        <div class="row row--between dyno-legend mono">
          <span class="text-accent">— torque</span>
          <span class="text-amber">-- power</span>
          <span class="text-lo">rpm 600 – {{ vehicle?.engine.governorRpm }}</span>
        </div>
      </div>

      <div class="garage-card">
        <span class="eyebrow">Tune presets</span>
        <div class="tune-grid">
          <button
            v-for="t in TUNE_PRESETS"
            :key="t.id"
            class="tune-card"
            :class="{ 'is-active': build.tune === t.id }"
            @click="build.tune = t.id"
          >
            <strong>{{ t.label }}</strong>
            <span class="tune-blurb">{{ t.blurb }}</span>
          </button>
        </div>
      </div>

      <div class="garage-card">
        <span class="eyebrow">Spec sheet</span>
        <dl class="spec-grid">
          <template v-for="s in spec" :key="s.label">
            <dt>{{ s.label }}</dt>
            <dd class="mono">{{ s.value }}</dd>
          </template>
        </dl>
      </div>
    </template>

    <!-- ============================================================= TUNE -->
    <template v-else-if="tab === 'tune'">
      <div class="garage-card">
        <div class="row row--between">
          <span class="eyebrow">Tyres</span>
          <span class="mono text-lo">{{ build.compound }}</span>
        </div>
        <div class="tyre-list">
          <button
            v-for="t in TIRE_COMPOUND_LIST"
            :key="t.id"
            class="tyre"
            :class="{ 'is-active': build.compound === t.id }"
            @click="applyCompound(t.id)"
          >
            <strong>{{ t.label }}</strong>
            <span class="tyre-meta mono">μ {{ t.mu }} · lug {{ (t.lugDepth * 1000).toFixed(0) }}mm</span>
          </button>
        </div>
      </div>

      <div class="garage-card">
        <div class="row row--between">
          <span class="eyebrow">CTIS pressure</span>
          <span class="mono text-accent">{{ build.ctisPsi }} PSI · {{ ctisPct }}%</span>
        </div>
        <input
          class="range"
          type="range"
          :min="ctisRange.min"
          :max="ctisRange.max"
          :value="build.ctisPsi"
          :style="{ '--fill': ctisPct + '%' }"
          @input="setCtis($event.target.value)"
        />
        <div class="row row--between seal-meta mono">
          <span>min {{ ctisRange.min }}</span>
          <span class="text-lo">{{ build.ctisPsi <= 20 ? '+65% patch width' : 'highway pressure' }}</span>
          <span>max {{ ctisRange.max }}</span>
        </div>
      </div>

      <div class="garage-card">
        <span class="eyebrow">Intake / snorkel</span>
        <div class="snorkel-list">
          <button
            v-for="s in SNORKEL_OPTIONS"
            :key="s.id"
            class="snorkel"
            :class="{ 'is-active': build.snorkel === s.id }"
            @click="applySnorkel(s.id)"
          >
            <strong>{{ s.label }}</strong>
            <span class="mono text-lo">water {{ s.intakeHeight.toFixed(2) }} m</span>
          </button>
        </div>
        <p class="seal-meta mono">Deepest safe ford on this intake: {{ snorkelDepth.toFixed(2) }} m. Beyond that the engine hydrolocks.</p>
      </div>

      <div class="garage-card">
        <span class="eyebrow">Paint</span>
        <div class="paint-grid">
          <button
            v-for="p in PAINT_SCHEMES"
            :key="p.id"
            class="paint"
            :class="{ 'is-active': build.paint === p.id }"
            :title="p.label"
            @click="applyPaint(p.id)"
          >
            <span
              class="paint-swatch"
              :style="{ background: `rgb(${p.body.map((c) => Math.round(c * 255)).join(',')})` }"
            />
            <span class="paint-label">{{ p.label }}</span>
          </button>
        </div>
      </div>

      <div class="garage-card garage-card--foot">
        <div class="row row--between">
          <span class="mono">Build cost <strong class="text-ok">{{ fmtMoney(cost) }}</strong></span>
          <button class="btn btn--primary" @click="saveBuild">💾 Save Build</button>
        </div>
      </div>
    </template>

    <!-- ============================================================ FLEET -->
    <template v-else>
      <div class="garage-card">
        <span class="eyebrow">Fleet roster</span>
        <button
          v-for="v in VEHICLE_LIST"
          :key="v.id"
          class="fleet-row"
          :class="{ 'is-active': state.vehicleId === v.id }"
          @click="swapVehicle(v.id)"
        >
          <span class="fleet-icon">{{ v.icon ?? '🚚' }}</span>
          <div class="fleet-meta">
            <strong>{{ v.name }}</strong>
            <span class="mono text-lo">{{ v.axles.length }}×{{ v.axles.length * 2 }} · {{ (v.massKg / 1000).toFixed(1) }} t · {{ v.engine.peakPowerKw }} kW</span>
          </div>
          <span v-if="state.vehicleId === v.id" class="badge badge--accent">ACTIVE</span>
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.garage { display: flex; flex-direction: column; gap: 10px; }

.garage__tabs { width: 100%; }
.garage__tabs .seg__btn { flex: 1 1 auto; text-align: center; }

.garage-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--radius);
  background: var(--bg-inset);
  border: 1px solid var(--border-lo);
}

.garage-card--foot { background: var(--accent-soft); border-color: var(--border-hi); }

.dyno-nums { display: flex; gap: 14px; font-size: 12px; margin-top: 2px; }
.dyno-nums strong { font-size: 18px; }

.dyno-svg { width: 100%; height: 96px; }
.dyno-legend { font-size: 9px; }

.tune-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }

.tune-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 9px;
  border-radius: 9px;
  border: 1px solid var(--border-lo);
  background: var(--bg-panel-solid);
  text-align: left;
  transition: all var(--dur-fast);
}
.tune-card strong { font-size: 11.5px; }
.tune-card:hover { border-color: var(--border-hi); }
.tune-card.is-active { border-color: var(--accent); background: var(--accent-soft); }
.tune-blurb { font-size: 9.5px; color: var(--text-lo); line-height: 1.35; }

.spec-grid {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 12px;
  margin: 0;
  font-size: 11px;
}
.spec-grid dt { color: var(--text-lo); }
.spec-grid dd { margin: 0; text-align: right; color: var(--text-hi); }

.tyre-list, .snorkel-list { display: flex; flex-direction: column; gap: 5px; }

.tyre, .snorkel {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid var(--border-lo);
  background: var(--bg-panel-solid);
  text-align: left;
  transition: all var(--dur-fast);
}
.tyre strong, .snorkel strong { font-size: 11px; font-weight: 600; }
.tyre:hover, .snorkel:hover { border-color: var(--border-hi); }
.tyre.is-active, .snorkel.is-active { border-color: var(--accent); background: var(--accent-soft); }
.tyre-meta { font-size: 9px; color: var(--text-lo); white-space: nowrap; }

.seal-meta { font-size: 9.5px; color: var(--text-lo); line-height: 1.5; }

.paint-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 6px; }

.paint {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 6px;
  border-radius: 9px;
  border: 1px solid var(--border-lo);
  transition: all var(--dur-fast);
}
.paint.is-active { border-color: var(--accent); background: var(--accent-soft); }
.paint-swatch { width: 100%; height: 22px; border-radius: 6px; border: 1px solid rgba(255, 255, 255, 0.12); }
.paint-label { font-size: 8.5px; color: var(--text-lo); text-align: center; line-height: 1.2; }

.fleet-row {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 9px;
  border-radius: 10px;
  border: 1px solid var(--border-lo);
  background: var(--bg-panel-solid);
  text-align: left;
  transition: all var(--dur-fast);
}
.fleet-row:hover { border-color: var(--border-hi); }
.fleet-row.is-active { border-color: var(--accent); background: var(--accent-soft); }
.fleet-icon { font-size: 19px; }
.fleet-meta { flex: 1 1 auto; display: flex; flex-direction: column; }
.fleet-meta strong { font-size: 11.5px; }
.fleet-meta .mono { font-size: 9.5px; }
</style>
