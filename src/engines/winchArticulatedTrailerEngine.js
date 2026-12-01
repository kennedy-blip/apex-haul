/**
 * APEX-HAUL: OVERLAND — winch, hydraulic knuckle-boom crane & trailer engine
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * 1. Kelvin-Voigt winch cable with snatch-block mechanical advantage
 * 2. 3-DOF hydraulic knuckle-boom crane + zero-moment-point stability polygon
 * 3. Fifth-wheel / multi-trailer articulation with predictive backing arc
 *
 * Mirrored by rust-overland/src/articulated_chassis.rs.
 */

import { clamp, saturate, lerp, sign, wrapAngle, smoothstep, G, RAD2DEG, TAU } from './mathCore.js'
import { getVehicle } from './vehicleConfigs.js'

export const MAX_WINCH_RANGE_M = 35
export const TREE_BREAK_KN = 42
export const SNATCH_BLOCK_LIMIT = 3

/** Anchor sources the winch can attach to. */
export const ANCHOR_KINDS = Object.freeze({
  tree: { id: 'tree', label: 'Pine Tree', icon: '🌲', maxKn: 42, breakable: true, recoverable: false },
  stump: { id: 'stump', label: 'Stump Anchor', icon: '🪵', maxKn: 68, breakable: true, recoverable: false },
  boulder: { id: 'boulder', label: 'Boulder Anchor', icon: '🪨', maxKn: 240, breakable: false, recoverable: false },
  recoveryTruck: { id: 'recoveryTruck', label: 'AI Recovery Truck', icon: '🚒', maxKn: 320, breakable: false, recoverable: true },
  deadman: { id: 'deadman', label: 'Deadman Ground Anchor', icon: '⚓', maxKn: 180, breakable: false, recoverable: false },
})

/**
 * Find every anchor within `radius` of the rig.
 * @param {any} terrain
 * @param {any} scenery
 * @param {{x:number,z:number}} origin
 * @param {number} radius
 */
export function findNearbyAnchors(terrain, scenery, origin, radius = MAX_WINCH_RANGE_M) {
  const out = []
  const push = (list, kind, extra = () => ({})) => {
    for (const item of list) {
      const dx = item.x - origin.x
      const dz = item.z - origin.z
      const dist = Math.hypot(dx, dz)
      if (dist > radius) continue
      const def = ANCHOR_KINDS[kind]
      out.push({
        id: `${kind}-${item.x.toFixed(0)}-${item.z.toFixed(0)}`,
        kind,
        label: def.label,
        icon: def.icon,
        x: item.x,
        y: item.y ?? terrain.heightAt(item.x, item.z),
        z: item.z,
        distance: dist,
        maxKn: def.maxKn,
        breakable: def.breakable,
        // deadwood trees uproot far earlier than a healthy one
        strengthKn: def.maxKn * (item.healthy === false ? 0.52 : 1) * (0.85 + (item.seed ?? 0.5) * 0.3),
        ...extra(item),
      })
    }
  }
  push(scenery.trees ?? [], 'tree')
  push(scenery.rocks ?? [], 'boulder')
  push((scenery.stumps ?? []).map((s) => ({ ...s, healthy: true })), 'stump')
  out.sort((a, b) => a.distance - b.distance)
  return out.slice(0, 14)
}

/**
 * Winch system: cable reel, tension, snatch blocks and anchor failure.
 */
export class WinchSystem {
  constructor(vehicle) {
    this.vehicle = vehicle
    const spec = vehicle.spec.winch ?? { capacityKn: 120, spoolSpeedMs: 1.2, cableMassKgPerM: 0.8, synthetic: false }
    this.capacityKn = spec.capacityKn
    this.spoolSpeedMs = spec.spoolSpeedMs
    this.cableMassKgPerM = spec.cableMassKgPerM
    this.synthetic = spec.synthetic
    // Kelvin-Voigt cable: synthetic stretches more but stores less energy
    this.stiffnessN = this.synthetic ? 48000 : 118000
    this.dampingN = this.synthetic ? 2600 : 5200
    this.spooledLengthM = 0
    this.deployedLengthM = 0
    this.targetLengthM = 0
    this.tensionN = 0
    this.motorDir = 0 // -1 spool in, +1 release slack
    this.engineAssist = false
    this.attached = null
    this.snatchBlocks = []
    this.anchorUprooted = false
    this.warnings = []
    this.cablePath = []
    this.totalFused = 0
    this.lastReelRate = 0
    this.peakTensionN = 0
  }

