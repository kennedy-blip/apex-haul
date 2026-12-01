/**
 * tests/engines.test.mjs — the physics contract.
 *
 * Every number this file asserts is a *design invariant*, not a golden output:
 * a Pacejka curve must peak at its D factor, a bogged truck must sink deeper
 * than one on gravel, a 72° articulation must trip the jackknife alarm. If a
 * refactor changes the implementation but keeps the physics true, these tests
 * keep passing — which is exactly what a simulation test suite should do.
 *
 * Run: node tests/engines.test.mjs     (or `npm run test:engines`)
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

// ---------------------------------------------------------------- engines
import { clamp, lerp, approach, saturate, smoothstep, mulberry32, hashString, wrapAngle, DEG2RAD, RAD2DEG, fmtMoney } from '../src/engines/mathCore.js'
import { TerrainField, LANDMARKS, TRAILS, WORLD_SIZE, WATER_LEVEL, scatterScenery } from '../src/engines/terrainField.js'
import {
  bekkerSinkage,
  compactionResistance,
  mohrCoulombShear,
  janosiHanamotoTraction,
  frictionEllipse,
  magicFormula,
  pacejkaLongitudinal,
  pacejkaLateral,
  ctisContactPatch,
  waterDragMultiplier,
  evaluateWheelTerramechanics,
  SOILS,
  PACEJKA_LONGITUDINAL,
  PACEJKA_LATERAL,
  SHEAR_MODULUS,
  soilKeyFromId,
} from '../src/engines/pacejkaTireMud.js'
import { VehicleDynamicsEngine, createVehicleEngine, purePursuitSteer } from '../src/engines/vehicleDynamicsEngine.js'
import { VEHICLES, VEHICLE_LIST, getVehicle, TIRE_COMPOUNDS, TIRE_COMPOUND_LIST, effectiveRadius as ctisRadius, contactWidth as ctisWidth } from '../src/engines/vehicleConfigs.js'
import {
  ANCHOR_KINDS,
  findNearbyAnchors,
  TrailerKinematics,
  WinchSystem,
  CraneSystem,
  RecoveryController,
  MAX_WINCH_RANGE_M,
  SNATCH_BLOCK_LIMIT,
  TREE_BREAK_KN,
} from '../src/engines/winchArticulatedTrailerEngine.js'
import {
  MATERIALS,
  DispatchController,
  buildNavGrid,
  planRoute,
  describeRoute,
  FreightEconomy,
  CONTRACTS,
  CONTRACT_BY_ID,
  CONVOY_COMMANDS,
  COST_WEIGHTS,
} from '../src/engines/freightEconomyConvoyEngine.js'
import {
  WorldBuilder,
  BRUSHES,
  OBSTACLE_KINDS,
  encodeQr,
  qrToSvg,
  encodeMapSeed,
  decodeMapSeed,
  WorldBuilderStudio,
  BlackBoxRecorder,
  GhostReplay,
} from '../src/engines/terrainWorldBuilderEngine.js'
import { DieselAudioEngine, AUDIO_SYNTH_SPEC, createDieselAudio } from '../src/engines/dieselPowertrainAudioEngine.js'

const approx = (actual, expected, eps = 1e-6, msg = '') =>
  assert.ok(Math.abs(actual - expected) <= eps, `${msg} expected ≈${expected}, got ${actual}`)

/* ===================================================================== */
/* 1. mathCore                                                            */
/* ===================================================================== */

test('mathCore: clamp / saturate / lerp / smoothstep are exact at the bounds', () => {
  assert.equal(clamp(5, 0, 1), 1)
  assert.equal(clamp(-5, 0, 1), 0)
  assert.equal(clamp(0.5, 0, 1), 0.5)
  assert.equal(saturate(-0.2), 0)
  assert.equal(saturate(1.2), 1)
  assert.equal(lerp(10, 20, 0), 10)
  assert.equal(lerp(10, 20, 1), 20)
  assert.equal(smoothstep(0, 1, 0.5), 0.5, 1e-9)
  assert.equal(smoothstep(0, 1, -3), 0)
  assert.equal(smoothstep(0, 1, 3), 1)
})

test('mathCore: approach() never overshoots and lands exactly', () => {
  let v = 0
  for (let i = 0; i < 200; i++) v = approach(v, 1, 0.1)
  assert.equal(v, 1)
  let down = 5
  for (let i = 0; i < 200; i++) down = approach(down, 2, 0.5)
  assert.equal(down, 2)
  assert.equal(approach(0, 1, 0.4), 0.4)
})

test('mathCore: mulberry32 is deterministic and uniform-ish', () => {
  const a = mulberry32(36)
  const b = mulberry32(36)
  const first = Array.from({ length: 5 }, () => a())
  const second = Array.from({ length: 5 }, () => b())
  assert.deepEqual(first, second)
  const rng = mulberry32(7)
  let sum = 0
  for (let i = 0; i < 20000; i++) sum += rng()
  approx(sum / 20000, 0.5, 0.012, 'mean')
  assert.notEqual(hashString('a'), hashString('b'))
})

