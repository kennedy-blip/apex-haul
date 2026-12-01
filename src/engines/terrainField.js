/**
 * APEX-HAUL: OVERLAND — multi-biome terrain field
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * A 4096 m x 4096 m (16.78 km²) analytic world baked once into a regular
 * height grid. The same grid feeds:
 *   • the WebGL2 terrain mesh (via `meshData()`),
 *   • the Pacejka/Bekker wheel solver (`heightAt`, `surfaceAt`),
 *   • the A* route planner (`slopeAt`, `costAt`),
 *   • the world builder (`raise`, `lower`, `flood` + `rebuildRegion`).
 *
 * Layered on top is a floating-window 256×256 rut deformation field that
 * carves real 3D ruts under each tyre as it slips through soft ground.
 */
import {
  clamp,
  saturate,
  lerp,
  smoothstep,
  fbm2,
  ridged2,
  valueNoise2,
  hash2,
  mulberry32,
  wrapAngle,
} from './mathCore.js'

export const WORLD_SIZE = 4096
export const WORLD_HALF = WORLD_SIZE / 2
export const TERRAIN_RES = 512 // cells per side (desktop); mobile uses 320
export const TERRAIN_SPACING = WORLD_SIZE / TERRAIN_RES
export const WATER_LEVEL = 1.35

/** Ordered surface ids — stored as Uint8 in the grid. */
export const SURFACES = Object.freeze([
  {
    id: 0, key: 'asphalt', label: 'Coastal Asphalt', mu: 0.92, rr: 0.008, roughness: 0.12,
    bekker: { kc: 0, kphi: 0, n: 1.0 }, color: [0.135, 0.145, 0.16], dust: 0.05, wetness: 0,
  },
  {
    id: 1, key: 'gravel', label: 'Logging Gravel', mu: 0.68, rr: 0.028, roughness: 0.55,
    bekker: { kc: 520, kphi: 1080, n: 0.7 }, color: [0.32, 0.29, 0.25], dust: 0.55, wetness: 0,
  },
  {
    id: 2, key: 'mud', label: 'Bog Mud', mu: 0.34, rr: 0.075, roughness: 0.82,
    bekker: { kc: 2100, kphi: 42000, n: 1.1 }, color: [0.235, 0.185, 0.135], dust: 0.0, wetness: 0.85,
  },
  {
    id: 3, key: 'snow', label: 'Alpine Snow', mu: 0.42, rr: 0.052, roughness: 0.62,
    bekker: { kc: 1200, kphi: 24500, n: 1.42 }, color: [0.87, 0.9, 0.95], dust: 0.0, wetness: 0.25,
  },
  {
    id: 4, key: 'ice', label: 'Black Ice', mu: 0.16, rr: 0.006, roughness: 0.05,
    bekker: { kc: 0, kphi: 0, n: 1.0 }, color: [0.62, 0.72, 0.8], dust: 0.0, wetness: 0.45,
  },
  {
    id: 5, key: 'rock', label: 'Quarry Granite', mu: 0.78, rr: 0.039, roughness: 0.9,
    bekker: { kc: 9000, kphi: 240000, n: 0.55 }, color: [0.4, 0.38, 0.365], dust: 0.3, wetness: 0,
  },
  {
    id: 6, key: 'grass', label: 'Timberland Loam', mu: 0.72, rr: 0.024, roughness: 0.48,
    bekker: { kc: 900, kphi: 6200, n: 0.95 }, color: [0.19, 0.26, 0.16], dust: 0.18, wetness: 0.12,
  },
  {
    id: 7, key: 'sand', label: 'Delta Sand', mu: 0.58, rr: 0.044, roughness: 0.66,
    bekker: { kc: 1400, kphi: 15800, n: 1.28 }, color: [0.62, 0.56, 0.42], dust: 0.45, wetness: 0.2,
  },
  {
    id: 8, key: 'water', label: 'Ford Water', mu: 0.5, rr: 0.085, roughness: 0.3,
    bekker: { kc: 120, kphi: 1800, n: 1.0 }, color: [0.06, 0.19, 0.24], dust: 0.0, wetness: 1.0,
  },
  {
    id: 9, key: 'bridge', label: 'Rebuilt Bridge Deck', mu: 0.86, rr: 0.01, roughness: 0.2,
    bekker: { kc: 0, kphi: 0, n: 1.0 }, color: [0.29, 0.24, 0.18], dust: 0.02, wetness: 0,
  },
])

const SURFACE_BY_KEY = Object.freeze(Object.fromEntries(SURFACES.map((s) => [s.key, s])))
export const SURFACE_ID = Object.freeze(Object.fromEntries(SURFACES.map((s) => [s.key, s.id])))

