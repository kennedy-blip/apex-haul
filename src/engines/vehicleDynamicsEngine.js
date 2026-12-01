/**
 * APEX-HAUL: OVERLAND — vehicle dynamics engine
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Runs a fixed-step 120 Hz solver (two 1/120 s substeps per 60 Hz frame):
 *   1. Thermodynamic turbo-diesel torque ODE + turbo spool lag
 *   2. 18-speed range/splitter gearbox, torque converter clutch & jake brake
 *   3. AWD torque distribution with pneumatic diff locks
 *   4. Pacejka Magic Formula tyre forces + Bekker-Wong sinkage per wheel
 *   5. 6-DOF-ish sprung mass with per-axle suspension travel & load transfer
 *   6. Dual-circuit pneumatic air-brake pressure & emergency spring brakes
 *   7. Non-holonomic fifth-wheel trailer articulation ODE
 *   8. Winch cable reaction (injected by winchArticulatedTrailerEngine)
 *
 * Body frame convention:  +X = forward, +Y = left, yaw rate > 0 = left turn.
 */

import {
  clamp,
  saturate,
  lerp,
  sign,
  approach,
  moveTowardsAngle,
  wrapAngle,
  smoothstep,
  G,
  TAU,
  RAD2DEG,
  lowpassStep,
} from './mathCore.js'
import { getVehicle, TIRE_COMPOUNDS, effectiveRadius, contactWidth, SNORKEL_OPTIONS } from './vehicleConfigs.js'
import {
  evaluateWheelTerramechanics,
  ctisContactPatch,
  tyreRollingResistance,
  SOILS,
} from './pacejkaTireMud.js'
import { SURFACES, WORLD_HALF, WATER_LEVEL } from './terrainField.js'

const SUBSTEP_HZ = 120
const SUBSTEP_DT = 1 / SUBSTEP_HZ
const AIR_COMPRESSOR_PSI_PER_S = 9.5
const AIR_BRAKE_VENT_PSI_PER_S = 26
const AIR_GOVERNOR_CUTOUT = 125
const AIR_GOVERNOR_CUTIN = 100
const AIR_SPRING_LOCK_PSI = 60
const DRIVETRAIN_EFFICIENCY = 0.87
const CLUTCH_CAPACITY_NM = 2600

/** Gear labels for the range-splitter shifter UI. */
export const GEAR_LABELS = Object.freeze({
  LOW_MINUS: 'LOW-',
  LOW: 'LOW',
  LOW_PLUS: 'LOW+',
  AUTO: 'AUTO',
  HIGH: 'HIGH',
  REVERSE: 'REV',
})

export class VehicleDynamicsEngine {
  /**
   * @param {{terrain:any, rutField?:any, vehicleId?:string, compound?:string, paint?:string}} opts
   */
  constructor(opts) {
    this.terrain = opts.terrain
    this.rutField = opts.rutField ?? null
    this.vehicleId = opts.vehicleId ?? 'kodiak'
    this.spec = getVehicle(this.vehicleId)
    this.compoundId = opts.compound ?? this.spec.tires.compound
    this.paint = opts.paint ?? this.spec.paintDefault
    this.snorkel = opts.snorkel ?? (this.spec.roofSnorkel ? 'roof' : 'none')

    this.axleCount = this.spec.axles.length
    this.wheelCount = this.axleCount * 2

    // ---- pose -------------------------------------------------------------
    this.x = opts.x ?? 0
    this.z = opts.z ?? 452
    this.heading = opts.heading ?? Math.PI
    this.y = 0
    this.pitch = 0
    this.roll = 0
    this.yawRate = 0
    this.vx = 0 // body forward
    this.vy = 0 // body left
    this.aLong = 0
    this.aLat = 0
    this.bodySlipAngle = 0

    // ---- powertrain -------------------------------------------------------
    this.engineOn = true
    this.engineRpm = this.spec.engine.idleRpm
    this.engineOmega = (this.spec.engine.idleRpm / 60) * TAU
    this.turboBoostKPa = 0
    this.throttle = 0
    this.brake = 0
    this.jakeBrake = false
    this.gear = 1
    this.shiftMode = 'auto' // auto | manual
    this.rangeMode = 'HIGH' // LOW- | LOW | LOW+ | AUTO | HIGH | REVERSE
    this.splitter = 0
    this.clutchLock = 1
    this.fuelL = this.spec.fuelTankL * 0.82
    this.fuelBurnLph = 0
    this.hydrolocked = false
    this.stallReason = ''

    // ---- driveline / chassis toggles -------------------------------------
    this.awdEnabled = this.spec.awdModes[this.spec.awdModes.length - 1] !== '2WD'
    this.awdModeIndex = this.spec.awdModes.length - 1
    this.diffLocked = false
    this.ctisPsi = this.spec.tires.defaultPsi
    this.snorkelId = this.snorkel
    this.lightbarOn = false
    this.headlightsOn = true

    // ---- brakes -----------------------------------------------------------
    this.airPrimaryPsi = 122
    this.airSecondaryPsi = 120
    this.compressorOn = true
    this.emergencyBrake = false
    this.brakeForceN = 0

    // ---- wheels -----------------------------------------------------------
    this.wheels = []
    const halfTrackBase = this.spec.trackM / 2
    for (let a = 0; a < this.axleCount; a++) {
      const axle = this.spec.axles[a]
      for (let s = 0; s < 2; s++) {
        const isLeft = s === 0
        this.wheels.push({
          axle: a,
          side: isLeft ? 1 : -1,
          steerFactor: axle.steer,
          driven: axle.driven,
          label: `${isLeft ? 'L' : 'R'}${a + 1}`,
          omega: 0,
          spinAngle: 0,
          steerAngle: 0,
          loadN: 0,
          staticLoadN: 0,
          travelM: 0,
          compression: 0,
          slipRatio: 0,
          slipAngle: 0,
          sinkageM: 0,
          rutDepthM: 0,
          tractionN: 0,
          lateralN: 0,
          utilisation: 0,
          contactX: 0,
          contactY: 0,
          contactZ: 0,
          groundY: 0,
          surfaceKey: 'grass',
          waterDepthM: 0,
          burnout: 0,
          torqueNm: 0,
          localX: 0,
          localZ: axle.z,
          localY: 0,
          halfTrack: axle.dual ? halfTrackBase + 0.16 : halfTrackBase,
        })
      }
    }

    // ---- trailer ----------------------------------------------------------
    this.trailer = this.spec.trailer
      ? {
          present: true,
          hitched: true,
          x: this.x,
          z: this.z,
          heading: this.heading,
          yawRate: 0,
          articulationRad: 0,
          lengthM: this.spec.trailer.lengthM,
          hitchOffsetM: this.spec.trailer.hitchOffsetM,
          massKg: this.spec.trailer.massKg + this.spec.trailer.cargoMassKg,
          cargoMassKg: this.spec.trailer.cargoMassKg,
          axles: this.spec.trailer.axles,
          trackM: this.spec.trailer.trackM,
          jackknife: false,
          tongueForceN: 0,
          wheelSpin: 0,
        }
      : { present: false }

    // ---- telemetry --------------------------------------------------------
    this.t = 0
    this.steps = 0
    this.stepMsEma = 0
    this.speedKmh = 0
    this.odometerKm = 0
    this.damagePct = 0
    this.winchTensionN = 0
    this.winchPull = { x: 0, z: 0, active: false }
    this.steerAngle = 0
    this.steerAngleDeg = 0
    this.steerInput = 0
    this.heaveVel = 0
    this.waterDepthAtBody = 0
    this.wheelRadius = this.spec.tires.radiusM
    this.engineTorqueNm = 0
    this.jakeTorque = 0
    this.brakePressurePct = 1
    this.diffSlipN = 0
    this.shiftClunk = 0
    this.suspensionCompressionEma = 0
    this.lastSurface = 'grass'
    this.lastBiome = 'timberland'
    this.statusFlags = []
    this.airCompressorCycle = 0

    // scratch state (no per-frame allocation)
    this._scratch = {
      normal: { x: 0, y: 1, z: 0 },
      wheelWorld: { x: 0, y: 0, z: 0 },
      telemetry: {},
    }

    this.recentre()
    this.settleOnGround()
  }

