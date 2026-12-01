<script setup>
/**
 * APEX-HAUL: OVERLAND — root shell
 * Pure ES2024 JavaScript in <script setup>. Zero TypeScript.
 *
 * Responsibilities:
 *   • boot the simulation core into the stage element
 *   • the top header: brand, ⌨️ sensor badges, role tier, theme picker and the
 *     🖥️ Desktop Widescreen / 📱 Mobile APK Cockpit Preview toggle
 *   • the gooey SVG metaball navigation dock (spring physics, inline filter)
 *   • lazy-mounted workshop panels (winch, garage, freight, studio)
 *   • the two modals (APK download, polyglot inspector)
 *   • toast stack and the global error net
 */
import { computed, onBeforeUnmount, onMounted, ref, watch, nextTick } from 'vue'
import { useSimulationCore, THEMES, CAMERA_MODES, ACHIEVEMENTS } from './composables/useSimulationCore.js'
import { ROLE_LIST } from './composables/useRbac.js'
import { useMetaballDock, SPRING_PRESETS } from './composables/useSpringPhysics.js'
import { fmtMoney, clamp } from './engines/mathCore.js'

import OpenWorldDrivingViewport from './components/OpenWorldDrivingViewport.vue'
import WinchCraneCargoDeck from './components/WinchCraneCargoDeck.vue'
import PowertrainGarageSim from './components/PowertrainGarageSim.vue'
import OverlandFreightDispatch from './components/OverlandFreightDispatch.vue'
import WorldBuilderReplayStudio from './components/WorldBuilderReplayStudio.vue'
import MobileDrivingHudOverlay from './components/MobileDrivingHudOverlay.vue'
import ApkDownloadModal from './components/ApkDownloadModal.vue'
import PolyglotInspectorModal from './components/PolyglotInspectorModal.vue'

const core = useSimulationCore()
const { state, ui, ready, bootPhase, bootMs, fatal } = core

const viewportRef = ref(null)
const stageEl = ref(null)
const bootError = ref('')
const showShortcuts = ref(false)

/** Views that open a workshop panel instead of driving full-screen. */
const PANELS = [
  { id: 'winch', label: 'Winch & Crane', icon: '🪝', component: WinchCraneCargoDeck },
  { id: 'garage', label: 'Powertrain Garage', icon: '🛠️', component: PowertrainGarageSim },
  { id: 'freight', label: 'Freight Dispatch', icon: '📦', component: OverlandFreightDispatch },
  { id: 'studio', label: 'World Builder', icon: '🗺️', component: WorldBuilderReplayStudio },
]

const activePanel = computed(() => PANELS.find((p) => p.id === ui.activeView) ?? null)

/* ------------------------------------------------------------------ boot */

onMounted(async () => {
  // The viewport component owns the canvas host element (it is `defineExpose`d
  // so the core appends the WebGL2 canvas inside the correct stacking context).
  await nextTick()
  const host = viewportRef.value?.stageHost ?? stageEl.value
  const res = await core.boot(host, { device: 'desktop' })
  if (!res.ok) bootError.value = res.error ?? 'Unknown boot failure'
  document.documentElement.dataset.ready = 'true'
})

/* ---------------------------------------------------------------- theme */

function pickTheme(id) {
  core.setTheme(id)
}
const themeMeta = computed(() => THEMES.find((t) => t.id === state.theme) ?? THEMES[0])

/* ------------------------------------------------------- device preview */

const isMobilePreview = computed(() => state.device === 'mobile')
function setDevice(device) {
  core.setDevice(device)
  // Give the layout one tick to reflow, then ask the renderer for a new
  // backbuffer size so the phone frame is not pixel-stretched.
  nextTick(() => {
    core.resize()
    setTimeout(() => core.resize(), 260)
  })
}

/* --------------------------------------------------------------- role */

const roleMeta = computed(() => ROLE_LIST.find((r) => r.id === state.role) ?? ROLE_LIST[0])
function cycleRole() {
  const idx = ROLE_LIST.findIndex((r) => r.id === state.role)
  const next = ROLE_LIST[(idx + 1) % ROLE_LIST.length]
  state.role = next.id
  core.dispatch.value && (core.dispatch.value.rank = next.label)
  core.toast(`Clearance — ${next.label}`, 'info', 2200)
}