export const BIOMES = Object.freeze({
  timberland: {
    id: 'timberland',
    label: 'Timberland Mud Logging Trails',
    icon: '🌲',
    accent: '#7CB342',
    center: [-620, 780],
  },
  alpine: {
    id: 'alpine',
    label: 'Alpine Snow Switchbacks',
    icon: '🏔️',
    accent: '#93C5FD',
    center: [720, -1320],
  },
  delta: {
    id: 'delta',
    label: 'River Delta Ford Crossings',
    icon: '🌊',
    accent: '#22D3EE',
    center: [520, 240],
  },
  quarry: {
    id: 'quarry',
    label: 'Quarry Rock-Crawling Canyon',
    icon: '🪨',
    accent: '#F97316',
    center: [1350, 940],
  },
  coastal: {
    id: 'coastal',
    label: 'Coastal Asphalt Highway',
    icon: '🛣️',
    accent: '#94A3B8',
    center: [-1690, 0],
  },
})

/** Named trail polylines — also used for mission waypoints and route seeds. */
export const TRAILS = Object.freeze([
  {
    id: 'pine_gorge',
    name: 'Pine Gorge Haul Road',
    width: 11,
    points: [[-120, 420], [-90, 180], [-40, -260], [-10, -720], [0, -1180], [20, -1420]],
  },
  {
    id: 'alpine_switchback',
    name: 'Alpine Switchback Pass',
    width: 9,
    points: [[20, -1420], [220, -1560], [480, -1620], [700, -1480], [760, -1300], [700, -1120], [860, -1000]],
  },
  {
    id: 'delta_ford',
    name: 'River Delta Ford Track',
    width: 12,
    points: [[-40, -260], [180, -120], [430, 120], [560, 300], [520, 520], [330, 700], [120, 820]],
  },
  {
    id: 'quarry_haul',
    name: 'Quarry Canyon Haul',
    width: 13,
    points: [[120, 820], [420, 940], [820, 980], [1150, 900], [1420, 940], [1620, 1120]],
  },
  {
    id: 'timber_spur',
    name: 'Timber Spur Crawler Trail',
    width: 7,
    points: [[-620, 780], [-420, 620], [-260, 400], [-180, 120], [-260, -160]],
  },
  {
    id: 'coastal_highway',
    name: 'Coastal Asphalt Highway',
    width: 16,
    points: [[-1730, 1900], [-1700, 900], [-1740, 100], [-1690, -700], [-1720, -1500], [-1660, -1900]],
  },
  {
    id: 'coast_link',
    name: 'Coast Link Gravel Road',
    width: 12,
    points: [[-1660, -1900], [-1300, -1800], [-900, -1600], [-560, -1420], [20, -1420]],
  },
])

export const LANDMARKS = Object.freeze([
  { id: 'depot', name: 'Apex Logging Depot', x: -640, z: 820, icon: '🏭', kind: 'depot' },
  { id: 'gorge_bridge', name: 'Pine Gorge Bridge', x: 10, z: -1382, icon: '🌉', kind: 'bridge' },
  { id: 'alpine_pass', name: 'Alpine Pass Relay', x: 760, z: -1300, icon: '🏔️', kind: 'pass' },
  { id: 'delta_camp', name: 'Delta River Camp', x: 540, z: 380, icon: '⛺', kind: 'camp' },
  { id: 'quarry', name: 'Granite Quarry Works', x: 1400, z: 950, icon: '🪨', kind: 'quarry' },
  { id: 'coast_port', name: 'Port Meridian Terminal', x: -1700, z: 900, icon: '⚓', kind: 'port' },
  { id: 'staging', name: 'Overland Staging Yard', x: 0, z: 430, icon: '🚩', kind: 'spawn' },
  { id: 'summit', name: 'Whiteout Summit', x: 620, z: -1640, icon: '❄️', kind: 'summit' },
])

/** Compute distance from a point to a polyline (segment-accurate). */
function polylineDistance(px, pz, pts) {
  let best = Infinity
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i][0], az = pts[i][1]
    const bx = pts[i + 1][0], bz = pts[i + 1][1]
    const abx = bx - ax, abz = bz - az
    const len2 = abx * abx + abz * abz
    let t = len2 > 1e-6 ? ((px - ax) * abx + (pz - az) * abz) / len2 : 0
    t = clamp(t, 0, 1)
    const dx = px - (ax + abx * t)
    const dz = pz - (az + abz * t)
    const d2 = dx * dx + dz * dz
    if (d2 < best) best = d2
  }
  return Math.sqrt(best)
}

/** Signed distance to the meandering river centreline (negative = inside). */
function riverField(x, z) {
  const meander = Math.sin(z * 0.0016 + 1.1) * 260 + Math.sin(z * 0.0052) * 70
  const centre = meander + 60
  const d = Math.abs(x - centre)
  const width = 150 + Math.sin(z * 0.004) * 38
  return d - width
}

/**
 * Pine Gorge — a steep washout channel crossing the haul road at z ≈ -1380.
 * The bridge is missing until Contract 1 rebuilds the deck.
 */
function gorgeCarve(x, z) {
  if (z < -1520 || z > -1240 || x < -190 || x > 230) return 0
  const spineZ = -1382 + Math.sin(x * 0.011) * 12
  const d = Math.abs(z - spineZ)
  if (d > 62) return 0
  const profile = 1 - smoothstep(16, 62, d)
  const alongX = smoothstep(-190, -120, x) * (1 - smoothstep(155, 230, x))
  return profile * alongX
}