  get maxPullN() {
    const assist = this.engineAssist ? 1.35 : 1
    const syntheticBonus = this.synthetic ? 1.08 : 1
    return this.capacityKn * 1000 * assist * syntheticBonus
  }

  /** True mechanical advantage from every snatch block on the line. */
  get mechanicalAdvantage() {
    return 1 + this.snatchBlocks.length * (1 - 0.14 * this.snatchBlocks.length)
  }

  chooseAnchor(anchor) {
    if (!anchor) return false
    if (anchor.distance > MAX_WINCH_RANGE_M) {
      this.warnings = [`Anchor ${anchor.label} is ${anchor.distance.toFixed(1)} m away — the line only reaches ${MAX_WINCH_RANGE_M} m.`]
      return false
    }
    this.attached = { ...anchor }
    this.anchorUprooted = false
    const dx = anchor.x - this.vehicle.x
    const dz = anchor.z - this.vehicle.z
    this.targetLengthM = Math.hypot(dx, dz) * 0.99
    this.deployedLengthM = this.targetLengthM
    this.spooledLengthM = Math.max(0, this.targetLengthM - 2)
    this.warnings = []
    return true
  }

  /** Add a snatch block at a redirect point (max 3). */
  addSnatchBlock(x, z) {
    if (this.snatchBlocks.length >= SNATCH_BLOCK_LIMIT) {
      this.warnings = ['Maximum of 3 snatch blocks on one line.']
      return false
    }
    this.snatchBlocks.push({ x, z, loadN: 0 })
    return true
  }

  clearSnatchBlocks() {
    this.snatchBlocks.length = 0
  }

  release() {
    this.attached = null
    this.snatchBlocks.length = 0
    this.tensionN = 0
    this.motorDir = 0
    this.targetLengthM = 0
    this.deployedLengthM = 0
    this.cablePath = []
  }

  setMotor(dir) {
    this.motorDir = clamp(dir, -1, 1)
  }

  toggleEngineAssist() {
    this.engineAssist = !this.engineAssist
    return this.engineAssist
  }