/* --------------------------------------------------- gooey metaball dock */

const DOCK_ITEMS = [
  { id: 'viewport', label: 'Drive', icon: '🛰️', hint: 'Open-world 3D driving viewport' },
  { id: 'winch', label: 'Winch', icon: '🪝', hint: 'Multi-anchor winch, crane & trailer deck' },
  { id: 'garage', label: 'Garage', icon: '🛠️', hint: 'Powertrain, CTIS, tyres & paint' },
  { id: 'freight', label: 'Freight', icon: '📦', hint: 'Contracts, A* routing & convoy radio' },
  { id: 'studio', label: 'Studio', icon: '🗺️', hint: 'Terrain sculptor, black-box replay & QR' },
  { id: 'apk', label: 'APK', icon: '📱', hint: 'Download the Android package' },
  { id: 'inspector', label: 'Inspector', icon: '🧠', hint: 'Polyglot runtime inspector' },
]

const dockActiveId = ref('viewport')
const dockIndex = computed(() => DOCK_ITEMS.findIndex((i) => i.id === dockActiveId.value))
const metaball = useMetaballDock(() => dockIndex.value, DOCK_ITEMS.length)
const dockHover = ref(-1)

/** The dock springs are advanced by the shared rAF ticker; poll the value. */
const blobPct = computed(() => clamp(metaball.positionPct.value ?? 0, 0, 100))

function dockGo(id) {
  if (id === 'apk') {
    ui.modal = 'apk'
    return
  }
  if (id === 'inspector') {
    ui.modal = 'inspector'
    return
  }
  dockActiveId.value = id
  ui.activeView = id
  if (id === 'viewport') closePanel()
}

function closePanel() {
  ui.activeView = 'viewport'
  dockActiveId.value = 'viewport'
}

watch(
  () => ui.activeView,
  (v) => {
    if (!DOCK_ITEMS.some((d) => d.id === v)) ui.activeView = 'viewport'
    dockActiveId.value = v === 'viewport' ? 'viewport' : v
  }
)

/* --------------------------------------------------------------- modals */

const modalOpen = computed({
  get: () => ui.modal === 'apk' || ui.modal === 'inspector',
  set: () => {},
})
function closeModal() {
  ui.modal = null
}

/* ----------------------------------------------------------- shortcuts */

function togglePause() {
  core.togglePause()
}

const paused = computed(() => state.paused)

const sensorBadges = computed(() => {
  const list = core.sensors?.badges?.value ?? []
  return list.slice(0, 4)
})

const activeContractLabel = computed(() => {
  const c = state.activeContract
  return c ? `${c.icon ?? '📦'} ${c.title}` : ''
})

const cashLabel = computed(() => fmtMoney(state.cash))

const fpsTone = computed(() => (state.fps >= 55 ? 'ok' : state.fps >= 40 ? 'warn' : 'danger'))

onBeforeUnmount(() => {
  core.dispose()
})

const achievementCount = computed(() => state.achievements.length)
const achievementList = ACHIEVEMENTS

/** Boot progress derived from the phase name (0 → 100). */
const PHASES = ['booting', 'terrain', 'engines', 'webgl2', 'ready', 'failed']
const bootPct = computed(() => {
  const idx = PHASES.indexOf(bootPhase.value)
  return Math.round((Math.max(0, idx) / (PHASES.length - 1)) * 100)
})
</script>