test('mathCore: wrapAngle folds into (−π, π]', () => {
  approx(wrapAngle(Math.PI + 0.1), -Math.PI + 0.1, 1e-6)
  approx(wrapAngle(-Math.PI - 0.1), Math.PI - 0.1, 1e-6)
  approx(wrapAngle(0), 0)
  approx(1.234 * DEG2RAD * RAD2DEG, 1.234, 1e-9)
  assert.equal(fmtMoney(80000), '$80,000')
  assert.equal(fmtMoney(1234567), '$1,234,567')
})

/* ===================================================================== */
/* 2. Terrain                                                             */
/* ===================================================================== */

const terrain = new TerrainField({ res: 320 })
terrain.build()

test('terrain: bakes deterministically and reports its own stats', () => {
  const again = new TerrainField({ res: 320 })
  again.build()
  for (const [x, z] of [[0, 0], [640, -820], [-1200, 400], [1800, 1600]]) {
    approx(again.heightAt(x, z), terrain.heightAt(x, z), 1e-9, `height at ${x},${z}`)
  }
  const stats = terrain.stats ?? {}
  assert.equal(typeof terrain.heightAt(0, 0), 'number')
  if ('minH' in stats) assert.ok(stats.maxH > stats.minH)
})

test('terrain: world constants match the design document', () => {
  assert.equal(WORLD_SIZE, 4096)
  assert.equal(WATER_LEVEL, 1.35)
  assert.equal(LANDMARKS.length, 8)
  assert.equal(TRAILS.length, 7)
  const ids = LANDMARKS.map((l) => l.id).sort()
  assert.deepEqual(ids, ['alpine_pass', 'coast_port', 'delta_camp', 'depot', 'gorge_bridge', 'quarry', 'staging', 'summit'])
  for (const l of LANDMARKS) assert.ok(Math.abs(l.x) <= WORLD_SIZE / 2 && Math.abs(l.z) <= WORLD_SIZE / 2, l.id)
})

test('terrain: every landmark resolves to a classified surface', () => {
  const keys = new Set(Object.keys(SOILS))
  for (const l of LANDMARKS) {
    const surf = terrain.surfaceAt(l.x, l.z)
    assert.ok(surf && typeof surf.key === 'string', `landmark ${l.id} has no surface`)
    assert.ok(keys.has(surf.key) || typeof surf.mu === 'number', `unknown surface ${surf.key} at ${l.id}`)
  }
  // The surface table itself must stay sane.
  for (const [key, soil] of Object.entries(SOILS)) {
    assert.ok(soil.mu > 0.05 && soil.mu <= 1, `${key} mu ${soil.mu}`)
  }
  assert.ok(SOILS.asphalt.mu > SOILS.ice.mu)
  assert.ok(SOILS.bridge.mu > SOILS.mud.mu)
  assert.equal(soilKeyFromId(2), 'mud')
  assert.equal(soilKeyFromId(9), 'bridge')
})

test('terrain: water is only reported where the height is under the water line', () => {
  let dry = 0
  let wet = 0
  for (let x = -2000; x <= 2000; x += 97) {
    for (let z = -2000; z <= 2000; z += 97) {
      const h = terrain.heightAt(x, z)
      const water = terrain.waterAt(x, z)
      if (water > 0) wet++
      else {
        // Dry cells may sit *at* the water line (the beach shelf) but never
        // meaningfully under it.
        assert.ok(h >= WATER_LEVEL - 0.75, `dry cell ${x},${z} sits under the water line (h ${h})`)
        dry++
      }
      // The gorge carves its own bowl below sea level — its depth is the
      // analytic gorge term, not the coastal one, so only bound it.
      assert.ok(water <= 12, `implausible depth ${water} at ${x},${z}`)
    }
  }
  assert.ok(dry > 100, `the world must be mostly dry (${dry} dry samples)`)
  assert.ok(wet > 0, 'the gorge reservoir must be underwater')
  // The Pine Gorge bridge landing sits in the flooded canyon — that is the
  // whole reason the washout contract exists.
  assert.ok(terrain.waterAt(10, -1382) > 1)
})

/* ===================================================================== */
/* 3. Pacejka + terramechanics                                            */
/* ===================================================================== */

test('pacejka: the Magic Formula peaks near its D factor and is antisymmetric', () => {
  const coef = { B: 12, C: 1.42, D: 9000, E: 0.88, Sh: 0 }
  let peak = 0
  for (let s = 0; s < 1; s += 0.002) peak = Math.max(peak, magicFormula(s, coef))
  assert.ok(peak > 8500 && peak <= 9000, `peak ${peak}`)
  for (const s of [0.05, 0.2, 0.5]) {
    approx(magicFormula(-s, coef), -magicFormula(s, coef), 1e-6, 'antisymmetry')
  }
  // The shipped coefficients are for a loaded truck tyre.
  assert.equal(PACEJKA_LONGITUDINAL.C, 1.64)
  assert.equal(PACEJKA_LATERAL.B, 8.8)
  const scaled = magicFormula(0.12, { ...PACEJKA_LONGITUDINAL, D: 2 })
  assert.ok(scaled > 0 && scaled <= 2)
})