  // =========================================================================
  // Setup / reset
  // =========================================================================

  setVehicle(vehicleId, opts = {}) {
    const keep = { x: this.x, z: this.z, heading: this.heading, vx: this.vx, vy: this.vy }
    this.vehicleId = vehicleId
    this.spec = getVehicle(vehicleId)
    this.compoundId = opts.compound ?? this.spec.tires.compound
    this.paint = opts.paint ?? this.spec.paintDefault
    this.axleCount = this.spec.axles.length
    this.wheelCount = this.axleCount * 2
    this.wheels.length = 0
    const halfTrackBase = this.spec.trackM / 2
    for (let a = 0; a < this.axleCount; a++) {
      const axle = this.spec.axles[a]
      for (let s = 0; s < 2; s++) {
        const isLeft = s === 0
        this.wheels.push({
          axle: a, side: isLeft ? 1 : -1, steerFactor: axle.steer, driven: axle.driven,
          label: `${isLeft ? 'L' : 'R'}${a + 1}`, omega: 0, spinAngle: 0, steerAngle: 0,
          loadN: 0, staticLoadN: 0, travelM: 0, compression: 0, slipRatio: 0, slipAngle: 0,
          sinkageM: 0, rutDepthM: 0, tractionN: 0, lateralN: 0, utilisation: 0,
          contactX: 0, contactY: 0, contactZ: 0, groundY: 0, surfaceKey: 'grass',
          waterDepthM: 0, burnout: 0, torqueNm: 0, localX: 0, localZ: axle.z, localY: 0,
          halfTrack: axle.dual ? halfTrackBase + 0.16 : halfTrackBase,
        })
      }
    }
    this.trailer = this.spec.trailer
      ? {
          present: true, hitched: true, x: keep.x, z: keep.z, heading: keep.heading, yawRate: 0,
          articulationRad: 0, lengthM: this.spec.trailer.lengthM,
          hitchOffsetM: this.spec.trailer.hitchOffsetM,
          massKg: this.spec.trailer.massKg + this.spec.trailer.cargoMassKg,
          cargoMassKg: this.spec.trailer.cargoMassKg, axles: this.spec.trailer.axles,
          trackM: this.spec.trailer.trackM, jackknife: false, tongueForceN: 0, wheelSpin: 0,
        }
      : { present: false }
    this.x = keep.x
    this.z = keep.z
    this.heading = keep.heading
    this.vx = keep.vx * 0.5
    this.vy = keep.vy * 0.5
    this.airPrimaryPsi = 122
    this.airSecondaryPsi = 120
    this.hydrolocked = false
    this.engineOn = true
    this.engineRpm = this.spec.engine.idleRpm
    this.ctisPsi = this.spec.tires.defaultPsi
    this.gear = 1
    this.rangeMode = 'HIGH'
    this.recentre()
    this.settleOnGround()
    return this
  }

  /** Snap the rut window around the rig. */
  recentre() {
    if (this.rutField) this.rutField.recentre(this.x, this.z)
  }

  /** Rest the chassis on the terrain at the current pose. */
  settleOnGround() {
    const { hFront, hRear } = this.sampleAxleHeights()
    this.y = (hFront + hRear) * 0.5 + this.spec.cgHeightM * 0.55
    this.pitch = Math.atan2(hRear - hFront, Math.max(0.6, this.spec.wheelbaseM))
    this.roll = 0
    this.vx = 0
    this.vy = 0
    this.yawRate = 0
    if (this.trailer.present) {
      this.syncTrailer()
    }
    this.updateWheelPoses(0, true)
  }

  sampleAxleHeights() {
    const zs = this.spec.axles.map((a) => a.z)
    const hFront = this.groundHeightAt(this.x, this.z, Math.min(...zs))
    const hRear = this.groundHeightAt(this.x, this.z, Math.max(...zs))
    return { hFront, hRear }
  }

  /** Ground height including carved ruts at a body-local longitudinal offset. */
  groundHeightAt(x, z, localZ) {
    const fx = Math.sin(this.heading)
    const fz = Math.cos(this.heading)
    const wx = x + fx * -localZ * 0 + fx * 0 // placeholder for readability
    const px = x + fx * -localZ
    const pz = z + fz * -localZ
    let h = this.terrain.heightAt(px, pz)
    if (this.rutField) h -= this.rutField.sample(px, pz)
    return h
  }

  // =========================================================================
  // Main step
  // =========================================================================

  /**
   * Advance the simulation.
   * @param {number} dt seconds since last frame (clamped)
   * @param {object} input {throttle, brake, steer, handbrake, shiftUp, shiftDown, range, jake}
   */
  step(dt, input = {}) {
    const frameDt = clamp(dt, 0.0005, 1 / 20)
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
    let remaining = frameDt
    while (remaining > 1e-6) {
      const h = Math.min(SUBSTEP_DT, remaining)
      this.substep(h, input)
      remaining -= h
    }
    this.t += frameDt
    this.steps++
    const spent = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0
    this.stepMsEma += (spent - this.stepMsEma) * 0.08
    this.speedKmh = Math.hypot(this.vx, this.vy) * 3.6
    this.odometerKm += (Math.abs(this.vx) * frameDt) / 1000
    this.updateTelemetry()
    return this
  }

  substep(dt, input) {
    // --- 1. Input conditioning -------------------------------------------
    const targetThrottle = saturate(input.throttle ?? 0)
    const targetBrake = saturate(input.brake ?? 0)
    const throttleRate = 4.5
    const brakeRate = 6.0
    this.throttle = approach(this.throttle, targetThrottle, throttleRate * dt)
    this.brake = approach(this.brake, targetBrake, brakeRate * dt)
    this.steerInput = clamp(input.steer ?? 0, -1, 1)
    this.jakeBrake = !!input.jake
    if (input.range && input.range !== this.rangeMode) this.setRange(input.range)
    if (input.shiftUp) this.shiftUp()
    if (input.shiftDown) this.shiftDown()

    // --- 2. Ackermann steering pose (before the tyre solver reads it) ------
    this.updateSteering(dt)

    // --- 3. Powertrain ODE -----------------------------------------------
    this.integratePowertrain(dt)

    // --- 4. Air-brake circuit --------------------------------------------
    this.integrateAirBrakes(dt)

    // --- 5. Wheel + tyre model -------------------------------------------
    this.updateWheelPoses(dt, false)
    this.solveWheels(dt)

    // --- 6. Chassis planar dynamics --------------------------------------
    this.integrateChassis(dt)

    // --- 7. Trailer articulation -----------------------------------------
    if (this.trailer.present && this.trailer.hitched) this.integrateTrailer(dt)

    // --- 8. Fuel & damage -------------------------------------------------
    this.integrateFuel(dt)
  }

  // =========================================================================
  // Powertrain
  // =========================================================================

  getTotalDriveRatio() {
    if (this.rangeMode === 'REVERSE') {
      const r = this.spec.gearbox.reverse * this.spec.gearbox.finalDrive
      return -r
    }
    const ratios = this.spec.gearbox.ratios
    const idx = clamp(this.gear - 1, 0, ratios.length - 1)
    const split = this.spec.gearbox.splitterRatios?.length ? this.spec.gearbox.splitterRatios[this.splitter] ?? 1 : 1
    const low = this.rangeMode === 'LOW-' ? this.spec.gearbox.lowRange : this.rangeMode === 'LOW' ? Math.sqrt(this.spec.gearbox.lowRange) : this.rangeMode === 'LOW+' ? 1.0 : 1.0
    return ratios[idx] * this.spec.gearbox.finalDrive * split * (low || 1)
  }

  getGearCount() {
    return this.spec.gearbox.ratios.length
  }

  gearLabel() {
    if (this.rangeMode === 'REVERSE') return 'R'
    const prefix = this.rangeMode === 'LOW-' ? 'L-' : this.rangeMode === 'LOW' ? 'L' : this.rangeMode === 'LOW+' ? 'L+' : ''
    const split = this.spec.gearbox.splitterRatios?.length ? (this.splitter === 0 ? 'H' : 'S') : ''
    return `${prefix}${this.gear}${split}`
  }