function canyonMask(x, z) {
  const cx = 1360, cz = 930
  const dx = (x - cx) / 620
  const dz = (z - cz) / 520
  const d = dx * dx + dz * dz
  return 1 - smoothstep(0.55, 1.15, d)
}

function alpineMask(x, z) {
  // Ridge spine rising toward the north-east.
  const nx = (x + 1250) / 2400
  const nz = (-z + 300) / 1900
  const spine = smoothstep(0.18, 1.0, nx * 0.72 + nz * 0.62)
  const breakup = fbm2(x * 0.00055, z * 0.00055, 3, 2.03, 0.55, 991)
  return saturate(spine * (0.55 + breakup * 0.9))
}

function forestMask(x, z) {
  const n = fbm2(x * 0.00072 + 11.3, z * 0.00072 - 4.7, 4, 2.07, 0.52, 771)
  const west = smoothstep(300, -900, x)
  return saturate(n * 1.25 * (0.55 + west * 0.6))
}

function coastMask(x, z) {
  const edge = smoothstep(-1950, -1600, x) // 1 inland, 0 at sea
  return 1 - edge
}

/**
 * Analytic height sampler used to bake the grid and to place props.
 * @param {number} x
 * @param {number} z
 * @returns {{height:number, biome:string, rockiness:number, mud:number, snow:number, water:number, roadDist:number, river:number}}
 */
export function sampleWorld(x, z, opts = {}) {
  const seed = opts.seed ?? 1337
  const waterOffset = opts.waterOffset ?? 0

  // ---- base rolling terrain -------------------------------------------------
  let h = 6 + fbm2(x * 0.00042, z * 0.00042, 4, 2.05, 0.5, seed) * 46
  h += (fbm2(x * 0.0018, z * 0.0018, 3, 2.11, 0.5, seed + 77) - 0.5) * 9

  // ---- alpine ridge ---------------------------------------------------------
  const alp = alpineMask(x, z)
  const ridge = ridged2(x * 0.00058, z * 0.00058, 5, seed + 311)
  h += alp * (ridge * 285 + 40)

  // ---- quarry canyon --------------------------------------------------------
  const can = canyonMask(x, z)
  if (can > 0.001) {
    const bowl = smoothstep(0.1, 1.0, can)
    h -= bowl * 58
    const terrace = Math.floor(h / 9) * 9
    h = lerp(h, terrace, bowl * 0.28)
    const rim = smoothstep(0.85, 1.06, Math.sqrt(((x - 1360) / 620) ** 2 + ((z - 930) / 520) ** 2))
    h += rim * 26
  }

  // ---- pine gorge washout ---------------------------------------------------
  const gorge = gorgeCarve(x, z)
  if (gorge > 0.001) {
    h = lerp(h, -9.2, Math.pow(gorge, 1.15) * 0.95)
  }

  // ---- river delta ----------------------------------------------------------
  const river = riverField(x, z)
  const riverInfluence = 1 - smoothstep(-10, 140, river)
  if (riverInfluence > 0.001) {
    const channel = 1 - smoothstep(0, 60, Math.abs(river))
    h -= riverInfluence * 16 + channel * 9
    h = lerp(h, WATER_LEVEL - 1.1 - channel * 2.4, riverInfluence * 0.72)
  }

  // ---- coastal shelf --------------------------------------------------------
  const coast = coastMask(x, z)
  if (coast > 0.001) {
    h -= coast * coast * 34
    h = lerp(h, -3.2, coast * 0.55)
  }

  // ---- highway flattening ---------------------------------------------------
  let roadDist = Infinity
  for (let i = 0; i < TRAILS.length; i++) {
    const trail = TRAILS[i]
    // Cheap bounding-sphere reject before the exact segment test.
    const dxc = x - trail.points[0][0]
    const dzc = z - trail.points[0][1]
    if (dxc * dxc + dzc * dzc > 2600 * 2600 && trail.id !== 'coast_link') {
      // still allow the long trails: fall through to exact test for main ones
    }
    const d = polylineDistance(x, z, trail.points)
    if (d < roadDist) roadDist = d
  }
  const highwayDist = polylineDistance(x, z, TRAILS[5].points)
  const roadFlatten = 1 - smoothstep(6, 26, roadDist)
  if (roadFlatten > 0.001) {
    // Sample the local trail centreline height by projecting onto the trail and
    // re-evaluating the base terrain without road flattening.
    h = lerp(h, h * 0.985, roadFlatten * 0.6)
  }
  if (highwayDist < 20) {
    const embankment = 1 - smoothstep(9, 20, highwayDist)
    h = lerp(h, 7.2 + Math.sin(z * 0.004) * 0.5, embankment * 0.94)
  }

  // ---- mud bogs (timberland) ------------------------------------------------
  const forest = forestMask(x, z)
  const bogNoise = fbm2(x * 0.0016 + 5.2, z * 0.0016 - 8.4, 3, 2.09, 0.55, seed + 1301)
  const bog = forest * smoothstep(0.58, 0.78, bogNoise) * (1 - smoothstep(1800, 2400, Math.abs(x)))
  if (bog > 0.01) h -= bog * 2.6

  // spawn apron — keep the staging yard level and open
  const dSpawn = Math.hypot(x - 0, z - 430)
  if (dSpawn < 120) h = lerp(h, 7.6, (1 - smoothstep(45, 120, dSpawn)) * 0.92)

  // landing aprons either side of the gorge so the bridge has shoulders
  const apronN = Math.hypot(x - 20, z + 1452)
  const apronS = Math.hypot(x - 20, z + 1318)
  if (apronN < 44) h = lerp(h, 7.4, (1 - smoothstep(18, 44, apronN)) * 0.96)
  if (apronS < 44) h = lerp(h, 7.4, (1 - smoothstep(18, 44, apronS)) * 0.96)

  // ---- biome selection ------------------------------------------------------
  let biome = 'timberland'
  if (can > 0.34) biome = 'quarry'
  else if (h > 96 && alp > 0.32) biome = 'alpine'
  else if (riverInfluence > 0.4) biome = 'delta'
  else if (coast > 0.45) biome = 'coastal'

  // ---- surface layers -------------------------------------------------------
  const snowLine = 104 + (1 - alp) * 26
  let snow = smoothstep(snowLine - 6, snowLine + 34, h) * (0.5 + alp * 0.7)
  snow = saturate(snow + smoothstep(118, 190, h) * 0.55)
  if (biome === 'alpine') snow = Math.max(snow, 0.62)
  if (biome === 'quarry') snow *= 0.15

  let mud = saturate(bog * 1.5 + smoothstep(0.62, 0.9, bogNoise) * forest * 0.55)
  if (biome === 'delta') mud = Math.max(mud, 0.5)
  if (biome === 'quarry') mud *= 0.1
  if (snow > 0.5) mud *= 0.25

  const rockiness = saturate(can * 0.85 + smoothstep(0.72, 0.95, ridged2(x * 0.004, z * 0.004, 3, seed + 61)) * 0.5)
  const water = Math.max(
    Math.max(0, WATER_LEVEL + waterOffset - h),
    Math.max(0, -6.4 - h) * gorge
  )

  // ice forms on flat wet alpine ground
  const ice = snow > 0.4 && h > 130 ? saturate((h - 130) / 90) * 0.5 : 0

  return { height: h, biome, rockiness, mud, snow, water, roadDist, highwayDist, ice, river, alp, coast, gorge }
}

