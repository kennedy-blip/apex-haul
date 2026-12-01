/**
 * APEX-HAUL: OVERLAND — 3-tier role based access control
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 *   Trail Driver (standard)          — all 5 rigs, free roam, all controls
 *   Heavy-Haul Fleet Captain (pro)   — + 8x8 low-boy, B-double, crane ops,
 *                                      convoy commander, dyno/gearbox tuner
 *   Chief Simulation Engineer (admin)— + live Pacejka vectors, terrain friction
 *                                      overrides, polyglot runtime inspector
 */
import { computed, ref, watch } from 'vue'

export const ROLES = Object.freeze({
  trail_driver: {
    id: 'trail_driver',
    tier: 1,
    label: 'Trail Driver',
    short: 'Standard',
    icon: '🎒',
    color: '#00F0FF',
    blurb: 'Full access to all 5 rigs, open-world free roam, delivery contracts, winch recovery and every desktop/mobile control.',
    perks: [
      'All 5 playable vehicles',
      '3D open-world free roam',
      'Delivery contracts & winch recovery',
      'Wheel / gyro / touch / gamepad controls',
      'Black-box replay & world builder',
    ],
  },
  fleet_captain: {
    id: 'fleet_captain',
    tier: 2,
    label: 'Heavy-Haul Fleet Captain',
    short: 'Pro',
    icon: '🏅',
    color: '#F59E0B',
    blurb: 'Unlocks the 8×8 super-heavy low-boy, B-double road train, hydraulic knuckle-boom crane operator mode, AI tandem convoy command and the dyno tuner.',
    perks: [
      'Everything in Trail Driver',
      'Goliath 8×8 & B-Double road train',
      'Hydraulic knuckle-boom crane mode',
      'AI tandem convoy commander',
      'Custom dyno & gearbox ratio tuner',
    ],
  },
  chief_engineer: {
    id: 'chief_engineer',
    tier: 3,
    label: 'Chief Simulation Engineer',
    short: 'Admin',
    icon: '🧠',
    color: '#F43F5E',
    blurb: 'Real-time Pacejka slip-ratio / Bekker sinkage vectors rendered on every tyre, live terrain friction overrides and the polyglot runtime inspector.',
    perks: [
      'Everything in Fleet Captain',
      'Live tyre force vectors in 3D',
      'Terrain friction overrides',
      'Polyglot runtime inspector',
      'IndexedDB sync queue tooling',
    ],
  },
})

export const ROLE_LIST = Object.freeze(Object.values(ROLES))

/** Capability matrix — the single source of truth for every gate in the app. */
export const CAPABILITIES = Object.freeze({
  drive_all_vehicles: 1,
  contracts_standard: 1,
  winch_recovery: 1,
  world_builder: 1,
  ghost_replay: 1,
  drive_superheavy: 2,
  crane_operator: 2,
  convoy_commander: 2,
  dyno_tuner: 2,
  contract_superheavy: 2,
  admin_vectors: 3,
  terrain_overrides: 3,
  runtime_inspector: 3,
  benchmark_suite: 3,
})

/**
 * @param {{storage?:any, initialRole?:string}} opts
 */
export function useRbac(opts = {}) {
  const store = opts.storage ?? (typeof localStorage !== 'undefined' ? {
    get: (k) => { try { const v = localStorage.getItem(k); return v === null ? null : JSON.parse(v) } catch { return null } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* ignore */ } },
  } : null)
  const stored = store?.get?.('apex_haul_role') ?? null
  const roleId = ref(stored && ROLES[stored] ? stored : opts.initialRole ?? 'trail_driver')
  const role = computed(() => ROLES[roleId.value])
  const tier = computed(() => role.value.tier)

  /** Is the current tier allowed to use this capability? */
  function can(capability) {
    const required = CAPABILITIES[capability]
    if (required === undefined) return true
    return role.value.tier >= required
  }

  /** Reason string for locked UI (shown in tooltips). */
  function reasonFor(capability) {
    const required = CAPABILITIES[capability]
    if (required === undefined) return ''
    const need = ROLE_LIST.find((r) => r.tier === required)
    return `Requires ${need?.label ?? 'higher clearance'}`
  }

  function setRole(next) {
    if (ROLES[next]) {
      roleId.value = next
      store?.set?.('apex_haul_role', next)
    }
    return roleId.value
  }

  function cycle() {
    const tiers = ROLE_LIST.slice().sort((a, b) => a.tier - b.tier)
    const idx = tiers.findIndex((r) => r.id === roleId.value)
    return setRole(tiers[(idx + 1) % tiers.length].id)
  }

  const auditLog = ref([])
  function logAction(action, detail = '') {
    auditLog.value.unshift({
      t: new Date().toISOString(),
      role: roleId.value,
      action,
      detail,
    })
    if (auditLog.value.length > 60) auditLog.value.pop()
  }

  watch(roleId, (next, prev) => {
    if (next !== prev) logAction('role_changed', `${prev} → ${next}`)
  })

  /** Flat list of granted capability ids for the current tier. */
  const capabilities = computed(() => Object.keys(CAPABILITIES).filter((cap) => can(cap)))

  const capabilityReport = computed(() =>
    Object.keys(CAPABILITIES).map((cap) => ({
      capability: cap,
      allowed: can(cap),
      requiredTier: CAPABILITIES[cap],
    }))
  )

  return {
    roleId,
    role,
    tier,
    roles: ROLE_LIST,
    can,
    reasonFor,
    setRole,
    cycle,
    auditLog,
    logAction,
    capabilityReport,
    capabilities,
  }
}

/** Vehicle gate helper shared by the garage + field switcher. */
export function vehicleAllowed(roleTier, requirementTier = 1) {
  return roleTier >= requirementTier
}

export const VEHICLE_TIERS = Object.freeze({
  kodiak: 1,
  titan: 1,
  dakar: 1,
  pacifica: 2,
  goliath: 2,
})