  setRange(mode) {
    if (!['LOW-', 'LOW', 'LOW+', 'AUTO', 'HIGH', 'REVERSE'].includes(mode)) return
    if (this.speedKmh > 34 && mode === 'REVERSE') return
    this.rangeMode = mode
    if (mode === 'AUTO' && this.shiftMode === 'auto') this.gear = 1
    if (mode === 'REVERSE') this.gear = 1
  }

  shiftUp() {
    if (this.rangeMode === 'REVERSE') return
    const max = this.getGearCount()
    if (this.gear < max) {
      this.gear++
      this.shiftClunk = 1
    }
  }

  shiftDown() {
    if (this.rangeMode === 'REVERSE') return
    if (this.gear > 1) {
      this.gear--
      this.shiftClunk = 1
    }
  }

  toggleSplitter() {
    const n = this.spec.gearbox.splitterRatios?.length ?? 0
    if (n > 1) this.splitter = (this.splitter + 1) % n
  }

  toggleAwD() {
    const modes = this.spec.awdModes
    this.awdModeIndex = (this.awdModeIndex + 1) % modes.length
    this.awdEnabled = modes[this.awdModeIndex] !== '2WD'
    return modes[this.awdModeIndex]
  }

  toggleDiffLock() {
    this.diffLocked = !this.diffLocked
    return this.diffLocked
  }

  setCtis(psi) {
    const t = this.spec.tires
    this.ctisPsi = clamp(psi, t.minPsi, t.maxPsi)
  }

  startEngine() {
    if (this.hydrolocked) {
      this.stallReason = 'HYDROLOCK — intake ingested water. Drain required.'
      return false
    }
    if (this.fuelL <= 0.2) {
      this.stallReason = 'TANK DRY — no fuel pressure.'
      return false
    }
    this.engineOn = true
    this.stallReason = ''
    this.engineRpm = Math.max(this.spec.engine.idleRpm, this.engineRpm)
    return true
  }

  stopEngine(reason = 'manual') {
    this.engineOn = false
    this.stallReason = reason
  }

  integratePowertrain(dt) {
    const eng = this.spec.engine
    const IdleOmega = (eng.idleRpm / 60) * TAU
    const maxOmega = (eng.governorRpm / 60) * TAU

    // ---- engine off / stalled ------------------------------------------
    if (!this.engineOn || this.fuelL <= 0) {
      this.engineOmega = Math.max(0, this.engineOmega - (eng.frictionNm * 2.4 / eng.inertiaKgM2) * dt)
      this.engineRpm = (this.engineOmega / TAU) * 60
      this.turboBoostKPa = Math.max(0, this.turboBoostKPa - 200 * dt)
      this.fuelBurnLph = 0
      this.engineTorqueNm = 0
      this.wheelTorqueTotal = 0
      this.revLimit = 0
      for (const w of this.wheels) w.torqueNm = 0
      return
    }

    // ---- turbocharger: first-order spool lag ---------------------------
    const rpmNorm = saturate((this.engineRpm - eng.idleRpm) / Math.max(1, eng.redlineRpm - eng.idleRpm))
    const boostTarget =
      eng.turboMaxKPa * saturate(this.throttle * 1.15) * smoothstep(0.02, 0.62, rpmNorm) * (0.62 + 0.38 * rpmNorm)
    const tau = Math.max(0.06, eng.turboLagTauS * (1.25 - 0.45 * rpmNorm))
    this.turboBoostKPa += ((boostTarget - this.turboBoostKPa) / tau) * dt
    this.turboBoostKPa = clamp(this.turboBoostKPa, 0, eng.turboMaxKPa * 1.08)
    const boostGain = 1 + (this.turboBoostKPa / Math.max(1, eng.turboMaxKPa)) * 0.86

    // ---- combustion torque curve ---------------------------------------
    const rpm = this.engineRpm
    const rpmRatio = clamp(rpm / eng.peakTorqueRpm, 0.1, 2.4)
    const shape = rpmRatio < 1
      ? 0.66 + 0.34 * Math.sin((Math.PI / 2) * rpmRatio)
      : 1 - 0.36 * Math.pow(clamp((rpmRatio - 1) / 1.3, 0, 1), 1.5)
    const torqueCurve = eng.peakTorqueNm * clamp(shape, 0.6, 1.02)
    const combustion = this.throttle * torqueCurve * boostGain
    const friction = eng.frictionNm * (0.55 + 0.45 * (rpm / eng.redlineRpm)) + (1 - this.throttle) * 22
    const availableTorque = Math.max(0, combustion - friction)

    // ---- kinematic converter / engine speed ----------------------------
    // The engine speed is *derived* from road speed through the driveline and
    // then limited by a torque-converter stall curve. Deriving (rather than
    // integrating a 1-DOF flywheel against the whole vehicle) is what makes a
    // 24 t 8x8 numerically stable at 120 Hz while still feeling authentic.
    const totalRatio = this.getTotalDriveRatio()
    const ratioAbs = Math.abs(totalRatio)
    const connected = ratioAbs > 0.01
    const drivelineOmega = ((Math.abs(this.vx) / Math.max(0.12, this.wheelRadius || this.spec.tires.radiusM)) * ratioAbs)
    const stallOmega = IdleOmega * 1.55
    this.drivelineOmega = drivelineOmega

    let engineTargetOmega = IdleOmega
    let converterMult = 1
    if (!connected) {
      engineTargetOmega = IdleOmega + this.throttle * (maxOmega - IdleOmega) * 0.94
      this.torqueConverterSlip = 1
      this.clutchLock = 0
      converterMult = 1
    } else if (drivelineOmega < stallOmega * 1.05) {
      // stall: engine flares with throttle, converter multiplies torque
      engineTargetOmega = IdleOmega + (stallOmega - IdleOmega) * (0.55 + 0.45 * this.throttle)
      this.torqueConverterSlip = saturate(1 - drivelineOmega / Math.max(1, engineTargetOmega))
      this.clutchLock = saturate(drivelineOmega / Math.max(1, stallOmega))
      converterMult = 1 + 1.35 * this.torqueConverterSlip * (0.25 + 0.75 * this.throttle)
    } else {
      engineTargetOmega = drivelineOmega * (1 + 0.05 * this.throttle)
      this.torqueConverterSlip = 0.03
      this.clutchLock = 1
    }
    // governor / rev limiter caps the derived speed
    engineTargetOmega = clamp(engineTargetOmega, IdleOmega * 0.88, maxOmega)
    const approachRate = 1 - Math.exp(-dt * (10 + 24 * saturate(eng.inertiaKgM2 / 6 + 0.2)))
    this.engineOmega += (engineTargetOmega - this.engineOmega) * approachRate
    this.engineOmega = clamp(this.engineOmega, 0, maxOmega)
    this.engineRpm = (this.engineOmega / TAU) * 60
    this.governorActive = this.engineRpm > eng.redlineRpm
    if (this.governorActive) converterMult *= 0.55

    // ---- engine braking / jake retarder --------------------------------
    if (this.throttle < 0.06 && connected && this.speedKmh > 2) {
      let retard = eng.frictionNm * 1.5 + eng.idleRpm * 0.08
      if (this.jakeBrake) retard += eng.jakeBrakeNm * smoothstep(0.1, 0.6, this.engineRpm / eng.redlineRpm)
      this.jakeTorque = this.jakeBrake ? retard : 0
      this.drivelineTorque = -retard
    } else {
      this.jakeTorque = 0
      this.drivelineTorque = availableTorque * converterMult
    }
    this.clutchTorque = this.drivelineTorque
    this.converterMult = converterMult

    // ---- distribute torque to the driven wheels ------------------------
    const wheelTorqueTotal =
      this.drivelineTorque * ratioAbs * DRIVETRAIN_EFFICIENCY * Math.sign(totalRatio || 1)
    const drivenWheels = []
    for (const w of this.wheels) {
      if (!w.driven) continue
      if (this.awdEnabled || w.axle === this.axleCount - 1) drivenWheels.push(w)
    }
    const perWheel = drivenWheels.length > 0 ? wheelTorqueTotal / drivenWheels.length : 0
    // The soil can only transmit so much torque: cap the commanded wheel
    // torque at 1.8x the current grip limit so the tyre settles near its slip
    // peak instead of pinning at the spin cap forever.
    for (const w of this.wheels) {
      if (!drivenWheels.includes(w)) { w.torqueNm = 0; continue }
      const gripTorque = Math.max(900, (w.gripLimitN ?? w.loadN * 0.7) * (this.wheelRadius || this.spec.tires.radiusM))
      w.torqueNm = clamp(perWheel, -gripTorque * 1.8, gripTorque * 1.8)
    }
    this.wheelTorqueTotal = wheelTorqueTotal
    this.engineTorqueNm = combustion
    this.engineRetardNm = friction + this.jakeTorque
    this.totalRatio = totalRatio

    // ---- automatic gearbox ---------------------------------------------
    if (this.shiftMode === 'auto' && this.rangeMode !== 'REVERSE') this.runAutoShift(this.engineRpm)

    // ---- water ingestion / hydrolock ------------------------------------
    const intakeH = (SNORKEL_OPTIONS.find((s) => s.id === this.snorkelId) ?? SNORKEL_OPTIONS[0]).intakeHeight
    if (!this.hydrolocked && this.waterDepthAtBody > intakeH) {
      this.hydrolocked = true
      this.engineOn = false
      this.stallReason = `HYDROLOCK — ${this.waterDepthAtBody.toFixed(2)} m water exceeded the ${intakeH.toFixed(2)} m intake.`
    }
  }

