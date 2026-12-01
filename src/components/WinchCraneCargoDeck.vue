<script setup>
/**
 * APEX-HAUL: OVERLAND — WinchCraneCargoDeck
 * Multi-anchor winch rigging, hydraulic knuckle-boom crane with the ZMP
 * stability polygon, and the fifth-wheel trailer coupling bench.
 *
 * Every number shown here comes straight from
 * src/engines/winchArticulatedTrailerEngine.js — this component only lays it out.
 */
import { computed, ref, watchEffect } from 'vue'
import { clamp } from '../engines/mathCore.js'
import { ANCHOR_KINDS, MAX_WINCH_RANGE_M, TREE_BREAK_KN, SNATCH_BLOCK_LIMIT } from '../engines/winchArticulatedTrailerEngine.js'

const props = defineProps({ core: { type: Object, required: true } })
const emit = defineEmits(['close'])

const { state } = props.core
const recovery = computed(() => props.core.recovery.value)
const tab = ref('winch')

/* --------------------------------------------------------------- anchors */

const anchors = ref([])
const selected = ref(null)
const scanPulse = ref(false)

function rescan() {
  const rec = recovery.value
  if (!rec) return
  anchors.value = rec.scanAnchors(true)
  scanPulse.value = true
  setTimeout(() => (scanPulse.value = false), 520)
}

watchEffect(() => {
  // Re-scan whenever the rig moves more than a few metres.
  const rec = recovery.value
  if (!rec) return
  anchors.value = rec.anchors ?? []
})

function attach(id) {
  const rec = recovery.value
  if (!rec) return
  const ok = rec.attach(id)
  if (ok) {
    selected.value = id
    props.core.toast('Cable locked to anchor.', 'ok', 1800)
  } else {
    props.core.toast('Anchor is outside the 35 m line reach.', 'warn', 2200)
  }
}

const winch = computed(() => recovery.value?.winch ?? null)
const winchSnap = computed(() => winch.value?.snapshot?.() ?? {})
const tensionPct = computed(() => {
  const w = winch.value
  if (!w) return 0
  return clamp((w.tensionN / Math.max(1, w.maxPullN)) * 100, 0, 100)
})
const motorLabel = computed(() => {
  const d = winch.value?.motorDir ?? 0
  return d === 0 ? 'HOLD' : d < 0 ? 'SPOOL IN' : 'PAYING OUT'
})

function spoolIn() {
  winch.value?.setMotor(-1)
  props.core.audio.value?.startWinchMotor()
}
function spoolOut() {
  winch.value?.setMotor(1)
  props.core.audio.value?.startWinchMotor()
}
function hold() {
  winch.value?.setMotor(0)
  props.core.audio.value?.stopWinchMotor()
}
function release() {
  winch.value?.release()
  selected.value = null
  props.core.audio.value?.stopWinchMotor()
  props.core.toast('Cable released and spooled.', 'info', 1800)
}
function addBlock() {
  const rec = recovery.value
  const eng = props.core.engine.value
  if (!rec || !eng) return
  // Place the block 12 m ahead of the rig, offset to the winch side.
  const x = eng.x + Math.sin(eng.heading) * 12 + Math.cos(eng.heading) * 4
  const z = eng.z + Math.cos(eng.heading) * 12 - Math.sin(eng.heading) * 4
  const ok = rec.winch.addSnatchBlock(x, z)
  props.core.toast(ok ? 'Snatch block rigged — mechanical advantage up.' : `Max ${SNATCH_BLOCK_LIMIT} blocks on one line.`, ok ? 'ok' : 'warn', 2000)
}

const advantage = computed(() => winch.value?.mechanicalAdvantage ?? 1)

/* ------------------------------------------------------------------ crane */

const crane = computed(() => recovery.value?.crane ?? null)
const craneSnap = computed(() => crane.value?.snapshot?.() ?? {})
const craneAvailable = computed(() => crane.value?.available ?? false)
const stability = computed(() => crane.value?.stability ?? { marginM: 0, safe: true, ratio: 0 })
const tipRiskPct = computed(() => Math.round(clamp(crane.value?.tipRisk ?? 0, 0, 1.4) * 100))
const zmpSafe = computed(() => (crane.value?.stability?.safe ?? true) && (crane.value?.tipRisk ?? 0) < 0.86)