<template>
  <div class="app-shell" :data-device="state.device">
    <!-- ================================================================ HEADER -->
    <header class="app-header glass">
      <div class="brand">
        <div class="brand__mark" aria-hidden="true">
          <svg viewBox="0 0 32 32" width="26" height="26">
            <rect width="32" height="32" rx="8" fill="rgba(0,240,255,.08)" />
            <path d="M5 20h16l4-7h-4l-3 4H11l-3 3z" fill="#f59e0b" />
            <circle cx="11" cy="22" r="2.6" fill="#00f0ff" />
            <circle cx="21" cy="22" r="2.6" fill="#00f0ff" />
            <path d="M25 12l3 2-3 2z" fill="#f43f5e" />
          </svg>
        </div>
        <div class="brand__text">
          <h1 class="brand__title">APEX&#8209;HAUL<span>OVERLAND</span></h1>
          <p class="brand__sub">Heavy Simulation Division · Day 36</p>
        </div>
      </div>

      <!-- Desktop / Mobile cockpit toggle (required control) -->
      <div class="device-toggle seg" role="tablist" aria-label="Runtime target preview">
        <button
          class="seg__btn"
          role="tab"
          :aria-selected="!isMobilePreview"
          :class="{ 'is-active': !isMobilePreview }"
          @click="setDevice('desktop')"
        >
          🖥️ Desktop Widescreen
        </button>
        <button
          class="seg__btn"
          role="tab"
          :aria-selected="isMobilePreview"
          :class="{ 'is-active': isMobilePreview }"
          @click="setDevice('mobile')"
        >
          📱 Mobile APK Cockpit
        </button>
      </div>

      <div class="spacer" />

      <!-- Live sensor badges -->
      <div class="header-sensors" aria-label="Sensor status">
        <span
          v-for="b in sensorBadges"
          :key="b.id"
          class="badge"
          :class="`badge--${b.tone ?? 'idle'}`"
          :title="`${b.label} — ${b.note ?? b.status}`"
        >
          <i class="badge__dot" />{{ b.emoji ?? b.icon }}
        </span>
      </div>

      <div class="header-stats mono">
        <div class="hstat">
          <span class="eyebrow">Cash</span>
          <strong class="text-ok">{{ cashLabel }}</strong>
        </div>
        <div class="hstat">
          <span class="eyebrow">XP</span>
          <strong>{{ state.xp.toLocaleString('en-US') }}</strong>
        </div>
        <div class="hstat hstat--fps">
          <span class="eyebrow">FPS</span>
          <strong :class="`text-${fpsTone}`">{{ state.fps }}</strong>
        </div>
      </div>

      <button class="btn btn--sm role-btn" :title="roleMeta.blurb" @click="cycleRole">
        {{ roleMeta.icon }} {{ roleMeta.short }}
      </button>

      <div class="theme-swatches" role="radiogroup" aria-label="HUD theme">
        <button
          v-for="t in THEMES"
          :key="t.id"
          class="theme-swatch"
          :class="{ 'is-active': state.theme === t.id }"
          :style="{ '--swatch': t.accent }"
          :aria-label="t.label"
          :aria-checked="state.theme === t.id"
          role="radio"
          :title="`${t.label} — ${t.blurb}`"
          @click="pickTheme(t.id)"
        />
      </div>

      <button class="btn btn--icon btn--ghost" title="Keyboard shortcuts (?)" @click="showShortcuts = true">？</button>
      <button class="btn btn--icon btn--ghost" :title="paused ? 'Resume (P)' : 'Pause (P)'" @click="togglePause">
        {{ paused ? '▶' : '❚❚' }}
      </button>
      <button class="btn btn--sm btn--primary apk-btn" @click="ui.modal = 'apk'">📱 Get the APK</button>
    </header>

    <!-- ================================================================= MAIN -->
    <main class="app-main">
      <!-- 3D stage. The viewport component owns the canvas but the stage is
           styled here so the phone-frame preview can resize it. -->
      <section
        class="stage"
        :class="{ 'stage--mobile': isMobilePreview, 'stage--panel': !!activePanel }"
        aria-label="Simulation viewport"
      >
        <div ref="stageEl" class="stage__host">
          <OpenWorldDrivingViewport
            ref="viewportRef"
            :core="core"
            :mobile-frame="isMobilePreview"
            @open-panel="dockGo"
            @open-modal="(m) => (ui.modal = m)"
          />
        </div>

        <!-- Phone frame chrome for the APK cockpit preview -->
        <div v-if="isMobilePreview" class="phone-chrome" aria-hidden="true">
          <span class="phone-notch" />
          <span class="phone-btn phone-btn--power" />
          <span class="phone-btn phone-btn--vol" />
          <span class="phone-btn phone-btn--vol2" />
          <span class="phone-label mono">390 × 844 · Capacitor WebView</span>
        </div>
      </section>

      <!-- Workshop panel drawer -->
      <transition name="slide-up">
        <aside v-if="activePanel" class="workshop glass" :aria-label="activePanel.label">
          <div class="workshop__head">
            <span class="workshop__icon">{{ activePanel.icon }}</span>
            <h2 class="workshop__title">{{ activePanel.label }}</h2>
            <div class="spacer" />
            <button class="btn btn--sm btn--ghost" title="Close panel (Esc)" @click="closePanel">✕</button>
          </div>
          <div class="workshop__body scroll">
            <component :is="activePanel.component" :core="core" @close="closePanel" />
          </div>
        </aside>
      </transition>
    </main>

    <!-- =================================================== MOBILE HUD OVERLAY -->
    <MobileDrivingHudOverlay v-if="isMobilePreview" :core="core" />

    <!-- ============================================================ DOCK -->
    <nav class="dock" aria-label="Primary navigation">
      <div class="dock__glow" :style="{ '--blob': blobPct + '%' }" />
      <div class="dock__track" role="tablist">
        <button
          v-for="(item, i) in DOCK_ITEMS"
          :key="item.id"
          class="dock__item"
          role="tab"
          :aria-selected="dockActiveId === item.id"
          :class="{ 'is-active': dockActiveId === item.id }"
          :style="{ '--i': i }"
          :title="item.hint"
          @click="dockGo(item.id)"
          @mouseenter="dockHover = i"
          @mouseleave="dockHover = -1"
        >
          <span class="dock__icon">{{ item.icon }}</span>
          <span class="dock__label">{{ item.label }}</span>
          <span v-if="item.id === 'freight' && state.activeContract" class="dock__dot" />
          <span v-if="item.id === 'studio' && state.recorderOn" class="dock__dot dock__dot--rec" />
        </button>
      </div>
    </nav>

    <!-- ==================================================== MODALS -->
    <transition name="fade">
      <ApkDownloadModal v-if="ui.modal === 'apk'" :core="core" @close="closeModal" />
    </transition>
    <transition name="fade">
      <PolyglotInspectorModal v-if="ui.modal === 'inspector'" :core="core" @close="closeModal" />
    </transition>

    <!-- Shortcuts sheet -->
    <transition name="fade">
      <div v-if="showShortcuts" class="modal-backdrop" @click.self="showShortcuts = false">
        <div class="modal modal--narrow">
          <div class="glass modal__inner">
            <div class="modal__head">
              <h3 class="modal__title">⌨️ Cockpit shortcuts</h3>
              <div class="spacer" />
              <button class="btn btn--sm btn--ghost" @click="showShortcuts = false">✕</button>
            </div>
            <div class="modal__body scroll">
              <div class="shortcut-grid">
                <div v-for="row in core.sensors.CONTROL_LEGEND ?? []" :key="row.label" class="shortcut-row">
                  <span class="shortcut-keys">
                    <kbd v-for="k in row.keys" :key="k">{{ k }}</kbd>
                  </span>
                  <span class="shortcut-label">{{ row.label }}</span>
                </div>
              </div>
              <hr class="divider" />
              <p class="text-lo" style="font-size: 11.5px">
                Gamepad / USB wheel: left stick steers, RT throttle, LT brake, A handbrake, Y diff-lock, X CTIS,
                B camera, LB/RB shift, RB+LB jake. Gyro: tilt the handset ±32° for full lock.
              </p>
            </div>
          </div>
        </div>
      </div>
    </transition>

    <!-- Boot / fatal screens -->
    <transition name="fade">
      <div v-if="!ready" class="boot-layer">
        <div class="boot-card glass">
          <div class="boot-mark">🚛</div>
          <h2 class="boot-title">APEX-HAUL: OVERLAND</h2>
          <p class="boot-sub mono">Baking 4,096 m² of terramechanics…</p>
          <div class="meter meter--lg boot-meter"><div class="meter__fill" :style="{ width: bootPct + '%' }" /></div>
          <p class="boot-phase mono">
            <span class="spinner" /> {{ bootPhase }} <span v-if="bootMs"> · {{ bootMs }} ms</span>
          </p>
          <p v-if="fatal || bootError" class="text-danger mono" style="font-size: 11px">
            {{ fatal?.message ?? bootError }}
          </p>
        </div>
      </div>
    </transition>

    <!-- Toasts -->
    <div class="toast-stack" aria-live="polite">
      <div
        v-for="t in ui.toasts"
        :key="t.id"
        class="toast"
        :class="`toast--${t.tone}`"
        @click="core.dismissToast(t.id)"
      >
        <span>{{ t.tone === 'ok' ? '✅' : t.tone === 'warn' ? '⚠️' : t.tone === 'danger' ? '⛔' : 'ℹ️' }}</span>
        <span>{{ t.message }}</span>
      </div>
    </div>

    <!-- Achievement rail -->
    <transition name="pop">
      <div v-if="achievementCount > 0 && ui.activeView === 'viewport'" class="achievement-rail mono">
        <span class="eyebrow">Achievements</span>
        <div class="achievement-rail__list">
          <button
            v-for="a in achievementList.filter((x) => state.achievements.includes(x.id))"
            :key="a.id"
            class="achievement-pill"
            :title="`${a.label} — ${a.hint}`"
          >
            {{ a.icon }}
          </button>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.app-shell {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  background:
    radial-gradient(1400px 900px at 50% -10%, color-mix(in srgb, var(--accent) 10%, transparent), transparent 70%),
    var(--bg-void);
  color: var(--text-hi);
  overflow: hidden;
}