  couplingOmegaAfterGear(gear) {
    const ratios = this.spec.gearbox.ratios
    const split = this.spec.gearbox.splitterRatios?.length ? this.spec.gearbox.splitterRatios[this.splitter] ?? 1 : 1
    const range = this.rangeMode === 'LOW-' ? this.spec.gearbox.lowRange : this.rangeMode === 'LOW' ? Math.sqrt(this.spec.gearbox.lowRange) : 1
    const r = ratios[clamp(gear - 1, 0, ratios.length - 1)] * this.spec.gearbox.finalDrive * split * (range || 1)
    const radius = this.wheelRadius || this.spec.tires.radiusM
    return (Math.abs(this.vx) / Math.max(0.12, radius)) * Math.abs(r)
  }

  runAutoShift(rpm) {
    // Shift logic evaluated on the *derived* engine speed: a gear is chosen so
    // that the resulting rpm lands inside the usable window.
    this.shiftTimer = (this.shiftTimer ?? 0) + 1
    if (this.shiftTimer < 26) return
    const eng = this.spec.engine
    const ratios = this.spec.gearbox.ratios
    const upRpm = eng.redlineRpm * 0.8
    const downRpm = eng.redlineRpm * 0.42

    if (this.gear < ratios.length) {
      const nextRpm = (this.couplingOmegaAfterGear(this.gear + 1) / TAU) * 60
      if (rpm > upRpm && nextRpm > eng.idleRpm * 1.15) {
        this.gear++
        this.shiftClunk = 1
        this.shiftTimer = 0
        return
      }
    }
    if (this.gear > 1) {
      const lowerRpm = (this.couplingOmegaAfterGear(this.gear - 1) / TAU) * 60
      if (rpm < downRpm && lowerRpm < eng.redlineRpm * 0.92) {
        this.gear--
        this.shiftClunk = 0.6
        this.shiftTimer = 0
      }
    }
  }

  // =========================================================================
  // Air brakes
  // =========================================================================

  integrateAirBrakes(dt) {
    const demand = this.brake
    const vent = demand * AIR_BRAKE_VENT_PSI_PER_S * dt
    this.airPrimaryPsi = Math.max(0, this.airPrimaryPsi - vent)
    this.airSecondaryPsi = Math.max(0, this.airSecondaryPsi - vent * 0.92)

    // Engine-driven compressor. It does not run when the engine is stalled or
    // hydrolocked — that is exactly the failure chain the Air-Brake Lab teaches:
    // an engine stall on a grade takes the compressor with it.
    const engineRunning = this.engineOn && !this.hydrolocked && this.fuelL > 0
    this.compressorOn = engineRunning && this.airPrimaryPsi < AIR_GOVERNOR_CUTOUT
    if (engineRunning && this.airPrimaryPsi < AIR_GOVERNOR_CUTOUT) {
      const rpmFactor = 0.55 + 0.45 * saturate(this.engineRpm / this.spec.engine.redlineRpm)
      const charge = AIR_COMPRESSOR_PSI_PER_S * rpmFactor * dt
      this.airPrimaryPsi = Math.min(AIR_GOVERNOR_CUTOUT, this.airPrimaryPsi + charge)
      this.airSecondaryPsi = Math.min(AIR_GOVERNOR_CUTOUT, this.airSecondaryPsi + charge * 0.96)
      this.airCompressorCycle = 1
    }

    // Spring brakes apply automatically when primary pressure falls below
    // 60 PSI — and release again once the compressor rebuilds past 72 PSI.
    if (this.airPrimaryPsi < AIR_SPRING_LOCK_PSI) this.emergencyBrake = true
    else if (this.airPrimaryPsi > 72) this.emergencyBrake = false
    const pressureAuthority = clamp(this.airPrimaryPsi / 95, 0, 1)
    const maxBrakeN = this.totalMass() * G * 0.62 + 6000
    // Spring brakes are set by mechanical spring force (≈55% of service brake),
    // and a locked spring brake releases as the compressor rebuilds.
    const serviceN = demand * pressureAuthority * maxBrakeN
    const springN = this.emergencyBrake ? maxBrakeN * 0.55 : 0
    this.brakeForceN = Math.max(serviceN, springN)
    this.brakePressurePct = pressureAuthority
  }

  // =========================================================================
  // Wheels + tyres
  // =========================================================================

  updateSteering(dt) {
    const handling = this.spec.handling
    const speedFactor = 1 - 0.52 * saturate(Math.abs(this.vx) / 34)
    const maxSteer = handling.maxSteerDeg * (Math.PI / 180) * speedFactor
    const rate = handling.steerRateDeg * (Math.PI / 180) * dt
    this.steerAngle = approach(this.steerAngle ?? 0, this.steerInput * maxSteer, rate)
    this.steerAngleDeg = (this.steerAngle / Math.PI) * 180
    for (const w of this.wheels) {
      if (w.steerFactor > 0) {
        // Ackermann: inner wheel steers tighter
        const ack = handling.ackermann
        const inner = w.side > 0 ? 1 + ack * 0.24 : 1 - ack * 0.24
        w.steerAngle = this.steerAngle * w.steerFactor * inner
      } else {
        w.steerAngle = 0
      }
    }
  }

  updateWheelPoses(dt, snap) {
    const fx = Math.sin(this.heading)
    const fz = Math.cos(this.heading)
    const lx = Math.cos(this.heading)
    const lz = -Math.sin(this.heading)
    let waterMax = 0
    for (const w of this.wheels) {
      const axle = this.spec.axles[w.axle]
      const sideOffset = w.halfTrack
      const px = this.x + fx * -axle.z + lx * sideOffset * w.side
      const pz = this.z + fz * -axle.z + lz * sideOffset * w.side
      let gh = this.terrain.heightAt(px, pz)
      const rut = this.rutField ? this.rutField.sample(px, pz) : 0
      gh -= rut
      w.contactX = px
      w.contactZ = pz
      w.groundY = gh
      w.rutDepthM = rut
      w.surfaceKey = SURFACES[this.terrain.surfaceIdAt(px, pz)]?.key ?? 'grass'
      const surf = SOILS[w.surfaceKey] ?? SOILS.grass
      const water = Math.max(0, WATER_LEVEL - gh) + (this.terrain.waterAt(px, pz) ?? 0)
      w.waterDepthM = water
      if (water > waterMax) waterMax = water

      // suspension travel from the chassis plane
      const planeY = this.y + this.pitch * axle.z + this.roll * sideOffset * w.side * -1
      const travel = clamp(gh - (planeY - this.spec.cgHeightM * 0.55), -axle.travelMm / 1000, axle.travelMm / 1000)
      w.travelM = travel
      w.compression = saturate(-travel / Math.max(0.02, axle.travelMm / 1000) * 0.5 + 0.5)
      if (snap) w.loadN = this.staticWheelLoad(w)
    }
    this.waterDepthAtBody = waterMax
    this.lastSurface = this.wheels[0]?.surfaceKey ?? 'grass'
    this.lastBiome = this.terrain.biomeAt(this.x, this.z)
  }