  /**
   * Advance the cable solver one physics frame.
   * @param {number} dt
   * @param {any} terrain
   */
  update(dt, terrain) {
    const v = this.vehicle
    if (!this.attached) {
      this.tensionN = 0
      v.winchTensionN = 0
      v.winchPull.active = false
      this.cablePath = []
      return
    }
    // Motor spools in (motorDir = -1 shortens the line) / pays slack out.
    const rate = this.motorDir * this.spoolSpeedMs
    this.lastReelRate = rate
    this.targetLengthM = Math.max(1.2, this.targetLengthM + rate * dt)
    // the drum follows the commanded length with a slight lag
    this.deployedLengthM += (this.targetLengthM - this.deployedLengthM) * Math.min(1, dt * 14)

    // Segment the cable through every snatch block.
    const points = [{ x: v.x, z: v.z }]
    for (const b of this.snatchBlocks) points.push({ x: b.x, z: b.z })
    points.push({ x: this.attached.x, z: this.attached.z })
    let totalLen = 0
    for (let i = 0; i < points.length - 1; i++) {
      totalLen += Math.hypot(points[i + 1].x - points[i].x, points[i + 1].z - points[i].z)
    }
    this.cablePath = points.map((p) => ({ ...p, y: terrain.heightAt(p.x, p.z) + 0.4 }))

    const stretch = Math.max(0, totalLen - this.deployedLengthM)
    const stretchRate = (totalLen - this.deployedLengthM - (this.lastStretch ?? 0)) / Math.max(1e-4, dt)
    this.lastStretch = totalLen - this.deployedLengthM

    // Kelvin-Voigt: T = max(0, k(x − L) + c·ẋ)
    let tension = Math.max(0, this.stiffnessN * stretch + this.dampingN * stretchRate)
    tension = Math.min(tension, this.maxPullN)
    this.tensionN = tension
    this.peakTensionN = Math.max(this.peakTensionN, tension)
    v.winchTensionN = tension
    this.totalFused = Math.max(this.totalFused, tension)

    // Per-snatch-block load (equal to line tension × 2cos(θ/2))
    for (const b of this.snatchBlocks) b.loadN = tension * 1.35

    // Anchor failure — deadwood pines uproot above ~42 kN.
    if (this.attached.breakable && tension / 1000 > this.attached.strengthKn) {
      this.anchorUprooted = true
      this.warnings = [
        `${this.attached.label} uprooted at ${(tension / 1000).toFixed(1)} kN (limit ${this.attached.strengthKn.toFixed(1)} kN).`,
      ]
      this.attached = null
      this.tensionN = 0
      v.winchTensionN = 0
      v.winchPull.active = false
      return
    }
    if (tension / 1000 > this.capacityKn * 1.02) {
      this.warnings = [`Line tension ${(tension / 1000).toFixed(0)} kN exceeded the ${this.capacityKn} kN winch rating — cable parted.`]
      this.release()
      return
    }

    // Recovery complete: the rig has winched itself up to the anchor.
    const dxNow = this.attached.x - v.x
    const dzNow = this.attached.z - v.z
    if (Math.hypot(dxNow, dzNow) < 2.6) {
      this.recovered = true
      this.warnings = [`Recovery complete — winched to ${this.attached.label}.`]
      const label = this.attached.label
      this.release()
      this.lastRecovered = label
      return
    }

    if (tension > 30) {
      const dx = this.attached.x - v.x
      const dz = this.attached.z - v.z
      const dist = Math.hypot(dx, dz) || 1
      const mech = this.mechanicalAdvantage
      const assist = this.engineAssist ? 1.4 : 1
      v.winchPull.active = true
      v.winchPull.x = (dx / dist) * tension * mech * assist
      v.winchPull.z = (dz / dist) * tension * mech * assist
      // winching into the ground costs resistance and marks ruts
      if (this.motorDir < 0 && v.rutField) {
        for (const w of v.wheels) v.rutField.carve(w.contactX, w.contactZ, 0.24, 0.02, 0.9)
      }
    } else {
      v.winchPull.active = false
    }
  }

  /** Serialisable snapshot for the HUD + inspector. */
  snapshot() {
    return {
      attached: this.attached,
      tensionN: this.tensionN,
      tensionKn: this.tensionN / 1000,
      capacityKn: this.capacityKn,
      deployedM: this.deployedLengthM,
      stretchPct: this.deployedLengthM > 0 ? clamp(((this.lastStretch ?? 0) / Math.max(1, this.deployedLengthM)) * 100, 0, 100) : 0,
      snatchBlocks: this.snatchBlocks.length,
      mechanicalAdvantage: this.mechanicalAdvantage,
      engineAssist: this.engineAssist,
      motorDir: this.motorDir,
      uprooted: this.anchorUprooted,
      warnings: this.warnings,
      cablePath: this.cablePath,
      utilPct: clamp((this.tensionN / Math.max(1, this.maxPullN)) * 100, 0, 100),
    }
  }
}

/**
 * 3-DOF hydraulic knuckle-boom crane with outriggers and a ZMP tip-over polygon.
 */
export class CraneSystem {
  constructor(vehicle) {
    this.vehicle = vehicle
    this.arm = vehicle.spec.craneArm ?? null
    this.deployed = false
    this.outriggers = [false, false, false, false]
    this.slewRad = 0.6
    this.luffRad = 0.42
    this.jibExtension = 0.35
    this.hoistM = 2.2
    this.heldLoad = null
    this.capacityKg = this.arm?.capacityKg ?? 0
    this.tipRisk = 0
    this.stability = { zmpX: 0, zmpZ: 0, marginM: 1, safe: true }
    this.warnings = []
    this.cycles = 0
    this.lastLoadKg = 0
  }

  get available() {
    return !!this.arm
  }

  deployOutriggers(all = true) {
    if (!this.available) return false
    this.outriggers = all ? [true, true, true, true] : [true, true, false, false]
    this.deployed = true
    return true
  }