/* ------------------------------------------------------------------ header */

.app-header {
  position: relative;
  z-index: var(--z-hud);
  flex: none;
  height: var(--header-h);
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 calc(14px + var(--safe-right)) 0 calc(14px + var(--safe-left));
  border-radius: 0;
  border-left: 0;
  border-right: 0;
  border-top: 0;
  box-shadow: 0 10px 34px -22px rgba(0, 0, 0, 0.9);
  background: color-mix(in srgb, var(--bg-deep) 74%, transparent);
}

.brand {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.brand__mark {
  display: grid;
  place-items: center;
  filter: drop-shadow(0 0 12px var(--accent-glow));
}

.brand__text {
  min-width: 0;
}

.brand__title {
  font-size: 14.5px;
  letter-spacing: 0.13em;
  font-weight: 800;
  line-height: 1.05;
  white-space: nowrap;
  background: linear-gradient(92deg, var(--accent-amber), var(--accent) 62%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}

.brand__title span {
  display: block;
  font-size: 8.5px;
  letter-spacing: 0.42em;
  color: var(--text-lo);
  -webkit-text-fill-color: var(--text-lo);
  margin-top: 2px;
}

.brand__sub {
  display: none;
  font-size: 9px;
  letter-spacing: 0.16em;
  color: var(--text-lo);
  text-transform: uppercase;
}

.device-toggle {
  flex: none;
}

.header-sensors {
  display: flex;
  gap: 5px;
  flex: none;
}

.header-stats {
  display: flex;
  gap: 16px;
  flex: none;
}

.hstat {
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-size: 12.5px;
  text-align: right;
}

.hstat strong {
  font-weight: 700;
  letter-spacing: -0.01em;
}

.hstat--fps strong {
  min-width: 22px;
}

.role-btn {
  flex: none;
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.theme-swatches {
  display: flex;
  gap: 5px;
  padding: 3px;
  border-radius: 99px;
  background: var(--bg-inset);
  border: 1px solid var(--border);
  flex: none;
}

.theme-swatch {
  width: 17px;
  height: 17px;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 30%, #fff2, transparent 60%), var(--swatch);
  border: 1px solid color-mix(in srgb, var(--swatch) 60%, transparent);
  transition: transform var(--dur-fast) var(--ease-spring), box-shadow var(--dur-fast);
}

.theme-swatch:hover {
  transform: scale(1.14);
}

.theme-swatch.is-active {
  box-shadow: 0 0 0 2px var(--bg-deep), 0 0 0 3.5px var(--swatch), 0 0 16px var(--swatch);
  transform: scale(1.1);
}

.apk-btn {
  flex: none;
}

/* -------------------------------------------------------------------- main */

.app-main {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  padding: 10px calc(10px + var(--safe-right)) calc(var(--dock-h) + 14px + var(--safe-bottom)) calc(10px + var(--safe-left));
  gap: 10px;
}

.stage {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  border-radius: var(--radius-xl);
  overflow: hidden;
  background: #050a12;
  border: 1px solid var(--border-lo);
  box-shadow: var(--shadow-lg), inset 0 0 90px rgba(0, 0, 0, 0.6);
  transition: flex-basis var(--dur-slow) var(--ease-out);
}

.stage__host {
  position: absolute;
  inset: 0;
}

/* Phone frame preview inside the desktop stage */
.stage--mobile {
  flex: 0 0 auto;
  width: min(392px, 44vw);
  height: min(calc(100% - 6px), 846px);
  margin: 0 auto;
  border-radius: 44px;
  border: 9px solid #10151c;
  box-shadow:
    0 0 0 1.5px #2a3440,
    0 40px 90px -34px rgba(0, 0, 0, 0.95),
    inset 0 0 60px rgba(0, 0, 0, 0.7);
}

.stage--mobile .stage__host {
  border-radius: 35px;
  overflow: hidden;
}

.phone-chrome {
  position: absolute;
  inset: 0;
  pointer-events: none;
  border-radius: inherit;
}

.phone-notch {
  position: absolute;
  top: 7px;
  left: 50%;
  transform: translateX(-50%);
  width: 96px;
  height: 18px;
  border-radius: 0 0 14px 14px;
  background: #05070b;
  box-shadow: inset 0 -1px 0 rgba(255, 255, 255, 0.05);
}

.phone-btn {
  position: absolute;
  width: 3px;
  border-radius: 2px;
  background: #2a3440;
}

.phone-btn--power { right: -3px; top: 150px; height: 58px; }
.phone-btn--vol { left: -3px; top: 120px; height: 38px; }
.phone-btn--vol2 { left: -3px; top: 168px; height: 38px; }

.phone-label {
  position: absolute;
  left: 50%;
  bottom: 5px;
  transform: translateX(-50%);
  font-size: 8px;
  letter-spacing: 0.14em;
  color: var(--text-lo);
  opacity: 0.55;
  white-space: nowrap;
}

/* ----------------------------------------------------------------- workshop */

.workshop {
  position: relative;
  z-index: var(--z-overlay);
  flex: 0 0 clamp(360px, 36vw, 520px);
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-radius: var(--radius-xl);
  background: var(--bg-panel);
}

.workshop__head {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-lo);
  flex: none;
}

.workshop__icon {
  font-size: 15px;
  filter: drop-shadow(0 0 8px var(--accent-glow));
}

.workshop__title {
  font-size: 12.5px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-mid);
}

.workshop__body {
  flex: 1 1 auto;
  min-height: 0;
  padding: 14px;
  overscroll-behavior: contain;
}

/* --------------------------------------------------------------------- dock */

.dock {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  bottom: calc(10px + var(--safe-bottom));
  z-index: var(--z-dock);
  padding: 6px 10px;
  border-radius: 26px;
  background: color-mix(in srgb, var(--bg-deep) 82%, transparent);
  border: 1px solid var(--border);
  box-shadow: 0 22px 60px -22px rgba(0, 0, 0, 0.95), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  backdrop-filter: var(--glass-blur);
  -webkit-backdrop-filter: var(--glass-blur);
}

.dock__glow {
  position: absolute;
  top: 5px;
  bottom: 5px;
  left: var(--blob);
  width: 52px;
  transform: translateX(-50%);
  border-radius: 18px;
  background: radial-gradient(circle, var(--accent-glow), transparent 70%);
  filter: blur(9px);
  pointer-events: none;
  transition: left 60ms linear;
  opacity: 0.75;
}

.dock__track {
  position: relative;
  display: flex;
  gap: 2px;
}

.dock__item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  min-width: 58px;
  padding: 6px 8px 4px;
  border-radius: 18px;
  color: var(--text-lo);
  transition:
    color var(--dur-fast) var(--ease-out),
    background var(--dur-fast) var(--ease-out),
    transform var(--dur) var(--ease-spring);
}