  staticWheelLoad(w) {
    const axles = this.spec.axles
    const totalMass = this.totalMass()
    // load proportional to wheel count per axle, with front/rear bias
    const axleCount = axles.length
    const axleLoadShare = 1 / axleCount
    const bias = w.axle === 0 ? 1.08 : 1 - (0.08 / Math.max(1, axleCount - 1))
    return totalMass * G * axleLoadShare * bias * 0.5
  }

  totalMass() {
    // A hitched fifth-wheel trailer is coupled mass — the tractor has to stop
    // every kilogram of it. 62 % of the trailer weight rides on the drive
    // bogies as hitch load (see solveWheels).
    const trailerMass = this.trailer?.present && this.trailer.hitched ? this.trailer.massKg : 0
    return this.spec.massKg + trailerMass
  }

  hitchLoadN() {
    if (!this.trailer?.present || !this.trailer.hitched) return 0
    return this.trailer.massKg * G * 0.62
  }

  solveWheels(dt) {
    const tires = this.spec.tires
    const compound = TIRE_COMPOUNDS[this.compoundId] ?? TIRE_COMPOUNDS.allterrain
    const patch = ctisContactPatch({
      baseWidthM: tires.widthM,
      contactLengthM: tires.contactPatchLenM,
      nominalRadiusM: tires.radiusM,
      psi: this.ctisPsi,
      maxPsi: tires.maxPsi,
    })
    const radius = effectiveRadius(tires.radiusM, this.ctisPsi, tires.maxPsi)
    const totalMass = this.totalMass()
    const cgH = this.spec.cgHeightM
    const wb = this.spec.wheelbaseM

    // ---- longitudinal load transfer --------------------------------------
    const transferLong = (totalMass * this.aLong * cgH) / Math.max(1, wb)
    const transferLat = (totalMass * this.aLat * cgH) / Math.max(0.6, this.spec.trackM)

    const frontZ = Math.min(...this.spec.axles.map((a) => a.z))
    const rearZ = Math.max(...this.spec.axles.map((a) => a.z))
    const span = Math.max(0.8, rearZ - frontZ)

    // Brake force distribution (front 0.62 / rear 0.38)
    const brakeTotal = this.brakeForceN
    let drivenOmegas = []
    for (let i = 0; i < this.wheels.length; i++) {
      const w = this.wheels[i]
      const axle = this.spec.axles[w.axle]
      const rearBias = saturate((axle.z - frontZ) / span)
      let load = this.staticWheelLoad(w)
      load += transferLong * (rearBias - 0.5)
      load += transferLat * (w.side > 0 ? 1 : -1)
      // fifth-wheel / kingpin load lands on the driven axles
      if (w.driven && this.hitchLoadN() > 0) {
        const drivenAxleCount = this.spec.axles.filter((a) => a.driven).length || 1
        load += (this.hitchLoadN() / drivenAxleCount) * 0.5
      }
      load = Math.max(0, load)
      w.loadN = load
      w.staticLoadN = this.staticWheelLoad(w)

      const speed = Math.max(Math.abs(this.vx), 0.35)
      const vxLong = this.vx
      const vyLat = this.vy + this.yawRate * -axle.z
      const result = evaluateWheelTerramechanics({
        Fz: load,
        vxLong,
        vyLat,
        wheelOmega: w.omega,
        radiusM: radius,
        widthM: patch.widthM,
        contactLengthM: patch.lengthM,
        surfaceKey: w.surfaceKey,
        compoundMu: compound.mu,
        waterDepthM: w.waterDepthM,
      })
      w.slipRatio = result.kappa
      w.slipAngle = result.alpha
      w.sinkageM = result.sinkageM
      w.angularSlipN = result.fx
      w.lateralN = result.fy
      w.utilisation = result.utilisation
      w.gripLimitN = result.gripLimitN
      w.omega = w.omega || vxLong / radius

      // ---- low-speed creep blend ----------------------------------------
      // A pure slip-ratio tyre model has a singularity at v = 0. Below
      // ~1.4 m/s we blend toward the direct traction law
      //   F = min(Tdrive / r, μFz) − brake − rolling
      // which is how a real tyre launches from rest and holds a hill.
      const gripLimitN = Math.max(1200, result.gripLimitN ?? load * 0.7)
      const creep = 1 - smoothstep(0.35, 1.4, Math.abs(vxLong))
      const awdScrub = this.awdEnabled ? 1.35 : 1
      const rollingN = load * (0.014 + compound.rollingResistance) * awdScrub
      const brakeWheelN = (this.brakeForceN / Math.max(1, this.wheelCount)) * 0.92
      const driveWheelN = w.torqueNm / Math.max(0.12, radius)
      const direct = driveWheelN - brakeWheelN * sign(vxLong) - sign(vxLong) * rollingN
      const driveForce = result.fx * (1 - creep) + direct * creep

      // Service + spring brakes are a contact-patch force: grip-limited and
      // applied opposite to travel. Modelling them here (rather than only as
      // wheel torque) guarantees a loaded 18-wheeler can actually be stopped.
      const brakeForce =
        Math.abs(vxLong) > 0.12 ? -sign(vxLong) * Math.min(brakeWheelN, gripLimitN * 0.94) : 0
      w.tractionN = clamp(driveForce + brakeForce, -gripLimitN, gripLimitN)

      // ---- wheel spin: rigid-body wheel + tyre relaxation -----------------
      //   Iω · dω/dt = Tdrive − Fx·r − Tbrake − Trolling
      // plus a carcass relaxation term that drags ω toward the kinematic ω.
      const driveTorque = w.torqueNm
      const brakeShare = brakeTotal * (0.38 + 0.24 * rearBias) * 0.5
      const brakeTorque = (brakeShare * radius) / Math.max(1, this.wheelCount * 0.5)
      const brakeDemand = brakeShare / Math.max(400, gripLimitN)
      const softGround = SOILS[w.surfaceKey]?.moisture ?? 0
      // Reflected driveline inertia I_eng·i² dominates a truck wheel's inertia —
      // without it a 0.34 kg·m² racing flywheel spins the wheel to the moon.
      const drivenCount = Math.max(1, this.wheels.filter((x) => x.driven).length)
      const totalRatioAbs = Math.abs(this.getTotalDriveRatio())
      const reflectedInertia = Math.min(
        260,
        (this.spec.engine.inertiaKgM2 * totalRatioAbs * totalRatioAbs) / (drivenCount * 6)
      )
      const isDriven = w.driven && (this.awdEnabled || w.axle === this.axleCount - 1)
      const wheelInertia =
        (load / G) * radius * radius * 0.85 + 2.2 + (this.spec.massKg / this.wheelCount) * 0.004 +
        (isDriven ? reflectedInertia : 0)
      const reaction = w.tractionN * radius
      const rollingTorque = rollingN * radius * sign(w.omega || vxLong || 1)
      let brakeTorqueApplied = brakeTorque * clamp(Math.abs(w.omega) / 2.2, 0, 1) * sign(w.omega || 1)
      if (this.emergencyBrake) brakeTorqueApplied += (load * 0.42 * radius) * clamp(Math.abs(w.omega) / 2.2, 0, 1) * sign(w.omega || 1)
      const omegaKinematic = vxLong / radius
      const relaxGain = 4.5 + softGround * 4

      let dOmega = (driveTorque - reaction - brakeTorqueApplied - rollingTorque) / wheelInertia
      dOmega += (omegaKinematic - w.omega) * relaxGain
      let nextOmega = w.omega + dOmega * dt
      // tyre carcass can never spin faster than what the shear limit allows
      const spinCap = (Math.abs(vxLong) + (this.spec.trophy ? 11 : 7)) / radius
      w.omega = clamp(nextOmega, -spinCap, spinCap)
      // brakes alone can hold a stopped wheel still
      if (brakeDemand > 0.25 && Math.abs(vxLong) < 0.6) w.omega *= 0.55
      w.spinAngle = (w.spinAngle + w.omega * dt) % TAU
      w.wheelSlipVel = w.omega * radius - vxLong
      if (w.driven && (this.awdEnabled || w.axle === this.axleCount - 1)) drivenOmegas.push(w)
      w.freeSpin = Math.abs(w.slipRatio) > 0.35
      w.burnout = saturate((Math.abs(w.slipRatio) - 0.18) / 0.6)
      w.radiusM = radius
      w.halfTrackContact = patch.widthM

      // ---- rut carving (soft ground only) ------------------------------
      if (this.rutField && result.sinkageM > 0.004 && Math.abs(this.vx) > 0.15) {
        const depth = clamp(result.sinkageM * 0.62, 0, 0.4)
        this.rutField.carve(w.contactX, w.contactZ, patch.widthM * 0.62, depth, Math.min(1, 0.25 + (SOILS[w.surfaceKey]?.moisture ?? 0)))
      }
    }

    // Differential behaviour
    if (drivenOmegas.length > 1) {
      if (this.diffLocked) {
        let sum = 0
        for (const w of drivenOmegas) sum += w.omega
        const avg = sum / drivenOmegas.length
        for (const w of drivenOmegas) w.omega = avg
        this.diffSlipN = 0
      } else {
        // open diff: torque follows the faster-spinning wheel (mud hole)
        let diff = 0
        for (const w of drivenOmegas) diff += Math.abs(w.omega)
        this.diffSlipN = Math.abs(drivenOmegas[0].omega - drivenOmegas[drivenOmegas.length - 1].omega)
      }
    }
    this.wheelRadius = radius
  }