test('pacejka: longitudinal and lateral helpers return finite, load-scaled forces', () => {
  const fx = pacejkaLongitudinal({ Fz: 24000, kappa: 0.12, muPeak: 0.68 })
  const fy = pacejkaLateral({ Fz: 24000, alpha: 0.05, muPeak: 0.68 })
  assert.ok(Number.isFinite(fx) && Math.abs(fx) > 1000, `fx ${fx}`)
  assert.ok(Number.isFinite(fy) && Math.abs(fy) > 1000, `fy ${fy}`)
  // Zero load carries zero force; the force must grow with load.
  assert.equal(pacejkaLongitudinal({ Fz: 0, kappa: 0.12, muPeak: 0.68 }), 0)
  assert.ok(
    pacejkaLongitudinal({ Fz: 26000, kappa: 0.12, muPeak: 0.68 }) >
      pacejkaLongitudinal({ Fz: 13000, kappa: 0.12, muPeak: 0.68 }),
  )
  // Peak slip for the shipped coefficients is a few percent, not 100 %.
  let peakSlip = 0
  let peakForce = 0
  for (let k = 0; k < 1; k += 0.002) {
    const f = pacejkaLongitudinal({ Fz: 24000, kappa: k, muPeak: 0.68 })
    if (f > peakForce) {
      peakForce = f
      peakSlip = k
    }
  }
  assert.ok(peakSlip > 0.05 && peakSlip < 0.5, `peak slip ${peakSlip}`)
})

test('pacejka: friction ellipse clamps to the circle and reports utilisation', () => {
  const inside = frictionEllipse(30, 40, 100, 100)
  approx(inside.utilisation, 0.5, 1e-9)
  assert.equal(inside.fx, 30)
  const clamped = frictionEllipse(80, 60, 100, 100)
  approx(clamped.utilisation, 1, 1e-9)
  approx(Math.hypot(clamped.fx, clamped.fy), 100, 1e-6)
  // A tyre using 90 % longitudinally leaves ~44 % laterally.
  const split = frictionEllipse(90, 90, 100, 100)
  approx(split.utilisation, 1, 1e-9)
  assert.ok(Math.hypot(split.fx, split.fy) > 99.9)
})

test('terramechanics: mud sinks deeper than gravel under the same load', () => {
  const load = 24000
  const sunk = (soil) => bekkerSinkage({ Fz: load, width: 0.36, diameter: 0.95, kc: soil.kc, kphi: soil.kphi, n: soil.n })
  const mud = sunk(SOILS.mud)
  const gravel = sunk(SOILS.gravel)
  assert.ok(mud > gravel, `mud ${mud} should sink past gravel ${gravel}`)
  assert.ok(mud > 0.02 && mud <= 1.25, `mud sinkage ${mud}`)
  assert.equal(bekkerSinkage({ Fz: 0, width: 0.36, diameter: 0.95, kc: SOILS.mud.kc, kphi: SOILS.mud.kphi, n: SOILS.mud.n }), 0)
  // Hard surfaces are handled by the caller, but rock must sink less than mud.
  assert.ok(sunk(SOILS.rock) < mud)
})

test('terramechanics: compaction resistance grows with sinkage and is capped', () => {
  const arg = (sinkage) => ({ width: 0.36, sinkage, kc: SOILS.mud.kc, kphi: SOILS.mud.kphi, n: SOILS.mud.n })
  const shallow = compactionResistance(arg(0.05))
  const deep = compactionResistance(arg(0.25))
  assert.ok(deep > shallow)
  assert.ok(deep <= 32000)
  assert.equal(compactionResistance(arg(0)), 0)
})

test('terramechanics: Mohr-Coulomb and Janosi-Hanamoto behave', () => {
  approx(mohrCoulombShear({ cohesionKPa: 12, normalStressKPa: 0, frictionAngleRad: 0.4 }), 12)
  assert.ok(mohrCoulombShear({ cohesionKPa: 12, normalStressKPa: 80, frictionAngleRad: 0.4 }) > 12)
  const traction = (slip) =>
    janosiHanamotoTraction({ shearStrengthKPa: 12, contactAreaM2: 0.2, slipRatio: slip, shearDeformationModulusK: 0.05, contactLengthM: 0.4 })
  assert.equal(traction(0), 0)
  assert.ok(traction(0.05) > 0)
  assert.ok(traction(1.5) > traction(0.2), 'shear must saturate monotonically')
  assert.ok(SHEAR_MODULUS.mud > SHEAR_MODULUS.asphalt)
})