function deployCrane(all = true) {
  crane.value?.deployOutriggers(all)
  props.core.audio.value?.playAirHiss(0.8)
}
function retractCrane() {
  crane.value?.retract()
}
function jog(axis, delta) {
  const c = crane.value
  if (!c) return
  if (axis === 'slew') c.jogSlew(delta)
  if (axis === 'luff') c.jogLuff(delta)
  if (axis === 'jib') c.jogJib(delta)
  if (axis === 'hoist') c.jogHoist(delta)
}
function grab() {
  const held = crane.value?.toggleGrab(2600, 'Steel Bridge Truss')
  props.core.toast(held ? 'Hook locked on the load.' : 'Load set down.', held ? 'ok' : 'info', 1800)
  if (!held) props.core.unlockAchievement('crane_ace')
}

/* --------------------------------------------------------------- trailer */

const trailer = computed(() => recovery.value?.trailer ?? null)
const articulated = computed(() => props.core.engine.value?.trailer?.present ?? false)
const articulation = computed(() => state.articulationDeg)
const jackknife = computed(() => Math.abs(articulation.value) >= 72)
const backingArc = computed(() => trailer.value?.predictBackingArc(10, 1.4) ?? [])

function hitch() {
  const res = trailer.value?.tryHitch(2.6)
  if (res?.ok) props.core.toast('Fifth wheel locked — 40 t trailer coupled.', 'ok', 2600)
  else props.core.toast(`Coupling: ${res?.reason ?? 'no trailer in range'}`, 'warn', 2600)
}
function unhitch() {
  props.core.engine.value?.unhitchTrailer()
  props.core.toast('Fifth wheel released.', 'info', 1800)
}

/* --------------------------------------------------------- zmp polygon svg */

const ZMP_VIEW = 120
const zmpPoints = computed(() => {
  const s = stability.value
  // Draw the support polygon scaled into a 120×120 viewBox.
  const cx = 60 + clamp((s.zmpX ?? 0) * 3.4, -46, 46)
  const cz = 60 - clamp((s.zmpZ ?? 0) * 3.4, -46, 46)
  return { cx, cz }
})

const selectedAnchor = computed(() => anchors.value.find((a) => a.id === selected.value) ?? null)
</script>

