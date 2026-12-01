<script setup>
/**
 * APEX-HAUL: OVERLAND — OverlandFreightDispatch
 * The ten open-world infrastructure contracts, the terrain-weighted A* route
 * plan, live payout quotes, and the AI wingman convoy radio (UI buttons or
 * simulated CB-radio voice commands).
 */
import { computed, reactive, ref } from 'vue'
import { clamp, fmtMoney, fmtDuration } from '../engines/mathCore.js'
import { CONTRACTS, MATERIALS, REGIONS, CONVOY_COMMANDS, CONTRACT_BY_ID } from '../engines/freightEconomyConvoyEngine.js'
import { LANDMARKS } from '../engines/terrainField.js'

const props = defineProps({ core: { type: Object, required: true } })
const emit = defineEmits(['close'])

const { state } = props.core
const filter = ref('all')
const selectedId = ref(CONTRACTS[0].id)
const quoteCache = reactive({})
const routePreview = ref(null)
const planning = ref(false)
const radioOpen = ref(true)

function contracts() {
  const d = props.core.dispatch.value
  const list = d ? d.available() : CONTRACTS.map((c) => ({ ...c, quote: null, completed: false }))
  return list
}

const contractList = computed(() => {
  const list = contracts()
  if (filter.value === 'hero') return list.filter((c) => c.hero)
  if (filter.value === 'open') return list.filter((c) => !c.completed)
  if (filter.value === 'done') return list.filter((c) => c.completed)
  return list
})

const selected = computed(() => CONTRACT_BY_ID[selectedId.value] ?? CONTRACTS[0])

const quote = computed(() => {
  if (quoteCache[selectedId.value]) return quoteCache[selectedId.value]
  return props.core.quoteContract(selectedId.value)
})

const isActive = computed(() => state.activeContract?.id === selectedId.value)

const fromLandmark = computed(() => LANDMARKS.find((l) => l.id === selected.value.from))
const toLandmark = computed(() => LANDMARKS.find((l) => l.id === selected.value.to))

const cargoList = computed(() =>
  (selected.value.cargo ?? []).map((id) => MATERIALS[id]).filter(Boolean)
)

const canAccept = computed(() => {
  const d = props.core.dispatch.value
  if (!d) return { ok: false, reasons: ['Not booted'] }
  return d.economy.canAccept(selected.value, {
    role: state.role,
    vehicleId: state.vehicleId,
    completed: [...d.completed],
  })
})

function plan() {
  planning.value = true
  const t0 = performance.now()
  const route = props.core.planContractRoute(selectedId.value)
  planning.value = false
  routePreview.value = route ? { ...route, elapsedMs: Math.round(performance.now() - t0) } : null
  if (route) props.core.toast(`A* route — ${route.distanceKm.toFixed(1)} km · ${route.nodes ?? 0} nodes · ${route.ms ?? 0} ms`, 'ok', 3200)
}

function accept() {
  const res = props.core.acceptContract(selectedId.value)
  if (res.ok) routePreview.value = res.route ?? routePreview.value
}

const wingman = computed(() => props.core.dispatch.value?.wingman ?? null)
const wingmanSnap = computed(() => state.wingman)

function radio(cmdId) {
  props.core.wingmanCommand(cmdId, 'ui-button')
}

const radioLog = computed(() => wingman.value?.radioLog?.slice(0, 6) ?? [])

const voiceCommand = ref('')
function sendVoice() {
  const text = voiceCommand.value.trim().toLowerCase()
  if (!text) return
  const map = {
    'tandem winch': 'tandem_winch',
    winch: 'tandem_winch',
    push: 'push_behind',
    refuel: 'refuel',
    fuel: 'refuel',
    hold: 'hold',
    stop: 'hold',
    follow: 'follow',
  }
  const match = Object.keys(map).find((k) => text.includes(k))
  if (match) {
    radio(map[match])
    props.core.audio.value?.playCbChirp()
  } else {
    props.core.toast('CB-radio: command not recognised. Try “tandem winch”, “push”, “refuel” or “hold”.', 'warn', 2800)
  }
  voiceCommand.value = ''
}

const progressPct = computed(() => Math.round(state.contractProgress ?? 0))

const regionMeta = computed(() => {
  const d = props.core.dispatch.value
  const reg = d?.economy?.regionFor?.(selected.value.to)
  return REGIONS[reg] ?? REGIONS.timberland
})
</script>

