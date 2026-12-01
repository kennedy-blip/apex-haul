<script setup>
/**
 * APEX-HAUL: OVERLAND — WorldBuilderReplayStudio
 *
 * Tab 1 · Sculpt  : the 9 terrain brushes + undo + checkpoint/obstacle counts,
 *                   plus OVERLAND-MAP:// seed export with an inline SVG QR.
 * Tab 2 · Replay  : 60 Hz black-box recorder transport, ghost truck, and the
 *                   4-channel strip chart (slip / suspension / torque / fuel).
 * Tab 3 · Vault   : custom maps + saved replays straight out of IndexedDB.
 */
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import { clamp, fmtDuration } from '../engines/mathCore.js'
import { BRUSHES } from '../engines/terrainWorldBuilderEngine.js'

const props = defineProps({ core: { type: Object, required: true } })
const emit = defineEmits(['close'])

const { state, ui } = props.core
const tab = ref('sculpt')

/* ============================================================== SCULPT === */

const builder = computed(() => props.core.builder.value)
const brush = ref('raise')
const radius = ref(34)
const strength = ref(0.9)
const seedCode = ref('')
const qrSvg = ref('')
qrSvg.value = props.core.mapQrSvg?.() ?? ''
const summary = ref(null)
const maps = ref([])

function applyBrush(id) {
  brush.value = id
  const b = BRUSHES.find((x) => x.id === id)
  if (b) {
    radius.value = b.radius
    strength.value = b.strength
  }
}

/** Stamp at the rig's current position (or a patrol offset for free explore). */
function stampAtRig() {
  const eng = props.core.engine.value
  if (!eng) return
  const res = props.core.stampTerrain(eng.x + Math.sin(eng.heading) * 12, eng.z + Math.cos(eng.heading) * 12, {
    brush: brush.value,
    radius: radius.value,
    strength: strength.value,
  })
  summary.value = builder.value?.summary() ?? null
  if (res) props.core.toast(`${BRUSHES.find((b) => b.id === brush.value)?.label} — ${res.affected} cells sculpted.`, 'ok', 1800)
}

function undo() {
  const ok = props.core.undoStamp()
  summary.value = builder.value?.summary() ?? null
  props.core.toast(ok ? 'Undo — last sculpt reverted.' : 'Nothing to undo.', ok ? 'info' : 'warn', 1600)
}

function exportSeed() {
  const code = props.core.exportMapCode()
  seedCode.value = code ?? ''
  qrSvg.value = props.core.mapQrSvg() ?? ''
  if (!code) props.core.toast('Export failed — no terrain operations to encode yet.', 'warn', 3000)
  else props.core.toast(`Seed encoded — ${code.length} chars, QR v${props.core.mapQrMeta()?.version ?? '?'}`, 'ok', 2600)
}

function copySeed() {
  if (!seedCode.value) exportSeed()
  if (!seedCode.value) return
  navigator.clipboard?.writeText(seedCode.value).then(
    () => props.core.toast('OVERLAND-MAP seed copied to clipboard.', 'ok', 2000),
    () => props.core.toast('Clipboard blocked — select the text manually.', 'warn', 2600)
  )
}

const importText = ref('')
function importSeed() {
  const res = props.core.importMapCode(importText.value)
  if (res.ok) {
    summary.value = builder.value?.summary() ?? null
    importText.value = ''
  } else {
    props.core.toast(`Import failed — ${res.reason ?? 'malformed seed'}`, 'warn', 2800)
  }
}

async function saveMap() {
  const m = await props.core.saveMapToVault()
  if (m) {
    props.core.toast(`Map “${m.name}” saved to the vault.`, 'ok', 2400)
    maps.value = await props.core.vault.listMaps()
    props.core.unlockAchievement('mapmaker')
  }
}

async function loadMaps() {
  maps.value = await props.core.vault.listMaps()
}

/* ============================================================== REPLAY === */

const recorder = computed(() => props.core.recorder.value)
const summaryR = computed(() => recorder.value?.summary?.() ?? null)
const playing = ref(false)
const playhead = ref(0)

function startRec() {
  props.core.startRecording(state.activeContract?.title ?? 'Free Roam')
}
function stopRec() {
  const s = props.core.stopRecording()
  if (s) playhead.value = 0
}
function togglePlay() {
  playing.value = !playing.value
  if (playing.value) props.core.playGhost()
  else props.core.pauseGhost()
}
function scrub(e) {
  playhead.value = Number(e.target.value)
  props.core.seekGhost(playhead.value)
}

const chart = computed(() => recorder.value?.stripChart(120) ?? { t: [], slipPct: [], suspensionMm: [], torqueNm: [], fuelLph: [] })