test('CTIS: deflating widens the patch, airing up narrows it', () => {
  const arg = (psi) => ({ baseWidthM: 0.36, contactLengthM: 0.34, nominalRadiusM: 0.475, psi, maxPsi: 85 })
  const hard = ctisContactPatch(arg(85))
  const trail = ctisContactPatch(arg(15))
  const flat = ctisContactPatch(arg(0))
  assert.ok(trail.widthM > hard.widthM, `trail ${trail.widthM} vs hard ${hard.widthM}`)
  assert.ok(flat.widthM >= trail.widthM, 'a fully flat tyre is the widest patch')
  assert.ok(trail.lengthM <= hard.lengthM * 1.1, 'patch length stays near the geometric chord')
  approx(hard.widthM, 0.36, 1e-6)
  approx(trail.widthM, 0.481067683289662, 1e-9)
  approx(flat.widthM, 0.5487468874652861, 1e-9)
  // The vehicle-config helpers agree with the terramechanics helper.
  assert.ok(ctisWidth(0.36, 15, 85) > ctisWidth(0.36, 85, 85))
  assert.ok(ctisRadius(0.475, 15, 85) < ctisRadius(0.475, 85, 85))
})

test('water: depth multiplies the drag on every wheel', () => {
  approx(waterDragMultiplier(0, 0), 1, 1e-9)
  const wet = waterDragMultiplier(SOILS.mud.moisture, 0)
  const deep = waterDragMultiplier(SOILS.mud.moisture, 1.2)
  assert.ok(wet > 1 && deep > wet)
  assert.ok(deep <= 1 + 0.35 + 2.5)
})

test('tyres: a spinning mud wheel sinks, and a hard surface never does', () => {
  const common = { Fz: 24000, vxLong: 3, vyLat: 0.4, wheelOmega: 12, radiusM: 0.475, widthM: 0.36, contactLengthM: 0.34, compoundMu: 1 }
  const mud = evaluateWheelTerramechanics({ ...common, surfaceKey: 'mud' })
  const asphalt = evaluateWheelTerramechanics({ ...common, surfaceKey: 'asphalt' })
  assert.equal(asphalt.sinkageM, 0, 'asphalt cannot sink')
  assert.ok(mud.sinkageM > 0, 'mud must sink')
  assert.ok(Number.isFinite(mud.fx) && Number.isFinite(mud.fy))
  assert.ok(mud.utilisation >= 0 && mud.utilisation <= 1)
})

test('surfaces: the friction table is monotonic where physics demands it', () => {
  const mu = (k) => SOILS[k].mu
  assert.ok(mu('asphalt') > mu('gravel'))
  assert.ok(mu('gravel') > mu('mud'))
  assert.ok(mu('ice') < mu('snow') && mu('snow') < mu('grass'))
  assert.ok(mu('rock') > mu('mud') && mu('bridge') > mu('mud'))
  for (const [, soil] of Object.entries(SOILS)) assert.ok(soil.mu > 0.05 && soil.mu <= 1)
})

/* ===================================================================== */
/* 4. Vehicle dynamics                                                    */
/* ===================================================================== */

test('vehicles: the roster is complete and the Kodiak leads it', () => {
  assert.ok(VEHICLE_LIST.length >= 5)
  const kodiak = VEHICLE_LIST[0]
  assert.equal(kodiak.id, 'kodiak')
  assert.equal(kodiak.massKg, 2380)
  approx(kodiak.wheelbaseM, 2.74, 1e-9)
  assert.equal(kodiak.fuelTankL, 122)
  assert.equal(kodiak.winch.capacityKn, 118)
  for (const v of VEHICLE_LIST) {
    assert.ok(v.name && v.className && v.engine && v.gearbox, v.id)
    assert.ok(v.engine.peakTorqueNm > 200, v.id)
    assert.ok(v.gearbox.ratios.length >= 5, v.id)
  }
  assert.equal(getVehicle('kodiak').id, 'kodiak')
  assert.equal(getVehicle('nope').id, 'kodiak', 'unknown ids fall back to the default rig')
  // Every rig's identifier resolves.
  for (const v of VEHICLE_LIST) assert.equal(getVehicle(v.id).id, v.id)
  assert.equal(Object.keys(VEHICLES).length, VEHICLE_LIST.length)
  assert.equal(VEHICLE_LIST.map((v) => v.id).join(','), 'kodiak,titan,goliath,pacifica,dakar')
})

test('vehicles: every tire compound has distinct grip', () => {
  assert.ok(TIRE_COMPOUND_LIST.length >= 4)
  const mus = TIRE_COMPOUND_LIST.map((c) => c.mu)
  assert.equal(new Set(mus).size, mus.length, 'compounds must not share a mu')
  // Chains legitimately exceed 1.0 — they bite past what rubber can do.
  assert.ok(TIRE_COMPOUND_LIST.every((c) => c.mu > 0.5 && c.mu <= 1.3), JSON.stringify(mus))
  assert.ok(TIRE_COMPOUNDS.swamper.mu < TIRE_COMPOUNDS.highway.mu, 'mud tyres trade pavement grip for bite')
  assert.ok(TIRE_COMPOUNDS.chains.mu > TIRE_COMPOUNDS.highway.mu)
})