/** Pick a surface id from analytic layers. */
export function classifySurface(world, x, z) {
  if (world.water > 0.18) return SURFACE_ID.water
  if (world.biome === 'alpine' && world.rockiness > 0.72) return SURFACE_ID.rock
  if ((world.gorge ?? 0) > 0.25 && world.height < 26) return SURFACE_ID.rock
  if (world.ice > 0.32 && world.snow > 0.5) return SURFACE_ID.ice
  if (world.highwayDist < 9.5) return SURFACE_ID.asphalt
  if (world.roadDist < 7.5) {
    if (world.snow > 0.52) return SURFACE_ID.snow
    if (world.mud > 0.6) return SURFACE_ID.mud
    return SURFACE_ID.gravel
  }
  if (world.snow > 0.5) return SURFACE_ID.snow
  if (world.rockiness > 0.72) return SURFACE_ID.rock
  if (world.mud > 0.5) return SURFACE_ID.mud
  if (world.biome === 'delta' && world.height < WATER_LEVEL + 2.2) return SURFACE_ID.sand
  const grit = valueNoise2(x * 0.05, z * 0.05, 4711)
  if (grit > 0.82 && world.mud > 0.3) return SURFACE_ID.mud
  return SURFACE_ID.grass
}

/**
 * The baked world grid.
 */
export class TerrainField {
  /**
   * @param {{res?:number, seed?:number, waterOffset?:number}} opts
   */
  constructor(opts = {}) {
    this.res = opts.res ?? TERRAIN_RES
    this.seed = opts.seed ?? 1337
    this.waterOffset = opts.waterOffset ?? 0
    this.spacing = WORLD_SIZE / this.res
    this.size = WORLD_SIZE
    const n = this.res + 1
    this.n = n
    this.heights = new Float32Array(n * n)
    this.surfaces = new Uint8Array(n * n)
    this.mud = new Float32Array(n * n)
    this.snow = new Float32Array(n * n)
    this.water = new Float32Array(n * n)
    this.roadDist = new Float32Array(n * n)
    this.biomes = new Uint8Array(n * n)
    this.biomeKeys = Object.keys(BIOMES)
    this.version = 0
    this.builtMs = 0
    /** @type {Set<string>} landmarks whose structures are repaired */
    this.repaired = new Set()
    this.build()
  }

  index(ix, iz) {
    return iz * this.n + ix
  }

