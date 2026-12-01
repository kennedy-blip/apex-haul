/**
 * APEX-HAUL: OVERLAND — open-world freight economy, A* convoy planner & AI wingman
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * 1. 10 open-world infrastructure contracts (5 hero missions + 5 recurring)
 * 2. Slope/mud/water-weighted A* over a 128×128 navmesh sampled from the terrain
 * 3. Regional cargo economy: supply, demand, seasonal multipliers, payout math
 * 4. AI wingman convoy with pure-pursuit steering, CB-radio commands and
 *    tandem-winch / push / refuel behaviours
 *
 * The A* implementation mirrors go_overland/convoy_planner.go exactly and is the
 * offline fallback for the Vercel Go serverless endpoint /api/overland_dispatch.
 */

import { clamp, saturate, lerp, smoothstep, hashString, mulberry32, G, fmtMoney } from './mathCore.js'
import { WORLD_HALF, WORLD_SIZE, LANDMARKS, TRAILS, WATER_LEVEL } from './terrainField.js'

// ---------------------------------------------------------------------------
// 1. Materials, cargo and economy
// ---------------------------------------------------------------------------

export const MATERIALS = Object.freeze({
  steelTruss: { id: 'steelTruss', label: 'Steel Bridge Truss', kg: 8400, icon: '🏗️', fragile: 0.1 },
  timberPlank: { id: 'timberPlank', label: 'Timber Bridge Planks', kg: 3200, icon: '🪵', fragile: 0.05 },
  boulderDebris: { id: 'boulderDebris', label: 'Boulder Debris', kg: 12800, icon: '🪨', fragile: 0.6 },
  fuelTanker: { id: 'fuelTanker', label: '40,000 L Fuel Tanker', kg: 34000, icon: '⛽', fragile: 0.9 },
  hydroStator: { id: 'hydroStator', label: '85 t Hydroelectric Stator', kg: 85000, icon: '⚡', fragile: 0.75 },
  timberLogs: { id: 'timberLogs', label: 'Old-Growth Timber Logs', kg: 26000, icon: '🌲', fragile: 0.2 },
  container: { id: 'container', label: '40 ft Shipping Container', kg: 21000, icon: '📦', fragile: 0.15 },
  strandedScout: { id: 'strandedScout', label: 'Stranded Scout 4×4', kg: 2400, icon: '🚙', fragile: 0.35 },
  medicalRelief: { id: 'medicalRelief', label: 'Alpine Relief Supplies', kg: 6200, icon: '🚑', fragile: 0.95 },
  rallyToyota: { id: 'rallyToyota', label: 'Rally Service Buggy', kg: 1900, icon: '🏎️', fragile: 0.3 },
})

export const REGIONS = Object.freeze({
  timberland: { id: 'timberland', label: 'Timberland Depot', supply: { timberLogs: 1.25, timberPlank: 1.1 }, demand: { steelTruss: 1.3, hydroStator: 1.15 }, mult: 1.0 },
  alpine: { id: 'alpine', label: 'Alpine Pass', supply: { medicalRelief: 1.2, boulderDebris: 1.05 }, demand: { fuel: 1.35, timberLogs: 1.2 }, mult: 1.18 },
  delta: { id: 'delta', label: 'River Delta', supply: { fuel: 1.3, boulderDebris: 1.1 }, demand: { medicalRelief: 1.25, container: 1.2 }, mult: 1.05 },
  quarry: { id: 'quarry', label: 'Granite Quarry', supply: { boulderDebris: 1.4, steelTruss: 1.2 }, demand: { timberPlank: 1.22, medicalRelief: 1.1 }, mult: 1.12 },
  coastal: { id: 'coastal', label: 'Port Meridian', supply: { container: 1.35, steelTruss: 1.15 }, demand: { timberLogs: 1.3, fuel: 1.15 }, mult: 1.0 },
})

/**
 * The 10 contracts. `hero: true` contracts permanently transform the world.
 */