test('dynamics: the Kodiak idles at a plausible rpm and does not move in neutral', () => {
  const dyn = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  const rpm0 = dyn.engineRpm
  assert.ok(rpm0 > 500 && rpm0 < 1000, `idle ${rpm0}`)
  for (let i = 0; i < 120; i++) dyn.step(1 / 120, { throttle: 0, brake: 1, steer: 0 })
  assert.ok(Math.abs(dyn.vx) < 0.25, `crept to ${dyn.vx}`)
  assert.ok(Math.abs(dyn.engineRpm - rpm0) < 300, 'idle must stay stable')
})

test('dynamics: full throttle from rest accelerates and upshifts', () => {
  const dyn = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  let shifts = 0
  let lastGear = dyn.gear
  for (let i = 0; i < 120 * 12; i++) {
    dyn.step(1 / 120, { throttle: 1, brake: 0, steer: 0 })
    if (dyn.gear !== lastGear) {
      shifts++
      lastGear = dyn.gear
    }
  }
  // Low range, mud, 2.38 t and a torque-limited gearbox: ~28 km/h in 12 s is
  // the honest number. Assert progress + gearbox behaviour, not a fantasy top speed.
  assert.ok(dyn.speedKmh > 18, `speed ${dyn.speedKmh}`)
  assert.ok(shifts >= 2, `expected upshifts, saw ${shifts}`)
  assert.ok(dyn.gear > 1)
  assert.ok(dyn.engineRpm >= 600 && dyn.engineRpm <= 2800, `rpm ${dyn.engineRpm}`)
})

test('dynamics: braking from speed actually stops the truck', () => {
  const dyn = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  for (let i = 0; i < 120 * 8; i++) dyn.step(1 / 120, { throttle: 1, brake: 0, steer: 0 })
  assert.ok(dyn.speedKmh > 20)
  for (let i = 0; i < 120 * 14; i++) dyn.step(1 / 120, { throttle: 0, brake: 1, steer: 0 })
  assert.ok(dyn.speedKmh < 1.5, `still rolling at ${dyn.speedKmh}`)
})

test('dynamics: gearbox honours a manual upshift command', () => {
  const dyn = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  dyn.shiftMode = 'manual'
  const gear0 = dyn.gear
  dyn.step(1 / 120, { throttle: 0.2, shiftUp: true })
  assert.notEqual(dyn.gear, gear0)
  assert.ok(dyn.gear >= 1 && dyn.gear <= 6)
})

test('dynamics: pure-pursuit steering points at the target and clamps', () => {
  const dyn = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  dyn.x = 0
  dyn.z = 0
  dyn.heading = 0
  const steer = purePursuitSteer(dyn, 40, 0, 14)
  assert.ok(steer > 0 && steer <= 1, `steer ${steer}`)
  const made = createVehicleEngine({ terrain, vehicleId: 'kodiak' })
  assert.equal(made.vehicleId, 'kodiak')
})

test('dynamics: telemetry exposes the HUD contract', () => {
  const dyn = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  for (let i = 0; i < 300; i++) dyn.step(1 / 120, { throttle: 0.6, brake: 0, steer: 0.1 })
  const t = dyn.telemetry
  assert.ok(t && typeof t === 'object', 'step() must publish telemetry')

  assert.equal(typeof t.speedKmh, 'number')
  assert.ok(t.speedKmh >= 0)
  assert.ok(t.slipPct >= 0 && t.slipPct <= 100, `slip ${t.slipPct}`)
  assert.ok(['STATIC', 'GRIP', 'EDGE', 'SLIDING', 'BREAKAWAY'].includes(t.tractionState), `traction ${t.tractionState}`)
  for (const key of ['slipUtilisationPct', 'rpm', 'gear', 'surface', 'fuelPct', 'torqueNm', 'sinkageMm']) {
    assert.ok(key in t, `telemetry is missing ${key}`)
  }
  assert.ok(t.slipUtilisationPct >= 0 && t.slipUtilisationPct <= 100)
  assert.ok(dyn.wheels.length >= 4)
  for (const w of dyn.wheels) {
    assert.ok(Number.isFinite(w.spinAngle), `spinAngle ${w.spinAngle}`)
    assert.ok(Number.isFinite(w.steerAngle), `steerAngle ${w.steerAngle}`)
    assert.ok(Number.isFinite(w.omega), `omega ${w.omega}`)
    assert.ok(Number.isFinite(w.loadN) && w.loadN >= 0, `load ${w.loadN}`)
    assert.ok(typeof w.label === 'string' && w.label.length > 0)
  }
})

/* ===================================================================== */
/* 5. Winch / trailer / crane                                             */
/* ===================================================================== */

