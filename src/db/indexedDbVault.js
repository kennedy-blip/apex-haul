/**
 * APEX-HAUL: OVERLAND — offline-first IndexedDB vault
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Database: apex_haul_overland_db_v1
 *
 *   1. career_profile       cash, XP rank, completed contracts, unlocked trucks
 *   2. garage_builds        engine tune, tyre compound, CTIS preset, suspension,
 *                           snorkel, paint per-vehicle
 *   3. custom_overland_maps user-sculpted terrain + OVERLAND-MAP:// seeds
 *   4. blackbox_replays     60 Hz ghost recordings + 4-channel telemetry
 *   5. offline_sync_queue   PENDING_SYNC payouts / telemetry / shared maps
 *
 * Everything is promise-based, defensive (private browsing / Safari quota) and
 * works with zero network. A tiny localStorage mirror keeps the role and last
 * session alive even if IndexedDB is blocked entirely.
 */

export const DB_NAME = 'apex_haul_overland_db_v1'
export const DB_VERSION = 1

export const STORES = Object.freeze({
  CAREER: 'career_profile',
  GARAGE: 'garage_builds',
  MAPS: 'custom_overland_maps',
  REPLAYS: 'blackbox_replays',
  SYNC: 'offline_sync_queue',
})

const STORE_DEFS = [
  { name: STORES.CAREER, keyPath: 'id', indexes: [] },
  { name: STORES.GARAGE, keyPath: 'id', indexes: [{ name: 'vehicleId', keyPath: 'vehicleId' }] },
  { name: STORES.MAPS, keyPath: 'id', indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] },
  {
    name: STORES.REPLAYS,
    keyPath: 'id',
    indexes: [
      { name: 'createdAt', keyPath: 'createdAt' },
      { name: 'contractId', keyPath: 'contractId' },
    ],
  },
  {
    name: STORES.SYNC,
    keyPath: 'id',
    indexes: [
      { name: 'status', keyPath: 'status' },
      { name: 'kind', keyPath: 'kind' },
    ],
  },
]

/** Default career profile written on first boot. */
export const DEFAULT_CAREER = Object.freeze({
  id: 'primary',
  cash: 24800,
  xp: 1240,
  rank: 'Trail Driver',
  role: 'trail_driver',
  completedContracts: [],
  unlockedVehicles: ['kodiak', 'titan', 'dakar'],
  unlockedUpgrades: [],
  odometerKm: 0,
  contractsHauled: 0,
  cargoDeliveredT: 0,
  jackknifes: 0,
  winchRecoveries: 0,
  createdAt: null,
  updatedAt: null,
  settings: {
    theme: 'obsidian',
    quality: 'high',
    units: 'metric',
    audio: true,
    haptics: true,
    steerMode: 'rotary',
    timeOfDay: 9.5,
    weather: 'clear',
  },
})

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(true)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'))
  })
}

/**
 * The vault. Every public method is safe to call when IndexedDB is unavailable —
 * it degrades to an in-memory map so the game still runs (just not persistent).
 */
export class IndexedDbVault {
  constructor(name = DB_NAME) {
    this.dbName = name
    this.db = null
    this.memory = new Map() // store -> Map(key -> value), the offline fallback
    this.available = false
    this.lastError = ''
    this.writes = 0
    this.reads = 0
    this.openPromise = null
  }