<template>
  <div class="freight">
    <div class="row row--between">
      <div class="seg">
        <button class="seg__btn" :class="{ 'is-active': filter === 'all' }" @click="filter = 'all'">All</button>
        <button class="seg__btn" :class="{ 'is-active': filter === 'hero' }" @click="filter = 'hero'">Hero</button>
        <button class="seg__btn" :class="{ 'is-active': filter === 'open' }" @click="filter = 'open'">Open</button>
        <button class="seg__btn" :class="{ 'is-active': filter === 'done' }" @click="filter = 'done'">Done</button>
      </div>
      <span class="mono text-lo">{{ contracts().filter((c) => c.completed).length }}/{{ CONTRACTS.length }}</span>
    </div>

    <!-- Contract list -->
    <ul class="contract-list scroll">
      <li
        v-for="c in contractList"
        :key="c.id"
        class="contract"
        :class="{ 'is-active': selectedId === c.id, 'is-done': c.completed }"
        @click="selectedId = c.id"
      >
        <span class="contract__index mono">{{ String(c.index).padStart(2, '0') }}</span>
        <div class="contract__body">
          <strong class="contract__title">{{ c.title }}</strong>
          <span class="contract__meta mono">{{ c.hero ? '★ hero' : 'recurring' }} · {{ c.distanceKm }} km · D{{ c.difficulty }}</span>
        </div>
        <span class="contract__payout mono">{{ fmtMoney(c.quote?.total ?? c.payout) }}</span>
      </li>
    </ul>

    <!-- Selected contract -->
    <div class="garage-card">
      <div class="row row--between">
        <div>
          <span class="eyebrow">Contract {{ String(selected.index).padStart(2, '0') }}</span>
          <h3 class="detail-title">{{ selected.title }}</h3>
        </div>
        <span v-if="selected.hero" class="badge badge--accent">HERO</span>
        <span v-if="isActive" class="badge badge--sim">ACTIVE</span>
      </div>
      <p class="detail-brief">{{ selected.brief }}</p>

      <div class="route-strip mono">
        <span>{{ fromLandmark?.icon }} {{ fromLandmark?.name }}</span>
        <span class="route-arrow">→</span>
        <span>{{ toLandmark?.icon }} {{ toLandmark?.name }}</span>
      </div>

      <div class="cargo-row">
        <span v-for="m in cargoList" :key="m.id" class="cargo-chip">{{ m.icon }} {{ m.label }}</span>
      </div>

      <div class="quote-grid mono">
        <div><span class="label">Payout</span><strong class="text-ok">{{ fmtMoney(quote?.total ?? selected.payout) }}</strong></div>
        <div><span class="label">XP</span><strong>{{ selected.xp }}</strong></div>
        <div><span class="label">Distance</span><strong>{{ selected.distanceKm }} km</strong></div>
        <div><span class="label">Region</span><strong>{{ regionMeta.label }}</strong></div>
      </div>

      <p class="detail-note mono">⚠ {{ selected.terrainNote }}</p>

      <ul v-if="!canAccept.ok" class="lock-reasons">
        <li v-for="r in canAccept.reasons" :key="r" class="text-warn">🔒 {{ r }}</li>
      </ul>

      <div class="btn-grid">
        <button class="btn" :disabled="planning" @click="plan">{{ planning ? 'Planning…' : '🚧 Route Plan' }}</button>
        <button class="btn btn--primary" :disabled="!canAccept.ok || !!state.activeContract" @click="accept">✔ Accept</button>
      </div>

      <div v-if="routePreview" class="route-preview mono">
        <span class="eyebrow">A* result</span>
        <div>{{ routePreview.distanceKm?.toFixed(1) }} km · {{ routePreview.nodes ?? 0 }} nodes · {{ routePreview.ms ?? routePreview.elapsedMs }} ms</div>
        <div class="text-lo">max slope {{ routePreview.maxSlopeDeg?.toFixed(0) ?? '—' }}° · {{ routePreview.waterCrossings ?? 0 }} ford(s)</div>
      </div>

      <div v-if="isActive" class="active-progress">
        <div class="row row--between mono"><span>Delivery progress</span><span>{{ progressPct }}%</span></div>
        <div class="meter"><div class="meter__fill" :style="{ width: progressPct + '%' }" /></div>
        <button class="btn btn--danger btn--sm" @click="props.core.abandonContract()">Abandon</button>
      </div>
    </div>

    <!-- Convoy radio -->
    <div class="garage-card">
      <div class="row row--between">
        <span class="eyebrow">Convoy radio (CB)</span>
        <button class="btn btn--sm btn--ghost" @click="radioOpen = !radioOpen">{{ radioOpen ? '▾' : '▸' }}</button>
      </div>
      <template v-if="radioOpen">
        <div v-if="!wingman" class="empty mono">Accept a contract to spawn the AI wingman convoy.</div>
        <template v-else>
          <div class="wingman strip mono">
            <span>{{ wingmanSnap?.state ?? 'IDLE' }}</span>
            <span>{{ (wingmanSnap?.distance ?? 0) ? '' : '' }}{{ wingmanSnap?.speedKmh?.toFixed(0) ?? 0 }} km/h</span>
            <span>fuel {{ wingmanSnap?.fuelPct?.toFixed(0) ?? 0 }}%</span>
            <span v-if="wingmanSnap?.tensionKn > 1" class="text-amber">{{ wingmanSnap.tensionKn.toFixed(0) }} kN</span>
          </div>
          <div class="radio-grid">
            <button v-for="c in CONVOY_COMMANDS" :key="c.id" class="btn btn--sm" :class="{ 'is-on': wingmanSnap?.command === c.id }" @click="radio(c.id)">
              {{ c.icon }} {{ c.label }}
            </button>
          </div>
          <div class="voice-bar">
            <input v-model="voiceCommand" class="input" placeholder="🎙️ CB: 'tandem winch' / 'push' / 'refuel' / 'hold'" @keyup.enter="sendVoice" />
            <button class="btn btn--sm" @click="sendVoice">Send</button>
          </div>
          <ul v-if="radioLog.length" class="radio-log mono">
            <li v-for="(r, i) in radioLog" :key="i">🗣️ {{ r.label }}</li>
          </ul>
        </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