.dock__item:hover {
  color: var(--text-hi);
  background: var(--bg-hover);
}

.dock__item.is-active {
  color: var(--accent);
  background: linear-gradient(180deg, var(--accent-soft), transparent);
}

.dock__item.is-active .dock__icon {
  transform: translateY(-1px) scale(1.1);
  filter: drop-shadow(0 0 10px var(--accent-glow));
}

.dock__icon {
  font-size: 17px;
  line-height: 1;
  transition: transform var(--dur) var(--ease-spring);
}

.dock__label {
  font-size: 8.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  opacity: 0.85;
}

.dock__dot {
  position: absolute;
  top: 5px;
  right: 11px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent);
}

.dock__dot--rec {
  background: var(--accent-danger);
  box-shadow: 0 0 8px var(--accent-danger);
  animation: pulse-dot 1.1s ease-in-out infinite;
}

/* ------------------------------------------------------------------ modals */

.modal__inner {
  display: flex;
  flex-direction: column;
  max-height: inherit;
  border-radius: var(--radius-xl);
}

.modal--narrow .modal__inner {
  max-height: min(80vh, 640px);
}

.shortcut-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 6px 18px;
}

.shortcut-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: var(--text-mid);
  padding: 3px 0;
}

.shortcut-keys {
  display: flex;
  gap: 3px;
  flex: none;
}