  retract() {
    this.outriggers = [false, false, false, false]
    this.deployed = false
    this.heldLoad = null
  }

  setSlew(rad) {
    if (!this.available) return
    const rate = (this.arm.slewRateDegS * Math.PI) / 180
    this.slewRad = clamp(rad, -Math.PI * 0.98, Math.PI * 0.98)
    void rate
  }

  jogSlew(deltaDeg) {
    if (!this.available) return
    this.slewRad = wrapAngle(this.slewRad + (deltaDeg * Math.PI) / 180)
  }

  jogLuff(deltaDeg) {
    if (!this.available) return
    this.luffRad = clamp(this.luffRad + (deltaDeg * Math.PI) / 180, -0.25, 1.25)
  }

  jogJib(delta) {
    if (!this.available) return
    this.jibExtension = clamp(this.jibExtension + delta, 0, 1)
  }

  jogHoist(delta) {
    if (!this.available) return
    this.hoistM = clamp(this.hoistM + delta, 0.3, this.arm.reachM)
  }

  /** Grab / release whatever cargo is under the hook. */
  toggleGrab(cargoKg = 2600, label = 'Steel Bridge Truss') {
    if (!this.available) return false
    if (this.heldLoad) {
      this.heldLoad = null
      this.cycles++
      return false
    }
    this.heldLoad = { kg: cargoKg, label }
    this.lastLoadKg = cargoKg
    return true
  }

  /** Current reach from the slew pivot (m). */
  get reachM() {
    if (!this.arm) return 0
    const main = this.arm.mainBoomM * Math.cos(this.luffRad)
    const jib = this.arm.jibM * (0.35 + this.jibExtension * 0.65)
    return main + jib
  }

  get hookHeightM() {
    if (!this.arm) return 0
    return (
      this.arm.mainBoomM * Math.sin(this.luffRad) +
      this.arm.jibM * (0.35 + this.jibExtension * 0.65) * 0.55 +
      1.2 -
      this.hoistM
    )
  }

  /**
   * Zero-moment-point solve. Loads: truck mass, boom mass, held load.
   * Returns the CoG in body frame plus the support polygon margin.
   */
  solveStability() {
    const v = this.vehicle
    const spec = v.spec
    if (!this.arm) {
      this.stability = { zmpX: 0, zmpZ: 0, marginM: 9, safe: true }
      this.tipRisk = 0
      return this.stability
    }
    const boomMass = 1450
    const loadMass = this.heldLoad?.kg ?? 0
    const boomReach = this.reachM * 0.55
    const loadReach = this.reachM
    const sinS = Math.sin(this.slewRad)
    const cosS = Math.cos(this.slewRad)
    const truckMass = spec.massKg
    const totalMass = truckMass + boomMass + loadMass
    const cx =
      (truckMass * 0 + boomMass * sinS * boomReach + loadMass * sinS * loadReach) / Math.max(1, totalMass)
    const cz =
      (truckMass * 0 + boomMass * cosS * boomReach + loadMass * cosS * loadReach) / Math.max(1, totalMass)

    // Support polygon: tyre contact patches + deployed outriggers.
    const tireX = spec.trackM * 0.52
    const frontZ = -spec.wheelbaseM * 0.5
    const rearZ = spec.wheelbaseM * 0.5 + 1.2
    let minX = -tireX
    let maxX = tireX
    let minZ = frontZ
    let maxZ = rearZ
    if (this.deployed) {
      const spread = Math.max(tireX, spec.bodyWidthM * 0.78) + 0.35
      const reach = Math.max(Math.abs(frontZ), Math.abs(rearZ)) + 0.6
      const active = this.outriggers.filter(Boolean).length
      if (active >= 4) {
        minX = -spread; maxX = spread; minZ = -reach; maxZ = reach
      } else if (active === 2) {
        // only rear jacks: front axle still carries the polygon
        minX = -spread; maxX = spread; minZ = frontZ; maxZ = reach
      }
    }
    const marginX = Math.min(Math.abs(cx - minX), Math.abs(maxX - cx))
    const marginZ = Math.min(Math.abs(cz - minZ), Math.abs(maxZ - cz))
    const margin = Math.min(marginX, marginZ)
    // Capacity is a moment balance: M_outrigger / M_load
    const leverLoad = Math.max(0.5, this.reachM)
    const tippingLoadN = (totalMass * G * marginX) / leverLoad
    const cap = this.capacityKg * G
    const loadN = loadMass * G
    const ratio = loadN > 0 ? loadN / Math.max(1, Math.min(cap, tippingLoadN)) : 0
    this.tipRisk = clamp(ratio, 0, 1.4)
    const safe = ratio < 0.86 && Math.abs(cx) < spec.trackM * 0.72
    const warnings = []
    if (this.outriggers.filter(Boolean).length < 4 && loadMass > this.capacityKg * 0.55) {
      warnings.push('Deploy all four outriggers before lifting near capacity.')
    }
    if (ratio > 0.86) warnings.push(`Load ${this.tipRisk.toFixed(0)}% of the tipping moment — boom down or slew inboard.`)
    if (!safe) warnings.push('ZMP is outside the support polygon: TIP-OVER IMMINENT.')
    if (this.hoistM > this.arm.reachM * 0.92) warnings.push('Hoist at the block end-stop.')
    this.warnings = warnings
    this.stability = { zmpX: cx, zmpZ: cz, marginM: margin, safe, ratio, tippingLoadKg: tippingLoadN / G }
    return this.stability
  }