function sparkPath(series, w = 300, h = 42) {
  if (!series?.length) return ''
  const max = Math.max(1, ...series.map((v) => Math.abs(v)))
  return series
    .map((v, i) => {
      const x = (i / Math.max(1, series.length - 1)) * w
      const y = h - (Math.max(0, v) / max) * (h - 4) - 2
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

const CHANNEL_META = [
  { key: 'slipPct', label: 'Slip %', color: 'var(--accent-danger)' },
  { key: 'suspensionMm', label: 'Susp mm', color: 'var(--accent)' },
  { key: 'torqueNm', label: 'Torque Nm', color: 'var(--accent-amber)' },
  { key: 'fuelLph', label: 'Fuel L/h', color: 'var(--accent-ok)' },
]

/* =============================================================== VAULT === */

const replays = ref([])
const vaultMaps = ref([])
const busy = ref(false)

async function refreshVault() {
  busy.value = true
  vaultMaps.value = await props.core.vault.listMaps()
  replays.value = await props.core.vault.listReplays()
  busy.value = false
}

function exportDossier() {
  props.core.exportDossierReport().then((text) => {
    const blob = new Blob([text], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `apex-haul-dossier-${Date.now()}.txt`
    a.click()
    URL.revokeObjectURL(url)
    props.core.toast('Fleet dossier exported.', 'ok', 2200)
  })
}

// kick a lazy load of the summary once mounted
summary.value = builder.value?.summary() ?? null
loadMaps()

onBeforeUnmount(() => {
  /* recording is owned by the core loop, nothing to tear down here */
})
</script>

<template>
  <div class="studio">
    <div class="seg studio__tabs">
      <button class="seg__btn" :class="{ 'is-active': tab === 'sculpt' }" @click="tab = 'sculpt'">🗺️ Sculpt</button>
      <button class="seg__btn" :class="{ 'is-active': tab === 'replay' }" @click="tab = 'replay'">⏺ Replay</button>
      <button class="seg__btn" :class="{ 'is-active': tab === 'vault' }" @click="tab = 'vault'; refreshVault()">🗄️ Vault</button>
    </div>

    <!-- ========================================================== SCULPT -->
    <template v-if="tab === 'sculpt'">
      <div class="studio-card">
        <span class="eyebrow">Terrain brushes</span>
        <div class="brush-grid">
          <button
            v-for="b in BRUSHES"
            :key="b.id"
            class="brush"
            :class="{ 'is-active': brush === b.id }"
            :title="b.hint"
            @click="applyBrush(b.id)"
          >
            <span class="brush__icon">{{ b.icon }}</span>
            <span class="brush__label">{{ b.label }}</span>
          </button>
        </div>
      </div>

      <div class="studio-card">
        <div class="row row--between">
          <span class="eyebrow">Brush radius</span>
          <span class="mono">{{ radius }} m</span>
        </div>
        <input v-model.number="radius" class="range" type="range" min="6" max="80" step="2" />
        <div class="row row--between">
          <span class="eyebrow">Strength</span>
          <span class="mono">{{ strength.toFixed(2) }}</span>
        </div>
        <input v-model.number="strength" class="range" type="range" min="0.1" max="1.5" step="0.05" />
        <div class="btn-grid">
          <button class="btn btn--primary" @click="stampAtRig">🖌️ Stamp Ahead</button>
          <button class="btn" @click="undo">↶ Undo</button>
        </div>
      </div>

      <div v-if="summary" class="studio-card summary mono">
        <div class="row row--between"><span>Stamps</span><strong>{{ summary.stamps }}</strong></div>
        <div class="row row--between"><span>Obstacles</span><strong>{{ summary.obstacles }}</strong></div>
        <div class="row row--between"><span>Checkpoints</span><strong>{{ summary.checkpoints }}</strong></div>
        <div class="row row--between"><span>World version</span><strong>{{ summary.worldVersion }}</strong></div>
      </div>

      <div class="studio-card">
        <div class="row row--between">
          <span class="eyebrow">OVERLAND-MAP:// seed</span>
          <button class="btn btn--sm btn--ghost" @click="copySeed">📋 Copy</button>
        </div>
        <textarea
          class="input seed-text mono"
          rows="3"
          readonly
          :value="seedCode || 'Press Export to encode the sculpted terrain.'"
        />
        <div class="btn-grid">
          <button class="btn" @click="exportSeed">🔗 Export</button>
          <button class="btn btn--primary" @click="saveMap">💾 Save Map</button>
        </div>
        <div v-if="qrSvg" class="qr-wrap" v-html="qrSvg" />
      </div>

      <div class="studio-card">
        <span class="eyebrow">Import seed</span>
        <textarea v-model="importText" class="input seed-text mono" rows="2" placeholder="OVERLAND-MAP://v1:…" />
        <button class="btn btn--sm" @click="importSeed">📥 Load Seed</button>
      </div>
    </template>

    <!-- ========================================================== REPLAY -->
    <template v-else-if="tab === 'replay'">
      <div class="studio-card">
        <div class="row row--between">
          <span class="eyebrow">Black-box recorder · 60 Hz</span>
          <span v-if="state.recorderOn" class="badge badge--danger"><i class="badge__dot" />REC</span>
        </div>
        <div class="btn-grid">
          <button class="btn btn--danger" :disabled="state.recorderOn" @click="startRec">⏺ Record</button>
          <button class="btn" :disabled="!state.recorderOn" @click="stopRec">⏹ Stop</button>
        </div>
        <div v-if="summaryR" class="summary mono">
          <div class="row row--between"><span>Frames</span><strong>{{ summaryR.frames }}</strong></div>
          <div class="row row--between"><span>Duration</span><strong>{{ fmtDuration(summaryR.durationS) }}</strong></div>
          <div class="row row--between"><span>Peak speed</span><strong>{{ summaryR.peakSpeedKmh?.toFixed(0) }} km/h</strong></div>
          <div class="row row--between"><span>Peak slip</span><strong>{{ summaryR.peakSlipPct?.toFixed(0) }} %</strong></div>
        </div>
      </div>

      <div class="studio-card">
        <div class="row row--between">
          <span class="eyebrow">Ghost replay</span>
          <button class="btn btn--sm" @click="togglePlay">{{ playing ? '⏸ Pause' : '▶ Play' }}</button>
        </div>
        <input
          class="range"
          type="range"
          min="0"
          :max="Math.max(1, summaryR?.durationS ?? 1)"
          step="0.1"
          :value="playhead"
          @input="scrub"
        />
        <div class="row row--between mono"><span>t = {{ playhead.toFixed(1) }} s</span><span>{{ summaryR?.durationS?.toFixed(1) ?? '0.0' }} s</span></div>
      </div>

      <div class="studio-card">
        <span class="eyebrow">4-channel strip chart</span>
        <div v-for="c in CHANNEL_META" :key="c.key" class="chart-row">
          <span class="chart-label mono" :style="{ color: c.color }">{{ c.label }}</span>
          <svg viewBox="0 0 300 42" preserveAspectRatio="none" class="chart-svg">
            <path :d="sparkPath(chart[c.key])" fill="none" :stroke="c.color" stroke-width="1.6" />
          </svg>
        </div>
      </div>
    </template>

    <!-- =========================================================== VAULT -->
    <template v-else>
      <div class="studio-card">
        <div class="row row--between">
          <span class="eyebrow">Custom maps</span>
          <button class="btn btn--sm btn--ghost" @click="refreshVault">⟳</button>
        </div>
        <div v-if="busy" class="empty mono">Reading IndexedDB…</div>
        <ul v-else class="vault-list">
          <li v-for="m in vaultMaps" :key="m.id" class="vault-item">
            <div>
              <strong>{{ m.name }}</strong>
              <span class="mono text-lo">{{ m.stamps }} stamps · {{ m.obstacles }} obstacles</span>
            </div>
            <button class="btn btn--sm" @click="importText = m.seedCode; importSeed()">Load</button>
          </li>
          <li v-if="!vaultMaps.length" class="empty mono">No custom maps yet.</li>
        </ul>
      </div>

      <div class="studio-card">
        <span class="eyebrow">Saved replays</span>
        <ul class="vault-list">
          <li v-for="r in replays" :key="r.id" class="vault-item">
            <div>
              <strong>{{ r.name }}</strong>
              <span class="mono text-lo">{{ r.frames?.length ?? 0 }} frames · peak {{ r.peakSpeedKmh ?? '?' }} km/h</span>
            </div>
          </li>
          <li v-if="!replays.length" class="empty mono">No replays saved yet.</li>
        </ul>
      </div>

      <div class="studio-card">
        <span class="eyebrow">Fleet dossier</span>
        <button class="btn btn--primary" @click="exportDossier">📄 Export Dossier JSON</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.studio { display: flex; flex-direction: column; gap: 10px; }

.studio__tabs { width: 100%; }
.studio__tabs .seg__btn { flex: 1 1 auto; text-align: center; }

.studio-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--radius);
  background: var(--bg-inset);
  border: 1px solid var(--border-lo);
}

.brush-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; }

.brush {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 6px 3px;
  border-radius: 8px;
  border: 1px solid var(--border-lo);
  background: var(--bg-panel-solid);
  transition: all var(--dur-fast);
}
.brush:hover { border-color: var(--border-hi); }
.brush.is-active { border-color: var(--accent); background: var(--accent-soft); }
.brush__icon { font-size: 15px; }
.brush__label { font-size: 8px; color: var(--text-lo); text-align: center; line-height: 1.15; }

.btn-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }

.summary { font-size: 11px; gap: 4px; }

.seed-text { font-size: 10px; height: auto; padding: 7px 9px; resize: vertical; line-height: 1.4; }

.qr-wrap {
  display: grid;
  place-items: center;
  padding: 8px;
  background: #fff;
  border-radius: 10px;
  margin-top: 4px;
}
.qr-wrap :deep(svg) { width: 128px; height: 128px; display: block; }

.chart-row { display: flex; align-items: center; gap: 8px; }
.chart-label { font-size: 9px; width: 62px; flex: none; }
.chart-svg { flex: 1 1 auto; height: 42px; }

.empty { font-size: 10.5px; color: var(--text-lo); }

.vault-list { display: flex; flex-direction: column; gap: 5px; }
.vault-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--bg-panel-solid);
  border: 1px solid var(--border-lo);
  font-size: 11px;
}
.vault-item > div { display: flex; flex-direction: column; min-width: 0; }
.vault-item strong { font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.vault-item .mono { font-size: 9px; }
</style>