kbd {
  display: inline-block;
  min-width: 21px;
  padding: 2px 5px;
  border-radius: 5px;
  border: 1px solid var(--border);
  border-bottom-width: 2px;
  background: var(--bg-inset);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-align: center;
  color: var(--text-hi);
}

/* -------------------------------------------------------------------- boot */

.boot-layer {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: grid;
  place-items: center;
  background:
    radial-gradient(1100px 620px at 50% 32%, color-mix(in srgb, var(--accent) 9%, transparent), transparent 68%),
    var(--bg-void);
}

.boot-card {
  width: min(440px, calc(100vw - 40px));
  padding: 30px 28px 24px;
  border-radius: var(--radius-xl);
  text-align: center;
}

.boot-mark {
  font-size: 40px;
  filter: drop-shadow(0 0 26px var(--accent-glow));
  animation: float-y 2.6s ease-in-out infinite;
}

.boot-title {
  margin-top: 8px;
  font-size: 17px;
  letter-spacing: 0.2em;
  font-weight: 800;
  background: linear-gradient(92deg, var(--accent-amber), var(--accent) 70%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}

.boot-sub {
  margin-top: 6px;
  font-size: 10.5px;
  letter-spacing: 0.14em;
  color: var(--text-lo);
}

.boot-meter {
  margin: 18px 0 12px;
}

.boot-phase {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 10.5px;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--text-mid);
}