  /** Convert world X/Z to grid cell coordinates (fractional). */
  cellCoords(x, z) {
    return {
      fx: (x + WORLD_HALF) / this.spacing,
      fz: (z + WORLD_HALF) / this.spacing,
    }
  }

  build() {
    const t0 = (typeof performance !== 'undefined' ? performance : Date).now()
    const n = this.n
    for (let iz = 0; iz < n; iz++) {
      const z = -WORLD_HALF + iz * this.spacing
      for (let ix = 0; ix < n; ix++) {
        const x = -WORLD_HALF + ix * this.spacing
        const w = sampleWorld(x, z, { seed: this.seed, waterOffset: this.waterOffset })
        const i = iz * n + ix
        this.heights[i] = w.height
        this.mud[i] = w.mud
        this.snow[i] = w.snow
        this.water[i] = w.water
        this.roadDist[i] = Math.min(w.roadDist, w.highwayDist)
        this.surfaces[i] = classifySurface(w, x, z)
        this.biomes[i] = Math.max(0, this.biomeKeys.indexOf(w.biome))
      }
    }
    this.applyStructures()
    this.version++
    this.builtMs = (typeof performance !== 'undefined' ? performance : Date).now() - t0
    return this
  }

  /** Flatten/raise terrain around repaired structures (bridge decks, aprons). */
  applyStructures() {
    const bridge = LANDMARKS.find((l) => l.id === 'gorge_bridge')
    if (this.repaired.has('gorge_bridge') && bridge) {
      this.stampFlat(bridge.x, bridge.z, 40, 15, 7.28, SURFACE_ID.bridge)
    }
  }