export const CONTRACTS = Object.freeze([
  {
    id: 'c1_washout',
    index: 1,
    hero: true,
    title: 'Washout at Pine Gorge',
    client: 'Meru County Roads Authority',
    brief:
      'The Pine Gorge crossing washed out in the spring melt. Haul 2× steel trusses and timber planks to the north landing so the bridge crew can re-deck the span — this unlocks the northern highway shortcut.',
    cargo: ['steelTruss', 'timberPlank'],
    from: 'staging',
    to: 'gorge_bridge',
    payout: 48500,
    xp: 620,
    distanceKm: 2.6,
    difficulty: 2,
    requiredVehicle: ['titan', 'goliath', 'pacifica', 'kodiak'],
    unlocks: 'gorge_bridge',
    reward: 'Pine Gorge Bridge rebuilt — northern highway shortcut open',
    parSeconds: 300,
    terrainNote: 'Deep gorge, missing deck, 1.2 m ford at the bottom.',
  },
  {
    id: 'c2_rockslide',
    index: 2,
    hero: true,
    title: 'Rockslide Clearance',
    client: 'Alpine Switchback Maintenance',
    brief:
      'A rockslide has buried three hairpins above the pass. Bring the 6×6 crane rig, clear 12.8 t of boulder debris and re-open the switchbacks before the medical convoy is due.',
    cargo: ['boulderDebris'],
    from: 'alpine_pass',
    to: 'summit',
    payout: 61200,
    xp: 780,
    distanceKm: 1.7,
    difficulty: 4,
    requiredVehicle: ['titan', 'goliath'],
    unlocks: 'alpine_switchback',
    reward: 'Alpine Switchbacks cleared — 24% grade no longer blocked',
    parSeconds: 420,
    terrainNote: 'Black ice above 180 m, 24% grade, crane work required.',
  },
  {
    id: 'c3_tanker',
    index: 3,
    hero: true,
    title: 'Bogged Fuel Tanker Rescue',
    client: 'Delta Fuel Logistics',
    brief:
      'A 40,000-litre tanker is axle-deep in the river delta bog. Winch it out, hitch the salvage line and tow it to the logging depot without puncturing the barrel.',
    cargo: ['fuelTanker'],
    from: 'delta_camp',
    to: 'depot',
    payout: 74800,
    xp: 940,
    distanceKm: 4.1,
    difficulty: 4,
    requiredVehicle: ['titan', 'goliath'],
    unlocks: null,
    reward: 'Delta salvage crane permanently staged at River Camp',
    parSeconds: 480,
    terrainNote: 'Bog mud μ=0.34, 0.9 m water, 34 t dead weight.',
    winch: true,
  },
  {
    id: 'c4_stator',
    index: 4,
    hero: true,
    title: 'Super-Heavy Hydroelectric Stator',
    client: 'Meridian Hydro',
    brief:
      'The 85-ton stator must reach the penstock staging pad up a muddy 24% grade. You will need tandem AI convoy power — command your wingman to push from behind.',
    cargo: ['hydroStator'],
    from: 'coast_port',
    to: 'quarry',
    payout: 128500,
    xp: 1480,
    distanceKm: 7.8,
    difficulty: 5,
    requiredVehicle: ['goliath'],
    unlocks: 'quarry_haul',
    reward: 'Quarry haul road graded — 8×8 low-boy available at Port Meridian',
    parSeconds: 720,
    terrainNote: '85 t payload, 24% grade, requires tandem push convoy.',
    convoy: true,
  },
  {
    id: 'c5_midnight',
    index: 5,
    hero: true,
    title: 'Midnight Timber Express',
    client: 'Overland Timber Co.',
    brief:
      'A timed night haul: 26 t of old-growth timber from the spur to the depot before the mill starts at 04:00. No headlights on the ridge road, Jake brake only on the descent.',
    cargo: ['timberLogs'],
    from: 'depot',
    to: 'staging',
    payout: 89900,
    xp: 1120,
    distanceKm: 1.1,
    difficulty: 4,
    requiredVehicle: ['titan', 'goliath'],
    unlocks: null,
    reward: 'Dakar Rally stages unlocked on the coastal circuit',
    parSeconds: 540,
    terrainNote: 'Night run, fog, 26% descents, 22:00–04:00 window.',
    night: true,
  },
  {
    id: 'c6_relief',
    index: 6,
    hero: false,
    title: 'Alpine Relief Corridor',
    client: 'Search & Rescue Meru',
    brief: 'Fragile medical supplies must reach the pass relay before the storm closes in. Keep cargo damage below 5%.',
    cargo: ['medicalRelief'],
    from: 'coast_port',
    to: 'alpine_pass',
    payout: 22400,
    xp: 310,
    distanceKm: 4.7,
    difficulty: 3,
    requiredVehicle: ['kodiak', 'titan', 'goliath'],
    unlocks: null,
    reward: 'Rescue contract chain opened',
    parSeconds: 420,
    terrainNote: 'Fragile cargo, snow squalls, 18% grade.',
  },
  {
    id: 'c7_scout',
    index: 7,
    hero: false,
    title: 'Stranded Scout Recovery',
    client: 'Trail Guard',
    brief: 'A Kodiak scout is stranded mid-bog at the timber spur. Crane it onto the deck and deliver it intact.',
    cargo: ['strandedScout'],
    from: 'depot',
    to: 'staging',
    payout: 16900,
    xp: 240,
    distanceKm: 1.1,
    difficulty: 2,
    requiredVehicle: ['titan', 'goliath'],
    unlocks: null,
    reward: 'Recovery rank +1',
    parSeconds: 300,
    crane: true,
    terrainNote: 'Crane lift required, soft ground.',
  },
  {
    id: 'c8_container',
    index: 8,
    hero: false,
    title: 'Port to Quarry Container Run',
    client: 'Meridian Freight',
    brief: 'Two 40 ft containers from the port terminal to the quarry works. Watch the coastal crosswind.',
    cargo: ['container'],
    from: 'coast_port',
    to: 'quarry',
    payout: 31200,
    xp: 380,
    distanceKm: 4.4,
    difficulty: 3,
    requiredVehicle: ['pacifica', 'goliath'],
    unlocks: null,
    reward: 'Port priority loading unlocked',
    parSeconds: 600,
    trailer: true,
    terrainNote: 'Crosswinds on the coast road, 16.4 km.',
  },
  {
    id: 'c9_rally',
    index: 9,
    hero: false,
    title: 'Dakar Coastal Rally Stage',
    client: 'Dakar Raid Series',
    brief: 'Three timed stages along the coastal circuit in the Trophy Truck. Beat the 4:20 storm window.',
    cargo: ['rallyToyota'],
    from: 'staging',
    to: 'coast_port',
    payout: 41800,
    xp: 560,
    distanceKm: 2.5,
    difficulty: 5,
    requiredVehicle: ['dakar'],
    unlocks: null,
    reward: 'Rally livery + stage licenses',
    parSeconds: 260,
    rally: true,
    terrainNote: 'Gravel at 140 km/h, jumps, salt flats.',
  },
  {
    id: 'c10_summit',
    index: 10,
    hero: false,
    title: 'Whiteout Summit Fuel Drop',
    client: 'Summit Relay Station',
    brief: 'The summit diesel generator is down to 6 hours of fuel. Haul 18,000 L up the ice road in a snowstorm.',
    cargo: ['fuelTanker'],
    from: 'alpine_pass',
    to: 'summit',
    payout: 56600,
    xp: 720,
    distanceKm: 1.1,
    difficulty: 4,
    requiredVehicle: ['goliath', 'titan'],
    unlocks: 'summit',
    reward: 'Whiteout Summit relay unlocked',
    parSeconds: 480,
    storm: true,
    terrainNote: 'Snowstorm, black ice, 3 km visibility.',
  },
])