.freight { display: flex; flex-direction: column; gap: 10px; }

.contract-list { display: flex; flex-direction: column; gap: 4px; max-height: 240px; }

.contract {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid var(--border-lo);
  background: var(--bg-inset);
  cursor: pointer;
  transition: all var(--dur-fast);
}
.contract:hover { border-color: var(--border-hi); }
.contract.is-active { border-color: var(--accent); background: var(--accent-soft); }
.contract.is-done { opacity: 0.6; }
.contract__index { font-size: 10px; color: var(--accent); font-weight: 800; }
.contract__body { flex: 1 1 auto; display: flex; flex-direction: column; min-width: 0; }
.contract__title { font-size: 11.5px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.contract__meta { font-size: 9px; color: var(--text-lo); }
.contract__payout { font-size: 11px; color: var(--accent-ok); font-weight: 700; white-space: nowrap; }

.garage-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--radius);
  background: var(--bg-inset);
  border: 1px solid var(--border-lo);
}

.detail-title { font-size: 14px; }
.detail-brief { font-size: 11px; line-height: 1.5; color: var(--text-mid); }
.detail-note { font-size: 9.5px; color: var(--accent-amber); line-height: 1.4; }

.route-strip { display: flex; align-items: center; gap: 8px; font-size: 10.5px; color: var(--text-mid); flex-wrap: wrap; }
.route-arrow { color: var(--accent); font-weight: 800; }

.cargo-row { display: flex; flex-wrap: wrap; gap: 5px; }
.cargo-chip {
  font-size: 9.5px;
  padding: 3px 7px;
  border-radius: 99px;
  background: var(--bg-panel-solid);
  border: 1px solid var(--border-lo);
}

.quote-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 12px; font-size: 11.5px; }
.quote-grid > div { display: flex; flex-direction: column; gap: 1px; }
.quote-grid strong { font-size: 14px; font-weight: 700; }

.lock-reasons { display: flex; flex-direction: column; gap: 3px; font-size: 10px; }
.text-warn { color: var(--accent-amber); }

.btn-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }

.route-preview { display: flex; flex-direction: column; gap: 2px; padding: 8px; border-radius: 9px; background: var(--bg-panel-solid); font-size: 11px; }

.active-progress { display: flex; flex-direction: column; gap: 5px; font-size: 11px; }

.empty { font-size: 11px; color: var(--text-lo); padding: 6px 0; }

.wingman { display: flex; gap: 12px; font-size: 10px; color: var(--text-mid); flex-wrap: wrap; }

.radio-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
.radio-grid .btn.is-on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }

.voice-bar { display: flex; gap: 5px; }
.voice-bar .input { flex: 1 1 auto; font-size: 11px; }

.radio-log { display: flex; flex-direction: column; gap: 2px; font-size: 9.5px; color: var(--text-lo); }
</style>