/* ------------------------------------------------------------- achievement */

.achievement-rail {
  position: fixed;
  left: calc(14px + var(--safe-left));
  bottom: calc(var(--dock-h) + 18px + var(--safe-bottom));
  z-index: var(--z-hud);
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border-radius: var(--radius);
  background: color-mix(in srgb, var(--bg-deep) 78%, transparent);
  border: 1px solid var(--border-lo);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
}

.achievement-rail__list {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  max-width: 190px;
}

.achievement-pill {
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--accent-soft);
  border: 1px solid var(--border);
  font-size: 12px;
  transition: transform var(--dur-fast) var(--ease-spring);
}

.achievement-pill:hover {
  transform: scale(1.14);
}

/* --------------------------------------------------------------- responsive */

@media (max-width: 1320px) {
  .brand__sub { display: none; }
  .header-stats { gap: 10px; }
}

@media (max-width: 1120px) {
  .header-sensors { display: none; }
}

@media (max-width: 980px) {
  .app-header { gap: 8px; padding-inline: 8px; }
  .device-toggle .seg__btn { padding: 5px 8px; font-size: 10px; }
  .header-stats .hstat:nth-child(2) { display: none; }
  .role-btn { display: none; }
  .apk-btn { display: none; }
  .stage--mobile { width: min(360px, 60vw); }
  .workshop { flex-basis: 340px; }
}

@media (max-width: 760px) {
  .brand__title { font-size: 12px; letter-spacing: 0.08em; }
  .device-toggle .seg__btn { padding: 5px 7px; font-size: 9.5px; }
  .theme-swatches { display: none; }
  .app-main { padding-bottom: calc(var(--dock-h) + 8px + var(--safe-bottom)); }
  .dock { padding: 4px 6px; }
  .dock__item { min-width: 44px; padding: 5px 5px 3px; }
  .dock__label { font-size: 7.5px; }
  .workshop {
    position: absolute;
    inset: 10px 10px calc(var(--dock-h) + 18px) 10px;
    flex-basis: auto;
  }
  .stage--mobile { width: 100%; }
  .achievement-rail { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .boot-mark { animation: none; }
}
</style>