  update(dt) {
    if (!this.available) return
    this.solveStability()
    // A held load this side of the tipping moment drags the rig over.
    if (this.tipRisk > 1) {
      const v = this.vehicle
      v.roll += sign(Math.sin(this.slewRad)) * 0.006 * Math.min(2, this.tipRisk)
      v.roll = clamp(v.roll, -0.5, 0.5)
      v.damagePct = clamp(v.damagePct + dt * 8 * (this.tipRisk - 1), 0, 100)
    }
    if (this.heldLoad) {
      // swing damping on the hook
      this.slewRad += Math.sin(this.slewRad * 2 + performance.now() * 0.0011) * 0.0004
    }
  }

  snapshot() {
    return {
      available: this.available,
      deployed: this.deployed,
      outriggers: [...this.outriggers],
      slewDeg: (this.slewRad / Math.PI) * 180,
      luffDeg: (this.luffRad / Math.PI) * 180,
      jibPct: this.jibExtension * 100,
      hoistM: this.hoistM,
      reachM: this.reachM,
      hookHeightM: this.hookHeightM,
      heldLoad: this.heldLoad,
      capacityKg: this.capacityKg,
      tipRiskPct: this.tipRisk * 100,
      stability: this.stability,
      warnings: this.warnings,
      cycles: this.cycles,
    }
  }
}

/**
 * Fifth-wheel trailer kinematics + predictive backing arc.
 */
export class TrailerKinematics {
  constructor(vehicle) {
    this.vehicle = vehicle
  }

  get available() {
    return !!this.vehicle.trailer.present
  }

  /** Predicted path of the trailer's rear axle if the current steer holds. */
  predictBackingArc(steps = 14, stepM = 1.3) {
    const v = this.vehicle
    if (!v.trailer.present) return []
    const tr = v.trailer
    const L = Math.max(2, tr.lengthM - tr.hitchOffsetM)
    let heading = tr.heading
    let x = tr.x
    let z = tr.z
    let psi = wrapAngle(v.heading - tr.heading)
    const pts = []
    for (let i = 0; i < steps; i++) {
      const yawAccel = (v.vx / L) * Math.sin(psi) - (tr.hitchOffsetM / L) * v.yawRate * Math.cos(psi)
      heading = wrapAngle(heading + yawAccel * 0.18)
      x += Math.sin(heading) * stepM * sign(v.vx || 1)
      z += Math.cos(heading) * stepM * sign(v.vx || 1)
      psi = wrapAngle(v.heading - heading)
      pts.push({ x, z, psi })
    }
    return pts
  }