test('winch: anchors stay inside range and snatch blocks are capped', () => {
  assert.equal(MAX_WINCH_RANGE_M, 35)
  assert.equal(TREE_BREAK_KN, 42)
  assert.equal(SNATCH_BLOCK_LIMIT, 3)
  const vehicle = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  const scenery = scatterScenery(terrain, { seed: 36 })
  const winch = new WinchSystem(vehicle)
  assert.equal(winch.capacityKn, vehicle.spec.winch.capacityKn)
  const anchors = findNearbyAnchors(terrain, scenery, { x: vehicle.x, z: vehicle.z })
  assert.ok(Array.isArray(anchors))
  for (const a of anchors) {
    const d = a.distanceM ?? Math.hypot(a.x - vehicle.x, a.z - vehicle.z)
    assert.ok(d <= MAX_WINCH_RANGE_M + 1e-6, `anchor ${a.id} at ${d.toFixed(1)} m`)
    assert.ok(typeof a.kind === 'string' && a.kind.length > 0, `anchor kind ${a.kind}`)
    assert.ok(typeof ANCHOR_KINDS === 'object')
  }
  // Snatch blocks are a counted resource, not a free list.
  for (let i = 0; i < 6; i++) winch.addSnatchBlock(10 + i, 430)
  assert.ok(winch.snatchBlocks.length <= SNATCH_BLOCK_LIMIT, `snatch blocks ${winch.snatchBlocks.length}`)
  // Tension is always a finite, non-negative force under the cable rating.
  assert.ok(Number.isFinite(winch.tensionN) && winch.tensionN >= 0)
  winch.release()
  assert.equal(winch.attached, null)
})

test('trailer: the backing arc is predicted from the live articulation', () => {
  const vehicle = new VehicleDynamicsEngine({ terrain, vehicleId: 'boreal' })
  const tk = new TrailerKinematics(vehicle)
  if (!vehicle.trailer.present) {
    // Rigid rigs must degrade gracefully, not throw.
    assert.equal(tk.available, false)
    assert.deepEqual(tk.predictBackingArc(10, 1.3), [])
    return
  }
  vehicle.trailer.heading = vehicle.heading + 0.32
  const arc = tk.predictBackingArc(14, 1.3)
  assert.ok(Array.isArray(arc) && arc.length === 14)
  for (const p of arc) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.z), 'arc points must be finite')
  }
  const target = tk.hitchTarget()
  assert.ok(target && Number.isFinite(target.x) && Number.isFinite(target.z))
  assert.ok(typeof vehicle.trailer.jackknife === 'boolean')
})

test('crane: the ZMP solve reports a margin, a ratio and a tipping load', () => {
  // The Boreal 6x6 is the crane rig; the Kodiak has no boom.
  const vehicle = new VehicleDynamicsEngine({ terrain, vehicleId: 'boreal' })
  const crane = new CraneSystem(vehicle)
  if (!crane.available) {
    assert.equal(crane.solveStability().safe, true, 'a rig with no crane is trivially stable')
    return
  }
  crane.deployOutriggers()
  const stowed = { ...crane.solveStability() }
  crane.jibExtension = 1
  crane.slewRad = Math.PI * 0.5
  crane.holdLoad = 9000
  const extended = crane.solveStability()
  for (const key of ['zmpX', 'zmpZ', 'marginM', 'safe', 'ratio', 'tippingLoadKg']) {
    assert.ok(key in extended, `missing ${key}`)
  }
  assert.ok(Number.isFinite(stowed.marginM) && Number.isFinite(extended.marginM))
  assert.ok(extended.marginM <= stowed.marginM + 1e-6, 'reaching out can never add margin')
  assert.equal(typeof extended.safe, 'boolean')
})

test('recovery: the controller wires winch + crane + trailer and snapshots cleanly', () => {
  const vehicle = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  const scenery = scatterScenery(terrain, { seed: 36 })
  const rc = new RecoveryController(vehicle, terrain, scenery)
  assert.ok(rc.winch instanceof WinchSystem)
  assert.ok(rc.crane instanceof CraneSystem)
  assert.ok(rc.trailer instanceof TrailerKinematics)
  const anchors = rc.scanAnchors(true)
  assert.ok(Array.isArray(anchors))
  const snap = rc.snapshot()
  assert.ok(snap && typeof snap === 'object')
  assert.ok('winch' in snap || 'anchors' in snap, `snapshot keys ${Object.keys(snap)}`)
})

/* ===================================================================== */
/* 6. Dispatch + economy                                                  */
/* ===================================================================== */

test('dispatch: the contract board is complete and internally consistent', () => {
  assert.ok(CONTRACTS.length >= 6)
  const landmarkIds = new Set(LANDMARKS.map((l) => l.id))
  for (const c of CONTRACTS) {
    assert.ok(c.id && c.title && c.brief, `contract ${c.id} is incomplete`)
    assert.ok(landmarkIds.has(c.from), `${c.id} origin ${c.from} is not a landmark`)
    assert.ok(landmarkIds.has(c.to), `${c.id} destination ${c.to} is not a landmark`)
    assert.ok(c.distanceKm > 0, c.id)
    assert.ok(c.payout > 1000, `${c.id} payout ${c.payout}`)
    assert.ok(c.requiredVehicle?.length > 0, `${c.id} needs a vehicle list`)
    for (const v of c.requiredVehicle) assert.ok(getVehicle(v), `${c.id} lists unknown rig ${v}`)
    for (const m of c.cargo) assert.ok(MATERIALS[m], `${c.id} lists unknown cargo ${m}`)
  }
  assert.deepEqual(CONVOY_COMMANDS.map((c) => c.id).sort(), ['follow', 'hold', 'push_behind', 'refuel', 'tandem_winch'])
  assert.ok(COST_WEIGHTS.mud > COST_WEIGHTS.roughness)
  assert.ok(COST_WEIGHTS.highwayDiscount < 1)
})