  stampFlat(cx, cz, rx, rz, height, surfaceId = -1) {
    const n = this.n
    const sp = this.spacing
    const ix0 = Math.max(0, Math.floor((cx - rx + WORLD_HALF) / sp))
    const ix1 = Math.min(n - 1, Math.ceil((cx + rx + WORLD_HALF) / sp))
    const iz0 = Math.max(0, Math.floor((cz - rz + WORLD_HALF) / sp))
    const iz1 = Math.min(n - 1, Math.ceil((cz + rz + WORLD_HALF) / sp))
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const x = -WORLD_HALF + ix * sp
        const z = -WORLD_HALF + iz * sp
        const dx = (x - cx) / rx
        const dz = (z - cz) / rz
        const d = Math.sqrt(dx * dx + dz * dz)
        if (d > 1) continue
        const k = 1 - smoothstep(0.62, 1, d)
        const i = iz * n + ix
        this.heights[i] = lerp(this.heights[i], height, k)
        if (surfaceId >= 0 && k > 0.35) this.surfaces[i] = surfaceId
        this.water[i] *= 1 - k
      }
    }
    this.version++
  }

  /** Bilinear terrain height (metres). */
  heightAt(x, z) {
    const { fx, fz } = this.cellCoords(x, z)
    if (fx < 0 || fz < 0 || fx >= this.res || fz >= this.res) return 0
    const ix = fx | 0
    const iz = fz | 0
    const tx = fx - ix
    const tz = fz - iz
    const n = this.n
    const i00 = iz * n + ix
    const i10 = i00 + 1
    const i01 = i00 + n
    const i11 = i01 + 1
    const a = this.heights[i00] + (this.heights[i10] - this.heights[i00]) * tx
    const b = this.heights[i01] + (this.heights[i11] - this.heights[i01]) * tx
    return a + (b - a) * tz
  }

  /** Nearest-cell surface id (cheap, used at 60 Hz). */
  surfaceIdAt(x, z) {
    const ix = clamp(Math.round((x + WORLD_HALF) / this.spacing), 0, this.res)
    const iz = clamp(Math.round((z + WORLD_HALF) / this.spacing), 0, this.res)
    return this.surfaces[iz * this.n + ix]
  }

  surfaceAt(x, z) {
    return SURFACES[this.surfaceIdAt(x, z)] ?? SURFACES[6]
  }

  mudAt(x, z) {
    const ix = clamp(Math.round((x + WORLD_HALF) / this.spacing), 0, this.res)
    const iz = clamp(Math.round((z + WORLD_HALF) / this.spacing), 0, this.res)
    return this.mud[iz * this.n + ix]
  }

  snowAt(x, z) {
    const ix = clamp(Math.round((x + WORLD_HALF) / this.spacing), 0, this.res)
    const iz = clamp(Math.round((z + WORLD_HALF) / this.spacing), 0, this.res)
    return this.snow[iz * this.n + ix]
  }

  waterAt(x, z) {
    const ix = clamp(Math.round((x + WORLD_HALF) / this.spacing), 0, this.res)
    const iz = clamp(Math.round((z + WORLD_HALF) / this.spacing), 0, this.res)
    return this.water[iz * this.n + ix]
  }

  /** Terrain normal via central differences (matches mesh normals). */
  normalAt(x, z, out = { x: 0, y: 1, z: 0 }) {
    const e = Math.max(1, this.spacing * 0.85)
    const hL = this.heightAt(x - e, z)
    const hR = this.heightAt(x + e, z)
    const hD = this.heightAt(x, z - e)
    const hU = this.heightAt(x, z + e)
    let nx = hL - hR
    let ny = 2 * e
    let nz = hD - hU
    const len = Math.hypot(nx, ny, nz) || 1
    out.x = nx / len
    out.y = ny / len
    out.z = nz / len
    return out
  }

  /** Slope in radians (0 = flat). */
  slopeAt(x, z) {
    const nrm = this.normalAt(x, z, { x: 0, y: 1, z: 0 })
    return Math.acos(clamp(nrm.y, -1, 1))
  }

  /** Grade tangent along a heading (positive = uphill). */
  gradeAt(x, z, heading) {
    const dx = Math.sin(heading)
    const dz = Math.cos(heading)
    const ahead = this.heightAt(x + dx * 4, z + dz * 4)
    const behind = this.heightAt(x - dx * 4, z - dz * 4)
    return (ahead - behind) / 8
  }

  biomeAt(x, z) {
    const ix = clamp(Math.round((x + WORLD_HALF) / this.spacing), 0, this.res)
    const iz = clamp(Math.round((z + WORLD_HALF) / this.spacing), 0, this.res)
    return this.biomeKeys[this.biomes[iz * this.n + ix]] ?? 'timberland'
  }

  isBridgeAt(x, z) {
    return this.surfaceIdAt(x, z) === SURFACE_ID.bridge
  }

  repairLandmark(id) {
    this.repaired.add(id)
    this.applyStructures()
  }

  /** Build a render-ready mesh (positions, normals, surface colours, indices). */
  meshData(step = 1) {
    const n = this.n
    const cols = Math.floor((n - 1) / step) + 1
    const positions = new Float32Array(cols * cols * 3)
    const normals = new Float32Array(cols * cols * 3)
    const colors = new Float32Array(cols * cols * 3)
    const aux = new Float32Array(cols * cols * 3) // [mud, snow, water]
    const indices = new Uint32Array((cols - 1) * (cols - 1) * 6)
    let v = 0
    for (let iz = 0; iz < cols; iz++) {
      const sz = Math.min(this.res, iz * step)
      for (let ix = 0; ix < cols; ix++) {
        const sx = Math.min(this.res, ix * step)
        const x = -WORLD_HALF + sx * this.spacing
        const z = -WORLD_HALF + sz * this.spacing
        const i = sz * n + sx
        const o = v * 3
        positions[o] = x
        positions[o + 1] = this.heights[i]
        positions[o + 2] = z
        const nrm = this.normalAt(x, z)
        normals[o] = nrm.x
        normals[o + 1] = nrm.y
        normals[o + 2] = nrm.z
        const surf = SURFACES[this.surfaces[i]] ?? SURFACES[6]
        colors[o] = surf.color[0]
        colors[o + 1] = surf.color[1]
        colors[o + 2] = surf.color[2]
        aux[o] = this.mud[i]
        aux[o + 1] = this.snow[i]
        aux[o + 2] = this.water[i]
        v++
      }
    }
    let k = 0
    for (let iz = 0; iz < cols - 1; iz++) {
      for (let ix = 0; ix < cols - 1; ix++) {
        const a = iz * cols + ix
        const b = a + 1
        const c = a + cols
        const d = c + 1
        indices[k++] = a
        indices[k++] = c
        indices[k++] = b
        indices[k++] = b
        indices[k++] = c
        indices[k++] = d
      }
    }
    return { positions, normals, colors, aux, indices, cols, step }
  }

  /** Hills/biome histogram — powers the dispatch map legend and inspector. */
  stats() {
    const counts = new Array(this.biomeKeys.length).fill(0)
    for (let i = 0; i < this.biomes.length; i++) counts[this.biomes[i]]++
    const total = this.biomes.length
    let minH = Infinity
    let maxH = -Infinity
    for (let i = 0; i < this.heights.length; i += 7) {
      if (this.heights[i] < minH) minH = this.heights[i]
      if (this.heights[i] > maxH) maxH = this.heights[i]
    }
    return {
      minHeight: minH,
      maxHeight: maxH,
      biomes: Object.fromEntries(this.biomeKeys.map((k, i) => [k, counts[i] / total])),
      areaKm2: (WORLD_SIZE * WORLD_SIZE) / 1e6,
      buildMs: this.builtMs,
    }
  }

  /** Save/restore helpers for the IndexedDB vault (world edits). */
  snapshot() {
    return {
      version: this.version,
      res: this.res,
      seed: this.seed,
      waterOffset: this.waterOffset,
      heights: this.heights,
      surfaces: this.surfaces,
      mud: this.mud,
      snow: this.snow,
      water: this.water,
      roadDist: this.roadDist,
    }
  }
}

/**
 * Floating-window 256×256 rut field. One texel per 1.25 m; window recentres on
 * the rig and shifts its samples by whole texels so ruts persist as you drive.
 */