export const CONTRACT_BY_ID = Object.freeze(Object.fromEntries(CONTRACTS.map((c) => [c.id, c])))

// ---------------------------------------------------------------------------
// 2. A* terrain-cost route planner
// ---------------------------------------------------------------------------

/**
 * Terrain cost function:
 *   C(u→v) = d · (1 + α·m(v) + β·max(0,tanθ)² + γ·w(v))
 */
export const COST_WEIGHTS = Object.freeze({ mud: 2.4, slope: 6.1, water: 5.8, roughness: 0.35, snow: 1.15, highwayDiscount: 0.55 })

/**
 * Build a navigable cost grid from the terrain.
 * @param {any} terrain
 * @param {number} res grid resolution (cells per side)
 */
export function buildNavGrid(terrain, res = 128) {
  const cost = new Float32Array(res * res)
  const passable = new Uint8Array(res * res)
  const spacing = WORLD_SIZE / res
  for (let iz = 0; iz < res; iz++) {
    for (let ix = 0; ix < res; ix++) {
      const x = -WORLD_HALF + (ix + 0.5) * spacing
      const z = -WORLD_HALF + (iz + 0.5) * spacing
      const mud = terrain.mudAt(x, z)
      const snow = terrain.snowAt(x, z)
      // Ford search: a driver picks the shallow line across a cell, so sample a
      // 5-point stencil and keep the *shallowest* depth. Without this, a finer
      // terrain bake aliases the river thalweg into single deep cells that wall
      // off the whole crossing (the washout at Pine Gorge, for one).
      const probe = spacing * 0.34
      const water = Math.min(
        terrain.waterAt(x, z),
        terrain.waterAt(x + probe, z),
        terrain.waterAt(x - probe, z),
        terrain.waterAt(x, z + probe),
        terrain.waterAt(x, z - probe)
      )
      const slope = terrain.slopeAt(x, z)
      const surf = terrain.surfaceIdAt(x, z)
      const tanTheta = Math.tan(Math.min(slope, 1.35))
      let c = 1
      c += COST_WEIGHTS.mud * mud
      c += COST_WEIGHTS.slope * Math.max(0, tanTheta) * Math.max(0, tanTheta)
      c += COST_WEIGHTS.water * saturate(water / 2.4)
      c += COST_WEIGHTS.snow * snow * 0.5
      c += COST_WEIGHTS.roughness * (surf === 5 ? 1 : 0)
      // asphalt and rebuilt bridge are cheap highways
      if (surf === 0 || surf === 9) c *= COST_WEIGHTS.highwayDiscount
      const i = iz * res + ix
      cost[i] = c
      // impassable: extreme slope or deep water beyond a ford
      // deep water is crossable up to a 4.6 m ford with a snorkel rig
      passable[i] = slope < 0.72 && water < 4.6 ? 1 : 0
    }
  }
  return { res, spacing, cost, passable, terrain }
}

function worldToCell(grid, x, z) {
  return {
    ix: clamp(Math.floor((x + WORLD_HALF) / grid.spacing), 0, grid.res - 1),
    iz: clamp(Math.floor((z + WORLD_HALF) / grid.spacing), 0, grid.res - 1),
  }
}