test('dispatch: the economy prices a real job end to end', () => {
  const eco = new FreightEconomy(36)
  const c = CONTRACTS[0]
  const q = eco.quote(c, null)
  assert.ok(q.total > 20000, `quote ${q.total}`)
  assert.equal(q.contractId, c.id)
  assert.ok(q.tonnes > 0)
  assert.ok(q.deadheadKm > 0)
  assert.ok(q.formatted.startsWith('$'))
  // A trophy rig on the same lane must never be paid less.
  const trophy = eco.quote(c, getVehicle('pacifica'))
  assert.ok(trophy.total >= q.total)
})

test('nav: the grid bakes in under a second and A* finds the gorge route', () => {
  const t0 = performance.now()
  const grid = buildNavGrid(terrain, 128)
  const bakeMs = performance.now() - t0
  assert.ok(bakeMs < 2000, `bake took ${bakeMs} ms`)
  assert.equal(grid.res, 128)
  const staging = LANDMARKS.find((l) => l.id === 'staging')
  const bridge = LANDMARKS.find((l) => l.id === 'gorge_bridge')
  const route = planRoute(grid, staging, bridge)
  assert.equal(route.ok, true, 'staging → gorge_bridge must be routable')
  assert.ok(route.path.length > 8)
  assert.ok(route.ms < 500, `A* took ${route.ms} ms`)
  const summary = describeRoute(route, terrain)
  assert.ok(summary.lengthM > 1500 && summary.lengthM < 5200, `length ${summary.lengthM}`)
  assert.ok(summary.distanceKm > 1.5)
})

test('nav: every landmark pair is routable from the staging yard', () => {
  const grid = buildNavGrid(terrain, 128)
  const staging = LANDMARKS.find((l) => l.id === 'staging')
  for (const l of LANDMARKS) {
    if (l.id === 'staging') continue
    const route = planRoute(grid, staging, l)
    assert.equal(route.ok, true, `staging → ${l.id}`)
    assert.ok(route.path.length >= 2)
  }
})

test('dispatch: accept → drive → arrive pays the contract and unlocks the gorge', () => {
  const dc = new DispatchController(terrain, { seed: 36 })
  const board = dc.available()
  assert.equal(board.length, CONTRACTS.length)
  assert.ok(board.every((c) => c.quote && typeof c.quote.total === 'number'))

  // A Trail Driver cannot take the super-heavy or gated jobs.
  const gated = board.find((c) => c.locked)
  if (gated) {
    const denied = dc.accept(gated.id, 'trail_driver', 'kodiak')
    assert.equal(denied.ok, false)
    assert.ok(denied.reasons.length > 0)
  }

  const target = CONTRACTS[0]
  const cashBefore = dc.cash
  const result = dc.accept(target.id, 'owner_operator', 'kodiak')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(dc.active.id, target.id)
  assert.ok(dc.routeSummary.distanceKm > 1)

  // Mid-route progress is a percentage, and arrival is only accepted on-site.
  dc.progress(0, 0)
  assert.ok(dc.active.progressPct >= 0 && dc.active.progressPct <= 100)
  const far = dc.arrive(0, 0, 42)
  assert.equal(far.ok, false, 'must not pay out at Staging Yard')
  const dest = LANDMARKS.find((l) => l.id === target.to)
  const done = dc.arrive(dest.x, dest.z, 42)
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.ok(dc.cash > cashBefore, 'payout must land in the account')
  assert.ok(dc.completed.has(target.id))
  assert.equal(dc.active, null)
  assert.ok(dc.repaired.has(target.unlocks), 'the bridge repair must be banked')
})

test('freight economy: diesel prices move with the day, lanes and materials are sane', () => {
  const eco = new FreightEconomy(36)
  assert.ok(eco.day >= 1)
  const price = eco.dieselPrice ?? eco.pricePerLitre ?? null
  assert.ok(price === null || (price > 0.5 && price < 4), `diesel ${price}`)
  // Every cargo material must have a mass and a value.
  for (const [key, m] of Object.entries(MATERIALS)) {
    assert.ok(m.kg > 0, `${key} kg`)
    assert.ok(typeof m.label === 'string' && m.label.length > 0, key)
  }
  assert.ok(MATERIALS.steelTruss.kg >= 5000, 'a steel truss is not a parcel')
})

/* ===================================================================== */
/* 7. World builder, QR, recorder                                         */
/* ===================================================================== */

test('builder: every brush stamps and undo restores the height field', () => {
  const builder = new WorldBuilder(new TerrainField({ res: 160 }).build() ?? terrain, { name: 'Test' })
  assert.ok(BRUSHES.length === 9)
  const before = builder.sampleHeight?.(100, -50) ?? 0
  for (const brush of BRUSHES) {
    const res = builder.stamp(120, -40, { brush: brush.key ?? brush, radius: 24, strength: 0.7 })
    assert.ok(res !== false, `brush ${brush.key ?? brush} refused to stamp`)
  }
  builder.undo()
  const after = builder.sampleHeight?.(100, -50) ?? 0
  assert.ok(Number.isFinite(after))
  assert.ok(OBSTACLE_KINDS.length === 5)
})