  // =========================================================================
  // Chassis integration
  // =========================================================================

  integrateChassis(dt) {
    const mass = this.totalMass()
    const fx = Math.sin(this.heading)
    const fz = Math.cos(this.heading)
    const lx = Math.cos(this.heading)
    const lz = -Math.sin(this.heading)

    // ---- longitudinal force --------------------------------------------
    let fxTotal = 0
    for (const w of this.wheels) fxTotal += w.tractionN

    const slope = this.terrain.gradeAt(this.x, this.z, this.heading)
    const gravityAlong = -mass * G * Math.sin(Math.atan(slope))
    const speedMag = Math.hypot(this.vx, this.vy)
    const drag = 0.5 * 1.225 * this.aeroCdA() * speedMag * this.vx
    const trailerResist = this.trailer.present && this.trailer.hitched
      ? -Math.sign(this.vx) * this.trailer.massKg * G * (0.012 + Math.abs(Math.sin(this.trailer.articulationRad)) * 0.05)
      : 0
    const winchX = this.winchPull.active ? this.winchPull.x : 0
    const winchZ = this.winchPull.active ? this.winchPull.z : 0
    const winchAlong = winchX * fx + winchZ * fz

    const aLongRaw = (fxTotal + gravityAlong + drag + trailerResist + winchAlong) / mass
    this.vx += aLongRaw * dt
    this.aLong = aLongRaw

    // ---- lateral force (bicycle model anchored by Pacejka axle curves) ---
    const steerAxles = this.spec.axles.filter((a) => a.steer > 0)
    const driveAxles = this.spec.axles.filter((a) => a.steer === 0)
    const lf = Math.abs(Math.max(0.6, Math.min(...steerAxles.map((a) => a.z))))
    const lr = Math.abs(Math.max(0.6, Math.max(...driveAxles.map((a) => a.z))))
    let frontLoad = 0
    let rearLoad = 0
    for (const w of this.wheels) {
      if (this.spec.axles[w.axle].steer > 0) frontLoad += w.loadN
      else rearLoad += w.loadN
    }
    frontLoad = Math.max(1200, frontLoad)
    rearLoad = Math.max(1600, rearLoad)
    const muF = SOILS[this.wheels[0]?.surfaceKey ?? 'grass']?.mu ?? 0.7
    const lastAxleWheels = this.wheels.filter((w) => w.axle === this.axleCount - 1)
    const muR = SOILS[lastAxleWheels[0]?.surfaceKey ?? 'grass']?.mu ?? 0.7
    const speedRef = Math.max(Math.abs(this.vx), 1.2)
    const alphaF = this.steerAngle - Math.atan2(this.vy + this.yawRate * lf, speedRef)
    const alphaR = -Math.atan2(this.vy - this.yawRate * lr, speedRef)
    const capF = frontLoad * muF * 1.12
    const capR = rearLoad * muR * 1.12
    const Fyf = clamp(alphaF * 95000 * muF, -capF, capF)
    const Fyr = clamp(alphaR * 118000 * muR, -capR, capR)
    const Fy = Fyf * Math.cos(this.steerAngle) + Fyr
    const yawTorque = lf * Fyf * Math.cos(this.steerAngle) - lr * Fyr
    const Iz = (mass * (Math.pow(lf + lr, 2) + this.spec.trackM ** 2)) / 12 + 600

    // Grip ceiling: the tyres cannot deliver more lateral acceleration than
    // μ·g. Without this the slip-angle cascade diverges into an infinite
    // sideways velocity whenever the driver overcooks a corner.
    const muAverage = (muF * frontLoad + muR * rearLoad) / (frontLoad + rearLoad)
    const maxLatAccel = muAverage * G * 1.22
    const aLatClamped = clamp(Fy / mass, -maxLatAccel, maxLatAccel)
    this.aLat = aLatClamped

    // yaw rate is likewise bounded by the friction circle
    const yawLimit = clamp((muAverage * G * 1.45) / Math.max(2.4, Math.abs(this.vx)), 0.18, 2.2)
    this.yawRate += (yawTorque / Iz) * dt
    this.yawRate = clamp(this.yawRate, -yawLimit, yawLimit)

    // lateral velocity: centripetal coupling + kinetic scrubbing at the limit
    this.vy += (aLatClamped - this.yawRate * this.vx) * dt
    const maxVy = Math.abs(this.vx) * 0.72 + 4.2
    if (Math.abs(this.vy) > maxVy) {
      this.vy = clamp(this.vy, -maxVy, maxVy)
    }
    // sliding friction bleeds the sideways component (tyre scrub)
    const scrub = Math.abs(this.vy) > Math.abs(this.vx) * 0.28 ? 1.8 : 0.35
    this.vy *= 1 - Math.min(0.5, scrub * dt)
    if (Math.abs(this.vx) < 0.6) this.vy *= 1 - 4.2 * dt

    // diff-lock scrub radius penalty on high-grip surfaces
    if (this.diffLocked) {
      const grip = SOILS[this.lastSurface]?.mu ?? 0.7
      this.yawRate -= this.yawRate * grip * 2.4 * saturate(Math.abs(this.vx) / 8) * dt
      if (Math.abs(this.vx) > 2) this.vy -= sign(this.yawRate) * grip * 0.35 * dt
    }

    // ---- integrate pose --------------------------------------------------
    this.heading = wrapAngle(this.heading + this.yawRate * dt)
    const worldVx = fx * this.vx + lx * this.vy
    const worldVz = fz * this.vx + lz * this.vy
    this.x += worldVx * dt
    this.z += worldVz * dt
    // hard safety envelope: no rig can exceed its mechanical top speed
    const topMs = this.spec.trophy ? 62 : this.spec.trailer ? 34 : 44
    const spd = Math.hypot(this.vx, this.vy)
    if (spd > topMs) {
      const k = topMs / spd
      this.vx *= k
      this.vy *= k
    }
    this.x = clamp(this.x, -WORLD_HALF + 60, WORLD_HALF - 60)
    this.z = clamp(this.z, -WORLD_HALF + 60, WORLD_HALF - 60)

    this.bodySlipAngle = Math.atan2(this.vy, Math.max(Math.abs(this.vx), 0.8))

    // ---- vertical / suspension ------------------------------------------
    let hSum = 0
    let n = 0
    for (const w of this.wheels) {
      hSum += w.groundY
      n++
    }
    const hAvg = n > 0 ? hSum / n : this.terrain.heightAt(this.x, this.z)
    const targetY = hAvg + this.spec.cgHeightM * 0.55
    // Critically-damped heave spring (ω≈9 rad/s). Clamped so a terrain ledge
    // can never launch the chassis into orbit.
    const springK = 62 + this.spec.handling.arbStiffness * 40
    const dampC = 2 * Math.sqrt(springK) * 1.02
    const dy = targetY - this.y
    this.heaveVel = clamp((this.heaveVel ?? 0) + (dy * springK - (this.heaveVel ?? 0) * dampC) * dt, -3.2, 3.2)
    this.y += this.heaveVel * dt
    if (Math.abs(this.y - targetY) > 2.5) {
      // hard recovery if we ever tunnel through the mesh
      this.y = targetY
      this.heaveVel = 0
    }

    // pitch/roll from the wheel contact plane
    const frontH = this.wheels.filter((w) => w.axle === 0).reduce((s, w) => s + w.groundY, 0) / 2
    const rearH = this.wheels.filter((w) => w.axle === this.axleCount - 1).reduce((s, w) => s + w.groundY, 0) / 2
    const leftH = this.wheels.filter((w) => w.side > 0).reduce((s, w) => s + w.groundY, 0) / Math.max(1, this.axleCount)
    const rightH = this.wheels.filter((w) => w.side < 0).reduce((s, w) => s + w.groundY, 0) / Math.max(1, this.axleCount)
    const pitchTarget = Math.atan2(rearH - frontH, Math.max(0.8, lf + lr)) + clamp(-this.aLong * 0.006, -0.07, 0.07)
    const rollTarget = Math.atan2(leftH - rightH, Math.max(0.8, this.spec.trackM)) + clamp(this.aLat * 0.009, -0.09, 0.09)
    const kPitch = 1 - Math.exp(-dt / 0.085)
    const kRoll = 1 - Math.exp(-dt / 0.075)
    this.pitch += (pitchTarget - this.pitch) * kPitch
    this.roll += (rollTarget - this.roll) * kRoll
    this.pitch = clamp(this.pitch, -0.62, 0.62)
    this.roll = clamp(this.roll, -0.55, 0.55)

    // ---- damage from hard impacts ---------------------------------------
    const impact = Math.abs(this.aLong * this.vx) + Math.abs(this.aLat * this.vy)
    if (impact > 220 && this.speedKmh > 22) {
      this.damagePct = clamp(this.damagePct + (impact - 220) * 0.00035, 0, 100)
    }
    if (this.waterDepthAtBody > 1.1 && this.speedKmh > 30) {
      this.damagePct = clamp(this.damagePct + dt * 1.2, 0, 100)
    }

    // ---- engine stall from damage ---------------------------------------
    if (this.damagePct >= 100 && this.engineOn) this.stopEngine('CATASTROPHIC DAMAGE')
  }