function cellToWorld(grid, ix, iz) {
  return { x: -WORLD_HALF + (ix + 0.5) * grid.spacing, z: -WORLD_HALF + (iz + 0.5) * grid.spacing }
}

/** Binary min-heap keyed by f-score. */
class MinHeap {
  constructor() {
    this.items = []
    this.keys = []
  }
  get size() {
    return this.items.length
  }
  push(item, key) {
    const items = this.items
    const keys = this.keys
    items.push(item)
    keys.push(key)
    let i = items.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (keys[p] <= keys[i]) break
      ;[keys[p], keys[i]] = [keys[i], keys[p]]
      ;[items[p], items[i]] = [items[i], items[p]]
      i = p
    }
  }
  pop() {
    const items = this.items
    const keys = this.keys
    const top = items[0]
    const last = items.pop()
    const lastKey = keys.pop()
    if (items.length > 0) {
      items[0] = last
      keys[0] = lastKey
      let i = 0
      const n = items.length
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let smallest = i
        if (l < n && keys[l] < keys[smallest]) smallest = l
        if (r < n && keys[r] < keys[smallest]) smallest = r
        if (smallest === i) break
        ;[keys[smallest], keys[i]] = [keys[i], keys[smallest]]
        ;[items[smallest], items[i]] = [items[i], items[smallest]]
        i = smallest
      }
    }
    return top
  }
}

/**
 * Slope/mud/water weighted A* across the nav grid.
 * @param {any} grid output of buildNavGrid
 * @param {{x:number,z:number}} start
 * @param {{x:number,z:number}} goal
 * @param {{maxNodes?:number, heuristicWeight?:number}} opts
 * @returns {{path:Array<{x:number,z:number}>, cost:number, nodes:number, ms:number, ok:boolean}}
 */