<template>
  <div class="deck">
    <div class="seg deck__tabs">
      <button class="seg__btn" :class="{ 'is-active': tab === 'winch' }" @click="tab = 'winch'">🪝 Winch</button>
      <button class="seg__btn" :class="{ 'is-active': tab === 'crane' }" @click="tab = 'crane'">🏗️ Crane</button>
      <button class="seg__btn" :class="{ 'is-active': tab === 'trailer' }" @click="tab = 'trailer'">🚛 Fifth Wheel</button>
    </div>

    <!-- ============================================================ WINCH -->
    <template v-if="tab === 'winch'">
      <div class="deck-card">
        <div class="row row--between">
          <span class="eyebrow">Cable tension</span>
          <span class="badge" :class="tensionPct > 82 ? 'badge--danger' : tensionPct > 55 ? 'badge--sim' : 'badge--ok'">
            {{ motorLabel }}
          </span>
        </div>
        <div class="tension mono">{{ (winchSnap.tensionN / 1000).toFixed(1) }}<span class="unit">kN</span></div>
        <div class="meter meter--lg">
          <div class="meter__fill" :class="tensionPct > 82 ? 'meter__fill--danger' : ''" :style="{ width: tensionPct + '%' }" />
        </div>
        <div class="row row--between deck-meta">
          <span>Cap {{ winch?.capacityKn }} kN</span>
          <span>Adv ×{{ advantage.toFixed(2) }}</span>
          <span>{{ winch?.snatchBlocks?.length ?? 0 }}/3 blocks</span>
        </div>
      </div>

      <div class="deck-card">
        <div class="row row--between">
          <span class="eyebrow">Recovery controls</span>
          <button class="btn btn--sm btn--ghost" @click="rescan" :class="{ 'is-spin': scanPulse }">⟳ Scan</button>
        </div>
        <div class="btn-grid">
          <button class="btn btn--primary" @click="spoolIn">⏪ Spool In</button>
          <button class="btn" @click="spoolOut">⏩ Pay Out</button>
          <button class="btn" @click="hold">✋ Hold</button>
          <button class="btn btn--danger" @click="release">⏏ Release</button>
          <button class="btn" @click="addBlock">⚙️ Snatch Block</button>
          <button class="btn" :class="{ 'is-on': winch?.engineAssist }" @click="props.core.toggleEngineAssist()">🔋 Engine Assist</button>
        </div>
      </div>

      <div class="deck-card">
        <div class="row row--between">
          <span class="eyebrow">Anchors within {{ MAX_WINCH_RANGE_M }} m</span>
          <span class="mono text-lo">{{ anchors.length }} found</span>
        </div>
        <ul v-if="anchors.length" class="anchor-list scroll">
          <li
            v-for="a in anchors.slice(0, 6)"
            :key="a.id"
            class="anchor"
            :class="{ 'is-selected': selected === a.id }"
            @click="attach(a.id)"
          >
            <span class="anchor__icon">{{ ANCHOR_KINDS[a.kind]?.icon ?? '🪵' }}</span>
            <div class="anchor__meta">
              <strong>{{ a.label }}</strong>
              <span class="mono text-lo">{{ a.distance.toFixed(0) }} m · {{ a.strengthKn }} kN</span>
            </div>
            <span v-if="a.strengthKn >= TREE_BREAK_KN" class="badge badge--warn">breakable</span>
            <span v-else class="badge badge--ok">solid</span>
          </li>
        </ul>
        <p v-else class="empty mono">No anchors nearby — roll closer to the tree line.</p>
      </div>
    </template>

    <!-- ============================================================ CRANE -->
    <template v-else-if="tab === 'crane'">
      <div v-if="!craneAvailable" class="deck-card deck-card--warn">
        <span class="eyebrow">No crane on this rig</span>
        <p class="empty mono">The {{ state.vehicleId }} has no knuckle-boom. Swap to the Titan 6×6 to lift 3.2 t.</p>
      </div>

      <template v-else>
        <div class="deck-card">
          <div class="row row--between">
            <span class="eyebrow">Zero-moment polygon</span>
            <span class="badge" :class="zmpSafe ? 'badge--ok' : 'badge--danger'">{{ zmpSafe ? 'STABLE' : 'TIP RISK' }}</span>
          </div>
          <svg viewBox="0 0 120 120" class="zmp-svg">
            <polygon
              points="24,24 96,24 96,96 24,96"
              :fill="zmpSafe ? 'rgba(34,211,160,.08)' : 'rgba(244,63,94,.12)'"
              :stroke="zmpSafe ? 'var(--accent-ok)' : 'var(--accent-danger)'"
              stroke-width="1.4"
            />
            <line x1="60" y1="8" x2="60" y2="112" stroke="var(--border-lo)" stroke-dasharray="2 3" />
            <line x1="8" y1="60" x2="112" y2="60" stroke="var(--border-lo)" stroke-dasharray="2 3" />
            <circle :cx="zmpPoints.cx" :cy="zmpPoints.cz" r="5" :fill="zmpSafe ? 'var(--accent-ok)' : 'var(--accent-danger)'" />
            <text x="60" y="116" text-anchor="middle" class="zmp-note">support polygon</text>
          </svg>
          <div class="deck-meta row row--between mono">
            <span>margin {{ (stability.marginM ?? 0).toFixed(1) }} m</span>
            <span :class="tipRiskPct > 86 ? 'text-danger' : 'text-ok'">tip {{ tipRiskPct }}%</span>
            <span>cap {{ crane?.capacityKg }} kg</span>
          </div>
        </div>

        <div class="deck-card">
          <div class="row row--between">
            <span class="eyebrow">Boom controls</span>
            <span class="mono text-lo">reach {{ (crane?.reachM ?? 0).toFixed(1) }} m</span>
          </div>
          <div class="boom-grid">
            <button class="btn" @click="jog('slew', -10)">◄ Slew</button>
            <button class="btn" @click="jog('luff', 6)">▲ Raise</button>
            <button class="btn" @click="jog('luff', -6)">▼ Lower</button>
            <button class="btn" @click="jog('slew', 10)">Slew ►</button>
            <button class="btn" @click="jog('jib', 0.12)">↗ Extend</button>
            <button class="btn" @click="jog('jib', -0.12)">↙ Retract</button>
            <button class="btn" @click="jog('hoist', -0.4)">⬆ Hoist</button>
            <button class="btn" @click="jog('hoist', 0.4)">⬇ Lower</button>
          </div>
          <div class="btn-grid deck-actions">
            <button class="btn btn--ok" @click="deployCrane(true)">🦿 Outriggers</button>
            <button class="btn" @click="retractCrane">Stow</button>
            <button class="btn" :class="{ 'is-on': crane?.heldLoad }" @click="grab">{{ crane?.heldLoad ? '⏏ Set Down' : '🔗 Grab' }}</button>
          </div>
          <ul v-if="crane?.warnings?.length" class="warn-list">
            <li v-for="(w, i) in crane.warnings.slice(0, 3)" :key="i" class="warn-item">⚠ {{ w }}</li>
          </ul>
        </div>
      </template>
    </template>

    <!-- ========================================================== TRAILER -->
    <template v-else>
      <div class="deck-card">
        <div class="row row--between">
          <span class="eyebrow">Fifth-wheel articulation</span>
          <span class="badge" :class="jackknife ? 'badge--danger' : 'badge--ok'">{{ jackknife ? 'JACKKNIFE' : 'NOMINAL' }}</span>
        </div>
        <div class="psi-readout mono">{{ articulation.toFixed(0) }}°</div>
        <div class="meter meter--lg">
          <div class="meter__fill" :class="jackknife ? 'meter__fill--danger' : ''" :style="{ width: clamp(Math.abs(articulation) / 72 * 100, 0, 100) + '%' }" />
        </div>
        <p class="deck-meta mono text-lo">Jackknife alarm above 72° of trailer articulation.</p>
      </div>

      <div class="deck-card">
        <span class="eyebrow">Predictive backing arc</span>
        <svg viewBox="0 0 160 90" class="arc-svg">
          <line x1="80" y1="10" x2="80" y2="80" stroke="var(--border-lo)" stroke-dasharray="3 3" />
          <polyline
            :points="backingArc.map((p, i) => `${80 + (p.x - (props.core.engine.value?.trailer?.x ?? 0)) * 0.6},${80 - (p.z - (props.core.engine.value?.trailer?.z ?? 0)) * 0.6}`).join(' ')"
            fill="none"
            stroke="var(--accent-amber)"
            stroke-width="2"
            stroke-linecap="round"
          />
          <circle cx="80" cy="80" r="4" fill="var(--accent)" />
        </svg>
      </div>

      <div class="deck-card">
        <div class="row row--between">
          <span class="eyebrow">Coupling</span>
          <span class="mono text-lo">{{ articulated ? 'trailer present' : 'no trailer' }}</span>
        </div>
        <div class="btn-grid deck-actions">
          <button class="btn btn--primary" :disabled="!articulated" @click="hitch">🔗 Hitch</button>
          <button class="btn" :disabled="!articulated" @click="unhitch">⏏ Unhitch</button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.deck { display: flex; flex-direction: column; gap: 10px; }