  aeroCdA() {
    const base = this.spec.trophy ? 0.86 : this.spec.trailer ? 1.42 : 1.05
    const snorkel = SNORKEL_OPTIONS.find((s) => s.id === this.snorkelId)
    return base + (snorkel?.drag ?? 0)
  }

  // =========================================================================
  // Trailer (non-holonomic fifth-wheel kinematics)
  // =========================================================================

  integrateTrailer(dt) {
    const tr = this.trailer
    const L = Math.max(2, tr.lengthM - tr.hitchOffsetM)
    const hitchX = this.x - Math.sin(this.heading) * tr.hitchOffsetM
    const hitchZ = this.z - Math.cos(this.heading) * tr.hitchOffsetM

    // ψ = θ_tractor − θ_trailer
    const psi = wrapAngle(this.heading - tr.heading)
    const yawAccel =
      (this.vx / L) * Math.sin(psi) - (tr.hitchOffsetM / L) * this.yawRate * Math.cos(psi)
    tr.yawRate += yawAccel * dt * 1.35
    tr.yawRate *= 1 - Math.min(0.9, 0.12 * dt)
    // physical jackknife stop: the landing gear / cab restricts articulation
    const psiAfter = wrapAngle(this.heading - tr.heading)
    const limitRad = (78 * Math.PI) / 180
    if (Math.abs(psiAfter) > limitRad) {
      tr.heading = wrapAngle(this.heading - Math.sign(psiAfter) * limitRad)
      tr.yawRate *= 0.2
    }
    tr.heading = wrapAngle(tr.heading + tr.yawRate * dt)
    tr.articulationRad = wrapAngle(this.heading - tr.heading)
    tr.x = hitchX - Math.sin(tr.heading) * L
    tr.z = hitchZ - Math.cos(tr.heading) * L
    tr.jackknife = Math.abs(tr.articulationRad) > (70 * Math.PI) / 180
    tr.wheelSpin = (tr.wheelSpin + this.vx * dt * 0.5) % TAU
    tr.psiDeg = tr.articulationRad * RAD2DEG
    // trailer brakes: the trailer's own air line supplements the tractor
    if (this.brake > 0.15) {
      const trailerBrakeN = tr.massKg * G * 0.34 * this.brake * clamp(this.airPrimaryPsi / 95, 0, 1)
      this.vx -= sign(this.vx) * (trailerBrakeN / this.totalMass()) * dt
    }
  }

  syncTrailer() {
    if (!this.trailer.present) return
    const tr = this.trailer
    const L = Math.max(2, tr.lengthM - tr.hitchOffsetM)
    tr.heading = this.heading
    tr.x = this.x - Math.sin(this.heading) * (tr.hitchOffsetM + L)
    tr.z = this.z - Math.cos(this.heading) * (tr.hitchOffsetM + L)
    tr.articulationRad = 0
    tr.yawRate = 0
  }

  hitchTrailer() {
    if (!this.trailer.present) return false
    this.trailer.hitched = true
    this.syncTrailer()
    return true
  }

  unhitchTrailer() {
    if (!this.trailer.present) return false
    this.trailer.hitched = false
    return true
  }

  // =========================================================================
  // Fuel / telemetry
  // =========================================================================

  integrateFuel(dt) {
    if (!this.engineOn) {
      this.fuelBurnLph = 0
      return
    }
    const eng = this.spec.engine
    const idle = eng.displacementL * 0.26 * (eng.cylinders / 6)
    const load = this.throttle * eng.peakPowerKw * 0.4 + this.turboBoostKPa * 0.075
    const awdPenalty = this.awdEnabled ? 1.25 : 1.0
    // heavy rigs burn a lot simply holding rpm; scale idle draw by displacement
    const engineSize = Math.max(0.8, eng.displacementL / 6.5)
    const burn = (idle * engineSize + load) * awdPenalty * (0.75 + 0.25 * saturate(this.engineRpm / eng.redlineRpm))
    this.fuelBurnLph += (burn - this.fuelBurnLph) * (1 - Math.exp(-dt / 0.9))
    this.fuelL = Math.max(0, this.fuelL - (this.fuelBurnLph / 3600) * dt)
    if (this.fuelL <= 0.05 && this.engineOn) this.stopEngine('OUT OF FUEL')
  }