export function planRoute(grid, start, goal, opts = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const maxNodes = opts.maxNodes ?? 90000
  const hWeight = opts.heuristicWeight ?? 1.06
  const { res, spacing, cost, passable } = grid
  const s = worldToCell(grid, start.x, start.z)
  const g = worldToCell(grid, goal.x, goal.z)
  const N = res * res
  const gScore = new Float32Array(N).fill(Infinity)
  const cameFrom = new Int32Array(N).fill(-1)
  const closed = new Uint8Array(N)
  const startIdx = s.iz * res + s.ix
  const goalIdx = g.iz * res + g.ix
  const heuristic = (ix, iz) => {
    const dx = (ix - g.ix) * spacing
    const dz = (iz - g.iz) * spacing
    return Math.hypot(dx, dz) * hWeight
  }
  const heap = new MinHeap()
  gScore[startIdx] = 0
  heap.push(startIdx, heuristic(s.ix, s.iz))
  const dirs = [
    [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
    [1, 1, 1.4142], [1, -1, 1.4142], [-1, 1, 1.4142], [-1, -1, 1.4142],
  ]
  let visited = 0
  let found = false
  while (heap.size > 0 && visited < maxNodes) {
    const current = heap.pop()
    if (closed[current]) continue
    closed[current] = 1
    visited++
    if (current === goalIdx) {
      found = true
      break
    }
    const cx = current % res
    const cz = (current / res) | 0
    for (const [dx, dz, len] of dirs) {
      const nx = cx + dx
      const nz = cz + dz
      if (nx < 0 || nz < 0 || nx >= res || nz >= res) continue
      const nIdx = nz * res + nx
      if (!passable[nIdx] && nIdx !== goalIdx) continue
      const stepCost = len * spacing * 0.5 * (cost[current] + cost[nIdx]) * 0.5
      const tentative = gScore[current] + stepCost
      if (tentative < gScore[nIdx]) {
        gScore[nIdx] = tentative
        cameFrom[nIdx] = current
        heap.push(nIdx, tentative + heuristic(nx, nz))
      }
    }
  }
  const path = []
  if (found) {
    let cur = goalIdx
    while (cur !== -1 && cur !== startIdx) {
      const w = cellToWorld(grid, cur % res, (cur / res) | 0)
      path.push(w)
      cur = cameFrom[cur]
    }
    path.push({ x: start.x, z: start.z })
    path.reverse()
    // light smoothing so the wheel never zig-zags on the cell lattice
    const smoothed = smoothPath(path, 2)
    const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0
    return { path: smoothed, cost: gScore[goalIdx], nodes: visited, ms, ok: true }
  }
  const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0
  // The A* can run out of budget on a pathological map, but the convoy must
  // still roll: fall back to the trail polyline (and then the straight line).
  const fallback = trailPolyline(start, goal) ?? [start, goal]
  return { path: fallback, cost: Infinity, nodes: visited, ms, ok: false, fallback: true }
}

/**
 * Trail-aware fallback used when A* exhausts its node budget. Walks the road
 * network (nearest trail from each landmark, joined through shared nodes) so
 * even the degraded route follows drivable ground instead of a canyon wall.
 */
function trailPolyline(start, goal) {
  try {
    if (!TRAILS?.length) return null
    const nearest = (pt) => {
      let best = null
      let bestD = Infinity
      for (const trail of TRAILS) {
        for (const node of trail.points) {
          const d = Math.hypot(node[0] - pt.x, node[1] - pt.z)
          if (d < bestD) {
            bestD = d
            best = { trail, index: trail.points.indexOf(node) }
          }
        }
      }
      return best
    }
    const a = nearest(start)
    const b = nearest(goal)
    if (!a || !b) return null
    const pts = []
    const pushTrail = (trail, from, to) => {
      const step = from <= to ? 1 : -1
      for (let i = from; i !== to + step; i += step) {
        const n = trail.points[i]
        if (n) pts.push({ x: n[0], z: n[1] })
      }
    }
    pts.push({ x: start.x, z: start.z })
    if (a.trail === b.trail) {
      pushTrail(a.trail, a.index, b.index)
    } else {
      // walk toward the end of the first trail that is closest to the goal,
      // then hop to the second trail's closest node.
      pushTrail(a.trail, a.index, a.index <= a.trail.points.length / 2 ? a.trail.points.length - 1 : 0)
      pushTrail(b.trail, b.index, b.index <= b.trail.points.length / 2 ? b.trail.points.length - 1 : 0)
    }
    pts.push({ x: goal.x, z: goal.z })
    return pts.length >= 2 ? pts : null
  } catch {
    return null
  }
}

function smoothPath(path, iterations = 2) {
  let out = path.map((p) => ({ x: p.x, z: p.z }))
  for (let k = 0; k < iterations; k++) {
    const next = out.map((p, i) => {
      if (i === 0 || i === out.length - 1) return p
      return {
        x: (out[i - 1].x + p.x * 2 + out[i + 1].x) / 4,
        z: (out[i - 1].z + p.z * 2 + out[i + 1].z) / 4,
      }
    })
    out = next
  }
  return out
}

/** Route summary used by the dispatch HUD. */
export function describeRoute(route, terrain, vehicleSpec) {
  // Even a degraded (fallback) route must report a real distance so the
  // dispatch HUD never renders `undefined km`.
  if (!route.ok) {
    let fallbackLen = 0
    for (let i = 1; i < (route.path?.length ?? 0); i++) {
      fallbackLen += Math.hypot(route.path[i].x - route.path[i - 1].x, route.path[i].z - route.path[i - 1].z)
    }
    return {
      ...route,
      segments: [],
      lengthM: fallbackLen,
      distanceKm: fallbackLen / 1000,
      maxSlopeDeg: 0,
      maxSlopePct: 0,
      mudCells: 0,
      waterCells: 0,
      waterCrossings: 0,
      etaMinutes: fallbackLen / ((vehicleSpec?.trophy ? 18 : 8) * 1000) / 60 * 60 * 60 / 60,
      climbKj: 0,
      degraded: true,
    }
  }
  const segments = []
  let maxSlope = 0
  let mudCells = 0
  let waterCells = 0
  let length = 0
  for (let i = 1; i < route.path.length; i++) {
    const a = route.path[i - 1]
    const b = route.path[i]
    const d = Math.hypot(b.x - a.x, b.z - a.z)
    length += d
    const slope = terrain.slopeAt(b.x, b.z)
    if (slope > maxSlope) maxSlope = slope
    const surf = terrain.surfaceAt(b.x, b.z)
    if (surf.key === 'mud' || surf.key === 'snow') mudCells++
    if (surf.key === 'water') waterCells++
  }
  // climb energy for the given rig
  const climbKj = vehicleSpec ? ((vehicleSpec.massKg * G * maxSlope * 200) / 1000) : 0
  return {
    ...route,
    segments,
    lengthM: length,
    distanceKm: length / 1000,
    maxSlopeDeg: (maxSlope * 180) / Math.PI,
    maxSlopePct: Math.tan(maxSlope) * 100,
    mudCells,
    waterCells,
    waterCrossings: waterCells,
    nodes: route.nodes,
    ms: route.ms,
    etaMinutes: length / Math.max(2, ((vehicleSpec?.trophy ? 18 : 8) * 1000) / 60),
    climbKj,
  }
}

// ---------------------------------------------------------------------------
// 3. Freight economy
// ---------------------------------------------------------------------------

export class FreightEconomy {
  constructor(seed = 36) {
    this.seed = seed
    this.day = 36
    this.market = {}
    this.rand = mulberry32(hashString(`overland-economy-${seed}`))
    this.refresh()
  }

  refresh() {
    for (const key of Object.keys(REGIONS)) {
      const region = REGIONS[key]
      const price = {}
      for (const mat of Object.keys(MATERIALS)) {
        const supply = region.supply[mat] ?? 1
        const demand = region.demand[mat] ?? 0.86
        const noise = 0.9 + this.rand() * 0.24
        price[mat] = clamp(10.5 * demand * noise * (1.2 - supply * 0.2) * region.mult, 3, 46)
      }
      this.market[key] = price
    }
  }

  /** k$/t rate for a lane. */
  laneRate(fromRegion, toRegion, materialId) {
    const a = this.market[fromRegion]?.[materialId] ?? 10
    const b = this.market[toRegion]?.[materialId] ?? 10
    return Math.max(2, b - a * 0.4)
  }

  quote(contract, vehicleSpec) {
    const fromRegion = this.regionFor(contract.from)
    const toRegion = this.regionFor(contract.to)
    const material = contract.cargo[0]
    const tonnes = (MATERIALS[material]?.kg ?? 10000) / 1000
    const lane = this.laneRate(fromRegion, toRegion, material)
    const base = contract.payout
    const distanceMul = 0.86 + contract.distanceKm * 0.028
    const weightMul = 0.9 + Math.min(1.15, tonnes / 26)
    const skillMul = 0.88 + contract.difficulty * 0.06
    const rigBonus = vehicleSpec?.trophy ? 1.12 : vehicleSpec?.id === 'goliath' ? 1.06 : 1
    const total = Math.round(base * distanceMul * weightMul * skillMul * rigBonus)
    return {
      contractId: contract.id,
      material,
      tonnes,
      laneRateKPerTonne: lane,
      base,
      distanceMul,
      weightMul,
      skillMul,
      total,
      formatted: fmtMoney(total),
      deadheadKm: contract.distanceKm * 0.35,
    }
  }

  regionFor(landmarkId) {
    const landmark = LANDMARKS.find((l) => l.id === landmarkId)
    if (!landmark) return 'timberland'
    const x = landmark.x
    const z = landmark.z
    if (x < -1400) return 'coastal'
    if (z < -1000) return 'alpine'
    if (x > 1100) return 'quarry'
    if (Math.abs(z) < 900 && x > 200) return 'delta'
    return 'timberland'
  }

  /** Contract acceptance gate (RBAC + rig compatibility). */
  canAccept(contract, { role, vehicleId, completed, unlocked }) {
    const reasons = []
    if (completed?.includes(contract.id)) return { ok: false, accepted: false, reasons: ['Contract already completed.'] }
    if (contract.hero && contract.id === 'c2_rockslide' && !completed?.includes('c1_washout')) {
      reasons.push('Requires "Washout at Pine Gorge" first — the gorge road is still washed out.')
    }
    if (contract.requiredVehicle && vehicleId && !contract.requiredVehicle.includes(vehicleId)) {
      reasons.push(`This contract needs: ${contract.requiredVehicle.join(', ')}.`)
    }
    if (contract.index >= 4 && role === 'trail_driver') {
      reasons.push('Fleet Captain clearance required for super-heavy contracts.')
    }
    if (contract.distanceKm > 15 && role === 'trail_driver') {
      reasons.push('Long-haul licence required (Fleet Captain or above).')
    }
    return { ok: reasons.length === 0, accepted: reasons.length === 0, reasons }
  }
}

// ---------------------------------------------------------------------------
// 4. AI wingman convoy
// ---------------------------------------------------------------------------

export const CONVOY_COMMANDS = Object.freeze([
  { id: 'follow', label: 'Convoy Follow', icon: '🚛', cb: 'Convoy, follow my line.', effect: 'Pure-pursuit follow at 18 m trail' },
  { id: 'tandem_winch', label: 'Tandem Winch-Tow', icon: '🪢', cb: 'Hook up tandem, pull me out.', effect: '+132 kN shared line tension' },
  { id: 'push_behind', label: 'Push From Behind', icon: '💥', cb: 'Get on my bumper and push.', effect: '+38 kN climbing assist' },
  { id: 'refuel', label: 'Refuel & Repair', icon: '⛽', cb: 'Break out the cans, I am dry.', effect: 'Refills fuel + repairs 40%' },
  { id: 'hold', label: 'Hold Position', icon: '✋', cb: 'Hold position here.', effect: 'Parks and waits' },
])

export class ConvoyWingman {
  /**
   * @param {{x:number,z:number,heading:number,vehicleId:string}} spawn
   * @param {any} terrain
   */
  constructor(spawn, terrain) {
    this.terrain = terrain
    this.x = spawn.x - 22
    this.z = spawn.z - 12
    this.heading = spawn.heading
    this.vehicleId = spawn.vehicleId ?? 'titan'
    this.speed = 0
    this.yawRate = 0
    this.command = 'follow'
    this.commandAge = 0
    this.trail = []
    this.maxTrail = 90
    this.fuelPct = 92
    this.tensionKn = 0
    this.lastCb = ''
    this.state = 'IDLE'
    this.braking = 0
    this.steer = 0
    this.radioLog = []
  }

  issueCommand(id, src = 'cb-radio') {
    const cmd = CONVOY_COMMANDS.find((c) => c.id === id)
    if (!cmd) return false
    this.command = id
    this.commandAge = 0
    this.lastCb = cmd.cb
    this.radioLog.unshift({ t: Date.now(), command: cmd.id, label: cmd.label, src })
    this.radioLog = this.radioLog.slice(0, 12)
    return true
  }

  /** Feed the leader's history so the wingman can follow the actual line. */
  recordLeader(x, z, heading) {
    const last = this.trail[this.trail.length - 1]
    if (!last || Math.hypot(x - last.x, z - last.z) > 2) {
      this.trail.push({ x, z, heading })
      if (this.trail.length > this.maxTrail) this.trail.shift()
    }
  }

  trailPointBehind(distanceM) {
    let acc = 0
    for (let i = this.trail.length - 1; i > 0; i--) {
      const a = this.trail[i]
      const b = this.trail[i - 1]
      acc += Math.hypot(b.x - a.x, b.z - a.z)
      if (acc >= distanceM) return b
    }
    return this.trail[0] ?? { x: this.x, z: this.z }
  }

  update(dt, leader) {
    this.commandAge += dt
    if (this.command === 'hold') {
      this.state = 'HOLDING'
      this.speed *= 1 - Math.min(1, dt * 3)
      this.steer *= 1 - Math.min(1, dt * 4)
      return this
    }
    if (this.command === 'refuel' && this.commandAge > 4) {
      if (leader) {
        leader.fuelL = Math.min(leader.spec.fuelTankL, leader.fuelL + leader.spec.fuelTankL * 0.55)
        leader.damagePct = clamp(leader.damagePct - 40, 0, 100)
        leader.hydrolocked = false
        leader.stallReason = ''
      }
      this.fuelPct = clamp(this.fuelPct - 18, 0, 100)
      this.command = 'follow'
      this.state = 'REFUELLED'
    }

    // ---- target: a point on the leader's trail (offset when pushing) ------
    let targetPoint
    if (this.command === 'push_behind') targetPoint = { x: leader.x, z: leader.z }
    else targetPoint = this.trailPointBehind(this.command === 'tandem_winch' ? 15 : 22)

    const dx = targetPoint.x - this.x
    const dz = targetPoint.z - this.z
    const distance = Math.hypot(dx, dz)
    const desiredHeading = Math.atan2(dx, dz)
    const headingErr = Math.atan2(Math.sin(desiredHeading - this.heading), Math.cos(desiredHeading - this.heading))
    this.steer = clamp(headingErr * 1.35, -1, 1)
    this.yawRate = lerp(this.yawRate, this.steer * 0.7, dt * 4)
    this.heading += this.yawRate * dt

    // ---- speed: match the leader with a spacing controller ----------------
    const wantSpeed = clamp((leader?.vx ?? 0) * 1.06 + (distance - 22) * 0.34, 0, 16)
    this.speed = lerp(this.speed, wantSpeed, dt * 1.8)
    const slope = this.terrain.gradeAt(this.x, this.z, this.heading)
    this.speed *= 1 - clamp(Math.max(0, slope) * 0.28, 0, 0.6) * dt
    this.x += Math.sin(this.heading) * this.speed * dt
    this.z += Math.cos(this.heading) * this.speed * dt
    this.fuelPct = clamp(this.fuelPct - dt * 0.021 * (1 + this.speed * 0.05), 0, 100)

    // ---- command effects on the leader ----------------------------------
    if (leader) {
      if (this.command === 'tandem_winch') {
        const dist = Math.hypot(leader.x - this.x, leader.z - this.z)
        this.tensionKn = dist < 30 ? clamp(132 - dist, 0, 132) : 0
        if (this.tensionKn > 4) {
          const ux = (this.x - leader.x) / Math.max(1, dist)
          const uz = (this.z - leader.z) / Math.max(1, dist)
          leader.winchPull.active = true
          leader.winchPull.x = ux * this.tensionKn * 1000
          leader.winchPull.z = uz * this.tensionKn * 1000
          leader.winchTensionN = this.tensionKn * 1000
        }
      } else if (this.command === 'push_behind') {
        const dist = Math.hypot(leader.x - this.x, leader.z - this.z)
        this.tensionKn = dist < 9 ? 38 : 0
        if (this.tensionKn > 2) {
          const ux = (leader.x - this.x) / Math.max(1, dist)
          const uz = (leader.z - this.z) / Math.max(1, dist)
          leader.winchPull.active = true
          leader.winchPull.x = ux * this.tensionKn * 1000
          leader.winchPull.z = uz * this.tensionKn * 1000
        }
      } else {
        this.tensionKn = 0
      }
    }
    this.state = this.speed > 1 ? (this.command === 'follow' ? 'FOLLOWING' : 'ASSISTING') : 'STAGED'
    return this
  }

  snapshot() {
    return {
      x: this.x, z: this.z, heading: this.heading, speedKmh: this.speed * 3.6,
      command: this.command, state: this.state, fuelPct: this.fuelPct,
      tensionKn: this.tensionKn, trail: this.trail.length, radioLog: this.radioLog.slice(0, 6),
      lastCb: this.lastCb, steer: this.steer,
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Dispatch controller used by OverlandFreightDispatch.vue
// ---------------------------------------------------------------------------

export class DispatchController {
  constructor(terrain, opts = {}) {
    this.terrain = terrain
    this.economy = new FreightEconomy(opts.seed ?? 36)
    this.grid = buildNavGrid(terrain, opts.navRes ?? 128)
    this.completed = new Set(opts.completed ?? [])
    this.active = null
    this.route = null
    this.routeSummary = null
    this.wingman = null
    this.cash = opts.cash ?? 24800
    this.xp = opts.xp ?? 1240
    this.rank = 'Trail Driver'
    this.stats = { contractsCompleted: 0, kmDriven: 0, cargoDeliveredT: 0, jackknifes: 0 }
    this.repaired = new Set()
    this.navMs = 0
  }

  /** Plan & cache a route from a contract's origin landmark to its destination. */
  planFor(contract) {
    const from = LANDMARKS.find((l) => l.id === contract.from)
    const to = LANDMARKS.find((l) => l.id === contract.to)
    if (!from || !to) return null
    this.route = planRoute(this.grid, from, to)
    this.routeSummary = describeRoute(this.route, this.terrain)
    this.navMs = this.routeSummary.ms ?? 0
    return this.routeSummary
  }

  accept(contractId, role = 'trail_driver', vehicleId = 'kodiak') {
    const contract = CONTRACT_BY_ID[contractId]
    if (!contract) return { ok: false, reason: 'Unknown contract' }
    const gate = this.economy.canAccept(contract, {
      role,
      vehicleId,
      completed: [...this.completed],
    })
    if (!gate.ok) return { ok: false, reason: gate.reasons[0], reasons: gate.reasons }
    this.active = { ...contract, startedAt: Date.now(), cargoDamagePct: 0, progressPct: 0, status: 'active' }
    const route = this.planFor(contract)
    return { ok: true, contract: this.active, route }
  }

  progress(x, z) {
    if (!this.active) return 0
    const to = LANDMARKS.find((l) => l.id === this.active.to)
    if (!to) return 0
    const from = LANDMARKS.find((l) => l.id === this.active.from)
    const total = Math.hypot(to.x - from.x, to.z - from.z)
    const remaining = Math.hypot(to.x - x, to.z - z)
    this.active.progressPct = clamp((1 - remaining / Math.max(1, total)) * 100, 0, 100)
    return this.active.progressPct
  }

  /** Player arrived at the drop landmark (within tolerance). */
  arrive(x, z, tolerance = 42) {
    if (!this.active) return { ok: false }
    const to = LANDMARKS.find((l) => l.id === this.active.to)
    if (!to) return { ok: false }
    const dist = Math.hypot(to.x - x, to.z - z)
    if (dist > tolerance) return { ok: false, remainingM: dist }
    const contract = this.active
    const quote = this.economy.quote(contract, null)
    const damagePenalty = Math.round(quote.total * (contract.cargoDamagePct / 120))
    const payout = Math.max(0, quote.total - damagePenalty)
    this.cash += payout
    this.xp += contract.xp
    this.completed.add(contract.id)
    this.stats.contractsCompleted++
    this.stats.cargoDeliveredT += quote.tonnes
    if (contract.unlocks) this.repaired.add(contract.unlocks)
    this.active = null
    return {
      ok: true,
      contract,
      payout,
      damagePenalty,
      xp: contract.xp,
      unlocked: contract.unlocks,
      reward: contract.reward,
      cash: this.cash,
    }
  }

  spawnWingman(leader, vehicleId = 'titan') {
    this.wingman = new ConvoyWingman(
      { x: leader.x, z: leader.z, heading: leader.heading, vehicleId },
      this.terrain
    )
    return this.wingman
  }

  updateWingman(dt, leader) {
    if (!this.wingman) return null
    this.wingman.recordLeader(leader.x, leader.z, leader.heading)
    this.wingman.update(dt, leader)
    return this.wingman
  }

  /** Available contracts filtered by completion. */
  available() {
    return CONTRACTS.map((c) => ({
      ...c,
      completed: this.completed.has(c.id),
      quote: this.economy.quote(c, null),
      locked: c.id === 'c2_rockslide' && !this.completed.has('c1_washout'),
    }))
  }

  snapshot() {
    return {
      cash: this.cash,
      xp: this.xp,
      rank: this.rank,
      completed: [...this.completed],
      active: this.active,
      route: this.routeSummary,
      wingman: this.wingman?.snapshot() ?? null,
      stats: this.stats,
      navMs: this.navMs,
      economySeed: this.economy.seed,
      day: this.economy.day,
    }
  }
}

export function createDispatchController(terrain, opts) {
  return new DispatchController(terrain, opts)
}