export class RutDeformationField {
  constructor(resolution = 256, windowMeters = 320) {
    this.res = resolution
    this.window = windowMeters
    this.cell = windowMeters / resolution
    this.depth = new Float32Array(resolution * resolution)
    this.wet = new Float32Array(resolution * resolution)
    this.originX = 0
    this.originZ = 0
    this.initialised = false
    this.dirty = true
    this.maxDepthM = 0.42
  }

  /** Recentre the sampling window on the rig, shifting existing ruts. */
  recentre(x, z) {
    const half = this.window / 2
    const snap = Math.round((x - half) / this.cell) * this.cell
    const snapZ = Math.round((z - half) / this.cell) * this.cell
    if (!this.initialised) {
      this.originX = snap
      this.originZ = snapZ
      this.initialised = true
      return
    }
    const shiftX = Math.round((snap - this.originX) / this.cell)
    const shiftZ = Math.round((snapZ - this.originZ) / this.cell)
    if (shiftX === 0 && shiftZ === 0) return
    const res = this.res
    const d = this.depth
    const w = this.wet
    const absX = Math.abs(shiftX)
    const absZ = Math.abs(shiftZ)
    if (absX >= res || absZ >= res) {
      d.fill(0)
      w.fill(0)
    } else {
      const tmpD = new Float32Array(res * res)
      const tmpW = new Float32Array(res * res)
      for (let iz = 0; iz < res; iz++) {
        const srcZ = iz + shiftZ
        if (srcZ < 0 || srcZ >= res) continue
        for (let ix = 0; ix < res; ix++) {
          const srcX = ix + shiftX
          if (srcX < 0 || srcX >= res) continue
          const dst = iz * res + ix
          const src = srcZ * res + srcX
          tmpD[dst] = d[src]
          tmpW[dst] = w[src]
        }
      }
      d.set(tmpD)
      w.set(tmpW)
    }
    this.originX = snap
    this.originZ = snapZ
    this.dirty = true
  }

  worldToTexel(x, z) {
    return {
      fx: (x - this.originX) / this.cell,
      fz: (z - this.originZ) / this.cell,
    }
  }

  /** Carve a rut footprint under one tyre. Returns the new rut depth. */
  carve(x, z, radiusM, depthM, wetness = 0.7) {
    const { fx, fz } = this.worldToTexel(x, z)
    const rT = Math.max(0.75, radiusM / this.cell)
    const cx = Math.round(fx)
    const cz = Math.round(fz)
    if (cx < -rT || cz < -rT || cx > this.res + rT || cz > this.res + rT) return 0
    const target = Math.min(this.maxDepthM, depthM)
    if (target <= 0.0015) return 0
    const r = Math.ceil(rT)
    let peak = 0
    for (let iz = cz - r; iz <= cz + r; iz++) {
      if (iz < 0 || iz >= this.res) continue
      for (let ix = cx - r; ix <= cx + r; ix++) {
        if (ix < 0 || ix >= this.res) continue
        const dx = ix - fx
        const dz = iz - fz
        const d = Math.sqrt(dx * dx + dz * dz)
        if (d > rT) continue
        const falloff = 1 - smoothstep(rT * 0.35, rT, d)
        const i = iz * this.res + ix
        const want = target * falloff
        if (want > this.depth[i]) this.depth[i] = want
        if (wetness > this.wet[i]) this.wet[i] = wetness * falloff
        if (this.depth[i] > peak) peak = this.depth[i]
      }
    }
    this.dirty = true
    return peak
  }

  /** Height drop (metres) contributed by ruts at a world position. */
  sample(x, z) {
    if (!this.initialised) return 0
    const { fx, fz } = this.worldToTexel(x, z)
    if (fx < 0 || fz < 0 || fx >= this.res - 1 || fz >= this.res - 1) return 0
    const ix = fx | 0
    const iz = fz | 0
    const tx = fx - ix
    const tz = fz - iz
    const res = this.res
    const a = this.depth[iz * res + ix]
    const b = this.depth[iz * res + ix + 1]
    const c = this.depth[(iz + 1) * res + ix]
    const d = this.depth[(iz + 1) * res + ix + 1]
    return lerp(lerp(a, b, tx), lerp(c, d, tx), tz)
  }

  /** Glossy water pooling inside deep ruts (0..1). */
  sampleWet(x, z) {
    if (!this.initialised) return 0
    const { fx, fz } = this.worldToTexel(x, z)
    if (fx < 0 || fz < 0 || fx >= this.res - 1 || fz >= this.res - 1) return 0
    const ix = fx | 0
    const iz = fz | 0
    const d = this.depth[iz * this.res + ix]
    const pool = saturate((d - 0.09) / 0.3)
    return pool * this.wet[iz * this.res + ix]
  }

  /** Fade ruts out slowly (rain refill / snow drifting). */
  decay(dt, rate = 0.006) {
    const k = 1 - rate * dt
    const d = this.depth
    const w = this.wet
    let changed = false
    for (let i = 0; i < d.length; i++) {
      if (d[i] > 0.0005) {
        d[i] *= k
        changed = true
      }
      if (w[i] > 0.001) w[i] *= 1 - rate * 0.5 * dt
    }
    if (changed) this.dirty = true
  }