  /** Where the hitch should be to hook up (for the top-down cam highlight). */
  hitchTarget() {
    // Kingpin sits ahead of the trailer body along its own heading.
    const v = this.vehicle
    if (!v.trailer.present) return null
    return {
      x: v.trailer.x + Math.sin(v.trailer.heading) * (v.trailer.lengthM - v.trailer.hitchOffsetM),
      z: v.trailer.z + Math.cos(v.trailer.heading) * (v.trailer.lengthM - v.trailer.hitchOffsetM),
    }
  }

  /** Tractor-side fifth-wheel plate position. */
  tractorHitchPoint() {
    const v = this.vehicle
    const off = v.trailer.present ? v.trailer.hitchOffsetM : 3
    return { x: v.x - Math.sin(v.heading) * off, z: v.z - Math.cos(v.heading) * off }
  }

  tryHitch(distanceTolerance = 2.6) {
    const v = this.vehicle
    if (!v.trailer.present || v.trailer.hitched) return { ok: v.trailer.hitched, reason: 'already hitched' }
    const t = this.hitchTarget()
    const p = this.tractorHitchPoint()
    const dx = t.x - p.x
    const dz = t.z - p.z
    const dist = Math.hypot(dx, dz)
    // alignment compares hull headings, not the reverse approach vector
    const angleErr = Math.abs(wrapAngle(v.heading - v.trailer.heading))
    if (dist < distanceTolerance && angleErr < 0.62) {
      v.hitchTrailer()
      return { ok: true, reason: 'fifth wheel locked' }
    }
    return {
      ok: false,
      reason:
        dist > distanceTolerance
          ? `back up ${(dist - distanceTolerance).toFixed(1)} m more`
          : `straighten the rig by ${((angleErr * RAD2DEG)).toFixed(0)}°`,
      distance: dist,
      angleErr,
    }
  }

  /** Jackknife severity 0..1 for the alarm + HUD gauge. */
  get jackknife() {
    const v = this.vehicle
    if (!v.trailer.present) return 0
    return saturate(Math.abs(v.trailer.articulationRad) / ((72 * Math.PI) / 180))
  }
}

/**
 * Combined recovery / crane / hitch controller used by WinchCraneCargoDeck.vue.
 */
export class RecoveryController {
  constructor(vehicle, terrain, scenery) {
    this.vehicle = vehicle
    this.terrain = terrain
    this.scenery = scenery
    this.winch = new WinchSystem(vehicle)
    this.crane = new CraneSystem(vehicle)
    this.trailer = new TrailerKinematics(vehicle)
    this.anchors = []
    this.selectedAnchor = null
    this.scanTimer = 0
    this.recoveryScore = 0
  }

  scanAnchors(force = false) {
    this.scanTimer -= 1
    if (!force && this.scanTimer > 0) return this.anchors
    this.scanTimer = 30
    this.anchors = findNearbyAnchors(this.terrain, this.scenery, { x: this.vehicle.x, z: this.vehicle.z })
    return this.anchors
  }

  attach(anchorId) {
    const anchor = this.anchors.find((a) => a.id === anchorId)
    if (!anchor) return false
    const ok = this.winch.chooseAnchor(anchor)
    if (ok) this.selectedAnchor = anchor
    return ok
  }

  update(dt) {
    this.winch.update(dt, this.terrain)
    this.crane.update(dt)
    if (this.winch.attached && !this.winch.anchorUprooted) {
      this.recoveryScore = clamp(this.recoveryScore + (this.winch.tensionN / 1000) * dt * 0.4, 0, 100)
    }
  }

  snapshot() {
    return {
      winch: this.winch.snapshot(),
      crane: this.crane.snapshot(),
      anchors: this.anchors.map((a) => ({
        id: a.id, kind: a.kind, label: a.label, icon: a.icon,
        x: a.x, y: a.y, z: a.z, distance: a.distance, strengthKn: a.strengthKn,
      })),
      selectedAnchor: this.selectedAnchor,
      articulationDeg: this.vehicle.trailer.present ? this.vehicle.trailer.articulationRad * RAD2DEG : 0,
      jackknife: this.trailer.jackknife,
      backingArc: this.trailer.predictBackingArc(10, 1.4),
      recoveryScore: this.recoveryScore,
    }
  }
}

export function createRecoveryController(vehicle, terrain, scenery) {
  return new RecoveryController(vehicle, terrain, scenery)
}