  updateTelemetry() {
    const tel = this._scratch.telemetry
    tel.speedKmh = this.speedKmh
    tel.speedMph = this.speedKmh * 0.621371
    tel.rpm = this.engineRpm
    tel.rpmNorm = saturate((this.engineRpm - this.spec.engine.idleRpm) / Math.max(1, this.spec.engine.redlineRpm - this.spec.engine.idleRpm))
    tel.boostKPa = this.turboBoostKPa
    tel.boostPsi = this.turboBoostKPa / 6.89476
    tel.gear = this.gearLabel()
    tel.gearIndex = this.gear
    tel.range = this.rangeMode
    tel.throttle = this.throttle
    tel.brake = this.brake
    tel.steer = this.steerInput
    tel.airPrimaryPsi = this.airPrimaryPsi
    tel.airSecondaryPsi = this.airSecondaryPsi
    tel.emergencyBrake = this.emergencyBrake
    tel.jake = this.jakeBrake
    tel.awd = this.spec.awdModes[this.awdModeIndex]
    tel.diffLocked = this.diffLocked
    tel.ctisPsi = this.ctisPsi
    tel.fuelL = this.fuelL
    tel.fuelPct = (this.fuelL / this.spec.fuelTankL) * 100
    tel.fuelBurnLph = this.fuelBurnLph
    tel.pitchDeg = this.pitch * (180 / Math.PI)
    tel.rollDeg = this.roll * (180 / Math.PI)
    tel.pitch = this.pitch
    tel.roll = this.roll
    tel.engineOn = this.engineOn
    tel.hydrolocked = this.hydrolocked
    tel.stallReason = this.stallReason
    tel.damagePct = this.damagePct
    tel.odometerKm = this.odometerKm
    tel.articulationDeg = this.trailer.present ? this.trailer.articulationRad * (180 / Math.PI) : 0
    tel.jackknife = this.trailer.present ? this.trailer.jackknife : false
    tel.sinkageMm = this.wheels.length ? Math.max(...this.wheels.map((w) => w.sinkageM)) * 1000 : 0
    // ---- slip aggregation -------------------------------------------------
    // `slipPct` is the *combined slip severity* the driver feels, not the
    // friction-circle utilisation (which reads ~100 % at every normal cruise
    // wheel because the tyre is always near its peak). Longitudinal slip ratio
    // κ is normalised against the 0.30 reference kappa where a dry tyre starts
    // to spin up, and slip angle α against 12° (0.209 rad) where it breaks
    // away laterally; the pair is combined in quadrature and clamped.
    let slipSev = 0
    let kappaSum = 0
    let alphaSum = 0
    let sliding = 0
    const KREF = 0.3
    const AREF = 0.2094
    for (const w of this.wheels) {
      const k = Math.abs(w.slipRatio)
      const a = Math.abs(w.slipAngle)
      kappaSum += k
      alphaSum += a
      const sev = Math.sqrt((k / KREF) ** 2 + (a / AREF) ** 2)
      if (sev > slipSev) slipSev = sev
      if (sev > 0.85) sliding++
    }
    const nWheels = Math.max(1, this.wheels.length)
    // Standstill guard: a parked rig reports 0 %, never a phantom 100 %.
    const moving = Math.abs(this.vx) + Math.abs(this.vy) > 0.35 || this.throttle > 0.05
    tel.slipPct = moving ? clamp(slipSev * 100, 0, 100) : 0
    tel.slipUtilisationPct = this.wheels.length ? clamp(Math.max(...this.wheels.map((w) => w.utilisation)) * 100, 0, 100) : 0
    tel.meanSlipRatio = kappaSum / nWheels
    tel.meanSlipAngleDeg = (alphaSum / nWheels) * (180 / Math.PI)
    tel.slidingWheels = sliding
    tel.tractionState = !moving
      ? 'STATIC'
      : sliding >= Math.ceil(nWheels * 0.6)
        ? 'BREAKAWAY'
        : slipSev > 0.6
          ? 'SLIDING'
          : slipSev > 0.25
            ? 'EDGE'
            : 'GRIP'

    tel.surface = this.lastSurface
    tel.biome = this.lastBiome
    tel.waterDepth = this.waterDepthAtBody ?? 0
    tel.airPressurePct = this.brakePressurePct ?? 1
    tel.torqueNm = this.engineTorqueNm ?? 0
    tel.jakeTorqueNm = this.jakeTorque ?? 0
    tel.wheelTorqueTotal = this.wheelTorqueTotal ?? 0
    tel.stepMs = this.stepMsEma
    tel.winchTensionN = this.winchTensionN
    tel.diffSlip = this.diffSlipN ?? 0
    tel.shiftClunk = this.shiftClunk ?? 0
    if (this.shiftClunk) this.shiftClunk = Math.max(0, this.shiftClunk - 0.08)
    tel.trailer = this.trailer.present
      ? {
          x: this.trailer.x, z: this.trailer.z, heading: this.trailer.heading,
          articulationDeg: (this.trailer.articulationRad * 180) / Math.PI,
          jackknife: this.trailer.jackknife, hitched: this.trailer.hitched,
          lengthM: this.trailer.lengthM, axles: this.trailer.axles, massKg: this.trailer.massKg,
        }
      : null
    this.telemetry = tel

    // status flags for the HUD banner
    const flags = []
    if (this.hydrolocked) flags.push({ id: 'hydrolock', label: 'HYDROLOCK', level: 'danger' })
    if (this.emergencyBrake) flags.push({ id: 'springbrake', label: 'SPRING BRAKES', level: 'danger' })
    if (this.trailer.present && this.trailer.jackknife) flags.push({ id: 'jackknife', label: 'JACKKNIFE', level: 'danger' })
    if (this.damagePct > 60) flags.push({ id: 'damage', label: 'DAMAGE HIGH', level: 'warn' })
    if (this.fuelPct !== undefined && (this.fuelL / this.spec.fuelTankL) * 100 < 18) flags.push({ id: 'fuel', label: 'LOW FUEL', level: 'warn' })
    if (this.waterDepthAtBody > 0.6) flags.push({ id: 'water', label: 'DEEP WATER', level: 'warn' })
    if (!this.engineOn) flags.push({ id: 'engine', label: 'ENGINE OFF', level: 'warn' })
    if (this.wheels.some((w) => w.burnout > 0.4)) flags.push({ id: 'slip', label: 'WHEEL SLIP', level: 'info' })
    this.statusFlags = flags
  }

  /** Wheel transform data for the renderer. */
  wheelTransforms() {
    const out = []
    for (const w of this.wheels) {
      out.push({
        x: w.contactX, y: w.groundY, z: w.contactZ,
        steer: w.steerAngle, spin: w.spinAngle, side: w.side, axle: w.axle,
        radius: w.radiusM ?? this.spec.tires.radiusM,
        load: w.loadN, surface: w.surfaceKey, burnout: w.burnout,
        sinkage: w.sinkageM, slider: w.travelM,
      })
    }
    return out
  }

  /** Compact save payload. */
  serialize() {
    return {
      vehicleId: this.vehicleId, x: this.x, z: this.z, heading: this.heading,
      vx: this.vx, vy: this.vy, fuelL: this.fuelL, damagePct: this.damagePct,
      odometerKm: this.odometerKm, ctisPsi: this.ctisPsi, diffLocked: this.diffLocked,
      awdModeIndex: this.awdModeIndex, compoundId: this.compoundId, paint: this.paint,
      gear: this.gear, rangeMode: this.rangeMode, trailer: this.trailer.present ? { ...this.trailer } : null,
    }
  }

  restore(state) {
    if (!state) return this
    if (state.vehicleId && state.vehicleId !== this.vehicleId) this.setVehicle(state.vehicleId)
    this.x = state.x ?? this.x
    this.z = state.z ?? this.z
    this.heading = state.heading ?? this.heading
    this.vx = state.vx ?? 0
    this.vy = state.vy ?? 0
    this.fuelL = state.fuelL ?? this.fuelL
    this.damagePct = state.damagePct ?? 0
    this.odometerKm = state.odometerKm ?? 0
    this.ctisPsi = state.ctisPsi ?? this.ctisPsi
    this.diffLocked = state.diffLocked ?? false
    this.awdModeIndex = state.awdModeIndex ?? 0
    this.compoundId = state.compoundId ?? this.compoundId
    this.paint = state.paint ?? this.paint
    this.gear = state.gear ?? 1
    this.rangeMode = state.rangeMode ?? 'HIGH'
    if (state.trailer && this.trailer.present) Object.assign(this.trailer, state.trailer)
    this.settleOnGround()
    return this
  }
}

/** Convenience factory used by the Vue layer. */
export function createVehicleEngine(opts) {
  return new VehicleDynamicsEngine(opts)
}

/** Suggested autopilot steering law shared with the AI convoy (pure pursuit). */
export function purePursuitSteer(vehicle, targetX, targetZ, lookaheadM = 14) {
  const fx = Math.sin(vehicle.heading)
  const fz = Math.cos(vehicle.heading)
  const lx = Math.cos(vehicle.heading)
  const lz = -Math.sin(vehicle.heading)
  const dx = targetX - vehicle.x
  const dz = targetZ - vehicle.z
  const localX = dx * fx + dz * fz
  const localY = dx * lx + dz * lz
  if (localX < 0.5) return clamp(localY, -1, 1)
  const curvature = (2 * localY) / Math.max(1, localX * localX + localY * localY) * lookaheadM
  return clamp(curvature, -1, 1)
}

export const clampSteer = (v) => clamp(v, -1, 1)