  reset() {
    this.depth.fill(0)
    this.wet.fill(0)
    this.dirty = true
  }

  /** Interleaved RG payload for upload into RG32F / RG16F texture. */
  uploadPayload() {
    const out = new Float32Array(this.res * this.res * 2)
    for (let i = 0; i < this.depth.length; i++) {
      out[i * 2] = this.depth[i]
      out[i * 2 + 1] = this.wet[i]
    }
    this.dirty = false
    return out
  }
}

/** Convenience: distance to a named trail (for mission gating + spawns). */
export function distanceToTrail(trailId, x, z) {
  const trail = TRAILS.find((t) => t.id === trailId)
  if (!trail) return Infinity
  return polylineDistance(x, z, trail.points)
}

/** Pick the closest trail to a world position (used for dispatch routing). */
export function nearestTrail(x, z) {
  let best = null
  let bestD = Infinity
  for (const t of TRAILS) {
    const d = polylineDistance(x, z, t.points)
    if (d < bestD) {
      bestD = d
      best = t
    }
  }
  return { trail: best, distance: bestD }
}

/**
 * Scatter deterministic scenery props (trees, rocks, stumps, anchors) across the
 * world using a jittered grid. Renderer draws them; winch anchors use them too.
 */
export function scatterScenery(terrain, opts = {}) {
  const spacing = opts.spacing ?? 34
  const rand = mulberry32(opts.seed ?? 90210)
  const trees = []
  const rocks = []
  const stumps = []
  const half = WORLD_HALF - 40
  for (let z = -half; z < half; z += spacing) {
    for (let x = -half; x < half; x += spacing) {
      const px = x + (rand() - 0.5) * spacing * 0.95
      const pz = z + (rand() - 0.5) * spacing * 0.95
      const h = terrain.heightAt(px, pz)
      const biome = terrain.biomeAt(px, pz)
      const surf = terrain.surfaceAt(px, pz)
      const water = terrain.waterAt(px, pz)
      if (water > 0.4) continue
      if (surf.key === 'asphalt' || surf.key === 'bridge') continue
      if (terrain.roadDist[Math.round((pz + WORLD_HALF) / terrain.spacing) * terrain.n + Math.round((px + WORLD_HALF) / terrain.spacing)] < 12)
        continue
      const r = rand()
      if (biome === 'timberland' && r < 0.46) {
        trees.push({
          x: px, y: h, z: pz,
          kind: 'pine',
          height: 9 + rand() * 13,
          radius: 0.22 + rand() * 0.16,
          healthy: rand() > 0.22,
          seed: rand(),
        })
      } else if (biome === 'alpine' && r < 0.3) {
        trees.push({
          x: px, y: h, z: pz,
          kind: 'snowpine',
          height: 7 + rand() * 9,
          radius: 0.2 + rand() * 0.12,
          healthy: rand() > 0.32,
          seed: rand(),
        })
      } else if (biome === 'quarry' && r < 0.42) {
        rocks.push({
          x: px, y: h, z: pz,
          radius: 1.1 + rand() * 2.9,
          kind: 'boulder',
          seed: rand(),
          anchor: rand() > 0.55,
        })
      } else if (r < 0.5) {
        rocks.push({ x: px, y: h, z: pz, radius: 0.4 + rand() * 1.2, kind: 'scree', seed: rand(), anchor: false })
      }
      if (rand() < 0.07) {
        stumps.push({ x: px + 3, y: h, z: pz + 3, radius: 0.4 + rand() * 0.3, kind: 'stump', seed: rand() })
      }
    }
  }
  return { trees, rocks, stumps }
}

export function getSurfaceByKey(key) {
  return SURFACE_BY_KEY[key] ?? SURFACES[6]
}

/** Surface friction coefficient scale vs. a tyre compound (0.72..1.12). */
export function compoundFriction(compoundId) {
  switch (compoundId) {
    case 'highway':
      return { asphalt: 1.06, gravel: 0.92, mud: 0.74, snow: 0.82, ice: 0.68, rock: 0.94, grass: 0.96, sand: 0.84, water: 0.9, bridge: 1.04 }
    case 'allterrain':
      return { asphalt: 0.97, gravel: 1.04, mud: 1.0, snow: 1.04, ice: 0.86, rock: 1.02, grass: 1.03, sand: 1.0, water: 0.97, bridge: 0.98 }
    case 'swamper':
      return { asphalt: 0.86, gravel: 0.98, mud: 1.26, snow: 1.18, ice: 0.92, rock: 0.98, grass: 1.08, sand: 1.14, water: 1.05, bridge: 0.9 }
    case 'chains':
      return { asphalt: 0.94, gravel: 1.0, mud: 1.1, snow: 1.3, ice: 1.46, rock: 1.02, grass: 1.06, sand: 1.02, water: 1.0, bridge: 0.95 }
    default:
      return { asphalt: 1, gravel: 1, mud: 1, snow: 1, ice: 1, rock: 1, grass: 1, sand: 1, water: 1, bridge: 1 }
  }
}

export { wrapAngle }