.deck__tabs { width: 100%; }
.deck__tabs .seg__btn { flex: 1 1 auto; text-align: center; }

.deck-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 11px 12px;
  border-radius: var(--radius);
  background: var(--bg-inset);
  border: 1px solid var(--border-lo);
}

.deck-card--warn {
  border-color: var(--accent-amber);
  background: var(--accent-amber-soft);
}

.tension { font-size: 30px; font-weight: 800; letter-spacing: -0.03em; color: var(--accent); }

.deck-meta { font-size: 10px; color: var(--text-mid); }

.btn-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.btn-grid .btn { justify-content: center; }

.anchor-list { display: flex; flex-direction: column; gap: 5px; max-height: 190px; overflow: auto; }

.anchor {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 9px;
  border: 1px solid var(--border-lo);
  cursor: pointer;
  transition: all var(--dur-fast);
}
.anchor:hover { background: var(--bg-hover); border-color: var(--border-hi); }
.anchor.is-selected { border-color: var(--accent); background: var(--accent-soft); }
.anchor__icon { font-size: 15px; }
.anchor__meta { flex: 1 1 auto; display: flex; flex-direction: column; font-size: 11px; }
.anchor__meta strong { font-weight: 700; }
.anchor__meta .mono { font-size: 9.5px; }

.empty { font-size: 11px; color: var(--text-lo); padding: 12px 0; }

.zmp-svg { width: 100%; max-width: 170px; align-self: center; }
.zmp-note { font-family: var(--font-mono); font-size: 7px; fill: var(--text-lo); letter-spacing: 0.1em; }

.boom-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
.boom-grid .btn { justify-content: center; font-size: 11px; min-height: 30px; }

.deck-actions { margin-top: 4px; }

.warn-list { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; }
.warn-item { font-size: 10.5px; color: var(--accent-amber); line-height: 1.4; }

.psi-readout { font-size: 26px; font-weight: 800; color: var(--accent-amber); }

.arc-svg { width: 100%; height: 84px; }

.is-spin { animation: spin .5s linear; }
</style>