  open() {
    if (this.openPromise) return this.openPromise
    this.openPromise = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        this.available = false
        this.lastError = 'IndexedDB unavailable (SSR / private mode) — using memory vault.'
        resolve(this)
        return
      }
      let req
      try {
        req = indexedDB.open(this.dbName, DB_VERSION)
      } catch (err) {
        this.available = false
        this.lastError = String(err?.message ?? err)
        resolve(this)
        return
      }
      req.onupgradeneeded = (event) => {
        const db = req.result
        for (const def of STORE_DEFS) {
          if (!db.objectStoreNames.contains(def.name)) {
            const store = db.createObjectStore(def.name, { keyPath: def.keyPath })
            for (const idx of def.indexes) store.createIndex(idx.name, idx.keyPath)
          }
        }
        void event
      }
      req.onsuccess = () => {
        this.db = req.result
        this.available = true
        this.db.onversionchange = () => {
          this.db?.close()
          this.available = false
        }
        resolve(this)
      }
      req.onerror = () => {
        this.available = false
        this.lastError = String(req.error?.message ?? req.error)
        resolve(this)
      }
      req.onblocked = () => {
        this.available = false
        this.lastError = 'IndexedDB open blocked by another tab.'
        resolve(this)
      }
    })
    return this.openPromise
  }

  async ready() {
    await this.open()
    return this
  }

  memStore(name) {
    if (!this.memory.has(name)) this.memory.set(name, new Map())
    return this.memory.get(name)
  }

  async put(store, value) {
    this.writes++
    if (!this.available) {
      this.memStore(store).set(value?.id ?? crypto.randomUUID?.() ?? String(Date.now()), value)
      return value
    }
    await this.ready()
    const tx = this.db.transaction(store, 'readwrite')
    tx.objectStore(store).put(value)
    await txDone(tx)
    return value
  }

  async get(store, key) {
    this.reads++
    if (!this.available) return this.memStore(store).get(key) ?? null
    await this.ready()
    const tx = this.db.transaction(store, 'readonly')
    const result = await idbRequest(tx.objectStore(store).get(key))
    return result ?? null
  }

  async all(store) {
    this.reads++
    if (!this.available) return [...this.memStore(store).values()]
    await this.ready()
    const tx = this.db.transaction(store, 'readonly')
    return (await idbRequest(tx.objectStore(store).getAll())) ?? []
  }

  async delete(store, key) {
    this.writes++
    if (!this.available) {
      this.memStore(store).delete(key)
      return true
    }
    await this.ready()
    const tx = this.db.transaction(store, 'readwrite')
    tx.objectStore(store).delete(key)
    await txDone(tx)
    return true
  }

  async clear(store) {
    if (!this.available) {
      this.memStore(store).clear()
      return true
    }
    await this.ready()
    const tx = this.db.transaction(store, 'readwrite')
    tx.objectStore(store).clear()
    await txDone(tx)
    return true
  }

  async count(store) {
    if (!this.available) return this.memStore(store).size
    await this.ready()
    const tx = this.db.transaction(store, 'readonly')
    return (await idbRequest(tx.objectStore(store).count())) ?? 0
  }

  // ---------------------------------------------------------------------
  // Career profile
  // ---------------------------------------------------------------------

  async loadCareer() {
    const existing = await this.get(STORES.CAREER, 'primary')
    if (existing) return existing
    const fresh = {
      ...DEFAULT_CAREER,
      completedContracts: [...DEFAULT_CAREER.completedContracts],
      unlockedVehicles: [...DEFAULT_CAREER.unlockedVehicles],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await this.put(STORES.CAREER, fresh)
    return fresh
  }

  async saveCareer(patch) {
    const curated = {}
    for (const key of Object.keys(patch ?? {})) {
      curated[key] = patch[key]
    }
    const merged = { ...(await this.loadCareer()), ...curated, updatedAt: new Date().toISOString() }
    await this.put(STORES.CAREER, merged)
    return merged
  }

  // ---------------------------------------------------------------------
  // Garage builds
  // ---------------------------------------------------------------------

  async saveGarageBuild(build) {
    const id = build.id ?? `build-${build.vehicleId}`
    const record = { ...build, id, updatedAt: new Date().toISOString() }
    await this.put(STORES.GARAGE, record)
    return record
  }

  async loadGarageBuild(vehicleId) {
    return (await this.get(STORES.GARAGE, `build-${vehicleId}`)) ?? null
  }

  async listGarageBuilds() {
    return this.all(STORES.GARAGE)
  }

  // ---------------------------------------------------------------------
  // Custom maps
  // ---------------------------------------------------------------------

  async saveMap(map) {
    const record = {
      ...map,
      id: map.id ?? `map-${Date.now().toString(36)}`,
      createdAt: map.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await this.put(STORES.MAPS, record)
    return record
  }

  async listMaps() {
    return this.all(STORES.MAPS)
  }

  async deleteMap(id) {
    return this.delete(STORES.MAPS, id)
  }

  // ---------------------------------------------------------------------
  // Black-box replays
  // ---------------------------------------------------------------------

  async saveReplay(replay) {
    const record = {
      ...replay,
      id: replay.id ?? `replay-${Date.now().toString(36)}`,
      createdAt: replay.createdAt ?? new Date().toISOString(),
    }
    await this.put(STORES.REPLAYS, record)
    return record
  }

  async listReplays() {
    return this.all(STORES.REPLAYS)
  }

  async deleteReplay(id) {
    return this.delete(STORES.REPLAYS, id)
  }

  // ---------------------------------------------------------------------
  // Offline sync queue
  // ---------------------------------------------------------------------

  /**
   * Queue a record for the Go serverless endpoint.
   * @param {'payout'|'convoy_telemetry'|'shared_map'|'leaderboard'} kind
   * @param {object} payload
   */
  async queueForSync(kind, payload) {
    const record = {
      id: `sync-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
      kind,
      payload,
      status: 'PENDING_SYNC',
      attempts: 0,
      createdAt: new Date().toISOString(),
      lastAttemptAt: null,
      lastError: null,
    }
    await this.put(STORES.SYNC, record)
    return record
  }

  async pendingSync() {
    const all = await this.all(STORES.SYNC)
    return all.filter((r) => r.status === 'PENDING_SYNC')
  }

  async markSynced(id) {
    const rec = await this.get(STORES.SYNC, id)
    if (!rec) return false
    rec.status = 'SYNCED'
    rec.lastAttemptAt = new Date().toISOString()
    await this.put(STORES.SYNC, rec)
    return true
  }

  async markSyncFailed(id, error) {
    const rec = await this.get(STORES.SYNC, id)
    if (!rec) return false
    rec.status = 'PENDING_SYNC'
    rec.attempts = (rec.attempts ?? 0) + 1
    rec.lastAttemptAt = new Date().toISOString()
    rec.lastError = String(error).slice(0, 240)
    await this.put(STORES.SYNC, rec)
    return true
  }

  /**
   * Flush the queue to the Go dispatch API.
   * @param {string} endpoint default '/api/overland_dispatch'
   * @param {{fetchImpl?:Function, timeoutMs?:number}} opts
   */
  async flushSync(endpoint = '/api/overland_dispatch', opts = {}) {
    const fetcher = opts.fetchImpl ?? (typeof fetch !== 'undefined' ? fetch : null)
    if (!fetcher) return { synced: 0, failed: 0, offline: true, error: 'fetch unavailable' }
    const pending = await this.pendingSync()
    let synced = 0
    let failed = 0
    let error = ''
    for (const rec of pending) {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 6500)
        const res = await fetcher(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: rec.kind, payload: rec.payload, queuedAt: rec.createdAt }),
          signal: controller.signal,
        })
        clearTimeout(timer)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        await this.markSynced(rec.id)
        synced++
      } catch (err) {
        error = String(err?.message ?? err)
        await this.markSyncFailed(rec.id, error)
        failed++
      }
    }
    return { synced, failed, offline: failed > 0 && synced === 0, error }
  }

  /** Queue stats for the admin inspector. */
  async syncStats() {
    const all = await this.all(STORES.SYNC)
    const byStatus = { PENDING_SYNC: 0, SYNCED: 0 }
    const byKind = {}
    for (const rec of all) {
      byStatus[rec.status] = (byStatus[rec.status] ?? 0) + 1
      byKind[rec.kind] = (byKind[rec.kind] ?? 0) + 1
    }
    return { total: all.length, byStatus, byKind, lastError: all.filter((r) => r.lastError).slice(-1)[0]?.lastError ?? null }
  }

  // ---------------------------------------------------------------------
  // Whole-vault export
  // ---------------------------------------------------------------------

  /** Complete fleet dossier for the JSON / printable report export. */
  async exportDossier() {
    const [career, garage, maps, replays, sync] = await Promise.all([
      this.loadCareer(),
      this.all(STORES.GARAGE),
      this.all(STORES.MAPS),
      this.all(STORES.REPLAYS),
      this.all(STORES.SYNC),
    ])
    return {
      format: 'APEX-HAUL-OVERLAND-DOSSIER',
      version: 1,
      exportedAt: new Date().toISOString(),
      build: '1.0.0-build.36',
      persistence: { available: this.available, database: this.dbName, lastError: this.lastError },
      career,
      garage,
      maps: maps.map((m) => ({ ...m, heights: undefined })),
      replays: replays.map((r) => ({ ...r, frames: undefined, framesCount: r.frames?.length ?? 0 })),
      syncQueue: sync,
      stats: {
        reads: this.reads,
        writes: this.writes,
        mapCount: maps.length,
        replayCount: replays.length,
        garageCount: garage.length,
        pendingSync: sync.filter((s) => s.status === 'PENDING_SYNC').length,
      },
    }
  }

  /** Human readable printable report (used by the Fleet Dossier export). */
  async exportReport() {
    const dossier = await this.exportDossier()
    const career = dossier.career
    const lines = []
    lines.push('APEX-HAUL: OVERLAND — FLEET DOSSIER')
    lines.push('='.repeat(58))
    lines.push(`Exported      : ${dossier.exportedAt}`)
    lines.push(`Build         : ${dossier.build}`)
    lines.push(`Database      : ${dossier.persistence.database}`)
    lines.push(`Persistence   : ${dossier.persistence.available ? 'IndexedDB native' : 'memory fallback'}`)
    lines.push('')
    lines.push('CAREER')
    lines.push('-'.repeat(58))
    lines.push(`Cash          : $${(career.cash ?? 0).toLocaleString('en-US')}`)
    lines.push(`XP / Rank     : ${career.xp ?? 0} XP — ${career.rank ?? 'Trail Driver'}`)
    lines.push(`Odometer      : ${Math.round(career.odometerKm ?? 0)} km`)
    lines.push(`Contracts     : ${career.contractsHauled ?? 0} hauled`)
    lines.push(`Cargo         : ${(career.cargoDeliveredT ?? 0).toFixed(1)} t delivered`)
    lines.push(`Recoveries    : ${career.winchRecoveries ?? 0} winch recoveries`)
    lines.push(`Vehicles      : ${(career.unlockedVehicles ?? []).join(', ')}`)
    lines.push('')
    lines.push('GARAGE BUILDS')
    lines.push('-'.repeat(58))
    if (dossier.garage.length === 0) lines.push('  (no saved builds)')
    for (const g of dossier.garage) {
      lines.push(`  ${g.vehicleId.padEnd(10)} ${g.compound ?? 'allterrain'} @ ${g.ctisPsi ?? '—'} PSI — ${g.tune ?? 'stock'}`)
    }
    lines.push('')
    lines.push('CUSTOM MAPS')
    lines.push('-'.repeat(58))
    if (dossier.maps.length === 0) lines.push('  (no custom maps)')
    for (const m of dossier.maps) lines.push(`  ${m.name ?? m.id} — ${m.stamps ?? '?'} stamps — ${m.seedCode?.slice(0, 30) ?? 'no code'}`)
    lines.push('')
    lines.push('BLACK-BOX REPLAYS')
    lines.push('-'.repeat(58))
    if (dossier.replays.length === 0) lines.push('  (no replays)')
    for (const r of dossier.replays) lines.push(`  ${r.name ?? r.id} — ${r.framesCount} frames — peak ${r.peakSpeedKmh ?? '?'} km/h`)
    lines.push('')
    lines.push('OFFLINE SYNC QUEUE')
    lines.push('-'.repeat(58))
    lines.push(`  pending: ${dossier.stats.pendingSync} / total ${dossier.syncQueue.length}`)
    lines.push('')
    lines.push('Generated by APEX-HAUL: OVERLAND — Heavy Simulation Division')
    return lines.join('\n')
  }

  /** Wipe everything (used by the "Factory Reset" admin action). */
  async factoryReset() {
    for (const def of STORE_DEFS) await this.clear(def.name)
    this.memory.clear()
    await this.loadCareer()
    return true
  }

  /** Lightweight health probe for the runtime inspector. */
  async health() {
    const counts = {}
    for (const def of STORE_DEFS) counts[def.name] = await this.count(def.name)
    return {
      available: this.available,
      database: this.dbName,
      version: DB_VERSION,
      counts,
      reads: this.reads,
      writes: this.writes,
      lastError: this.lastError,
      memoryOnly: !this.available,
    }
  }
}

/** Singleton used across the app. */
let singleton = null
export function getVault() {
  if (!singleton) singleton = new IndexedDbVault()
  return singleton
}

/** Tiny localStorage mirror (role, last session, theme). */
export const localMirror = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(`apex_haul_${key}`)
      return raw === null ? fallback : JSON.parse(raw)
    } catch {
      return fallback
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`apex_haul_${key}`, JSON.stringify(value))
      return true
    } catch {
      return false
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(`apex_haul_${key}`)
    } catch {
      /* ignore */
    }
  },
}

export default IndexedDbVault