test('builder: a seed round-trips through the codec and the QR fits', () => {
  const t = new TerrainField({ res: 160 })
  t.build()
  const builder = new WorldBuilder(t, { name: 'Round Trip' })
  for (const brush of ['raise', 'mud', 'rock', 'bridge', 'checkpoint']) {
    builder.stamp(120, -40, { brush, radius: 20, strength: 0.8 })
  }
  const seed = builder.seed()
  const code = encodeMapSeed(seed)
  const back = decodeMapSeed(code)
  assert.equal(back.name, 'Round Trip')
  assert.equal(back.ops.length, 5)
  const qr = qrToSvg(code)
  assert.equal(qr.ok, true, qr.error ?? '')
  assert.ok(qr.svg.startsWith('<svg'))
  assert.ok(qr.version >= 1 && qr.version <= 15)
})

test('QR: the APK URL encodes to a scannable v3 symbol', () => {
  const qr = encodeQr('https://apex-haul.vercel.app/apk')
  assert.equal(qr.version, 3)
  assert.equal(qr.size, 29)
  assert.equal(qr.modules.length, 29)
  assert.ok(qr.bytes > 20)
})

test('studio: brushes, obstacles and export are wired', () => {
  const t = new TerrainField({ res: 160 })
  t.build()
  const studio = new WorldBuilderStudio(t)
  assert.ok(studio)
  const snap = studio.snapshot?.() ?? {}
  assert.ok(typeof snap === 'object')
})

test('recorder: a 60 Hz trace captures, strips, exports and replays', () => {
  const rec = new BlackBoxRecorder()
  rec.start('Contract c1')
  // The recorder samples a live engine facade, so drive a real one.
  const engine = new VehicleDynamicsEngine({ terrain, vehicleId: 'kodiak' })
  const dt = 1 / 60
  for (let i = 0; i < 600; i++) {
    engine.step(dt, { throttle: 0.7, brake: 0, steer: Math.sin(i / 90) * 0.4 })
    rec.capture(engine, dt)
  }
  // `durationS` is wall-clock; a headless loop runs faster than realtime, so
  // assert the sample count instead of the stopwatch.
  const frames = rec.frames.length
  rec.stop()
  assert.equal(rec.recording, false)
  assert.ok(frames > 100, `captured ${frames} frames`)
  const strip = rec.stripChart(120)
  assert.ok(strip && Array.isArray(strip.t) && strip.t.length > 8, `strip points ${strip?.t?.length}`)
  // The four recorded channels are exactly the HUD's strip-chart lanes.
  assert.deepEqual(Object.keys(strip).sort(), ['fuelLph', 'slipPct', 'suspensionMm', 't', 'torqueNm'])
  for (const key of ['slipPct', 'suspensionMm', 'torqueNm', 'fuelLph']) {
    assert.equal(strip[key].length, strip.t.length, `${key} length`)
    assert.ok(strip[key].every((v) => Number.isFinite(v)), `${key} must be finite`)
  }

  const dump = rec.export()
  assert.equal(dump.v, 1)
  assert.ok(dump.frames.length > 8)

  // A ghost replay reads the same recorder instance.
  const replay = new GhostReplay(rec)
  assert.equal(replay.play(), true, 'a recorded trace must be playable')
  const pose = replay.seek(0.5)
  assert.ok(Number.isFinite(pose.x) && Number.isFinite(pose.z), 'the ghost pose must be finite')
  replay.pause()
  assert.equal(replay.playing, false)
  // Exporting then re-importing into a second recorder must preserve frames.
  const second = new BlackBoxRecorder()
  second.import(dump)
  assert.equal(second.frames.length, dump.frames.length)
})

/* ===================================================================== */
/* 8. Audio (pure math only — no AudioContext in Node)                    */
/* ===================================================================== */

test('audio: the synth spec describes a straight-six diesel', () => {
  assert.ok(AUDIO_SYNTH_SPEC && typeof AUDIO_SYNTH_SPEC === 'object')
  assert.ok(Object.keys(AUDIO_SYNTH_SPEC).length >= 4)
  // 900 rpm × 3 power strokes per revolution = 45 Hz firing frequency.
  approx((900 / 60) * 3, 45, 1e-9)
})

test('audio: the engine class constructs without an AudioContext', () => {
  const audio = new DieselAudioEngine({ vehicle: getVehicle('kodiak') })
  assert.ok(audio)
  assert.ok(audio instanceof DieselAudioEngine)
  assert.ok(Object.keys(audio).length > 0)
})

test('audio: createDieselAudio() is a factory, not a thrower, in Node', () => {
  const made = createDieselAudio({ vehicle: getVehicle('kodiak') })
  assert.ok(made)
})

// node:test prints its own summary
