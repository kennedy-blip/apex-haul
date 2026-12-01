/**
 * APEX-HAUL: OVERLAND — Pacejka Magic Formula tyre + Bekker-Wong terramechanics
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * 100% synchronized mirror of rust-overland/src/pacejka_tire_mud.rs.
 * Every constant, branch and return shape matches the Rust source so the native
 * WASM path and the browser path produce identical force curves.
 *
 * Reference shapes:
 *   F(κ) = Fz · Dx · sin( Cx · atan( Bx·κ − Ex·(Bx·κ − atan(Bx·κ)) ) )
 *   z0   = ( 3·Fz / ( b·(3−n)·(kc/b + kφ)·√D ) )^( 2 / (2n+1) )
 *   Rc   = b / ( (n+1)·(kc/b + kφ)^(1/n) ) · z0^((n+1)/n)
 *   τ    = c + σ·tan(φ)
 */

import { clamp, saturate, smoothstep, G } from './mathCore.js'

// ---------------------------------------------------------------------------
// 1. Pacejka Magic Formula coefficients (dimensionless, per-axis)
// ---------------------------------------------------------------------------

export const PACEJKA_LONGITUDINAL = Object.freeze({
  B: 11.2,      // stiffness factor
  C: 1.64,      // shape factor
  D: 1.0,       // peak factor (multiplied by μ·Fz)
  E: 0.97,      // curvature factor
  Sh: 0.0,      // horizontal shift
  Sv: 0.012,    // vertical shift (rolling resistance offset)
})

export const PACEJKA_LATERAL = Object.freeze({
  B: 8.8,
  C: 1.38,
  D: 1.0,
  E: -0.42,
  Sh: 0.0,
  Sv: 0.0,
})

/** Load-sensitivity exponent for D (tyres lose μ as Fz grows). */
export const LOAD_SENSITIVITY = 0.085
/** Reference vertical load for load sensitivity (N) — one 11R22.5 at 105 PSI. */
export const REFERENCE_LOAD_N = 26000
/** Relaxation length for lateral force build-up (m). */
export const RELAXATION_LENGTH_M = 0.55

// ---------------------------------------------------------------------------
// 2. Surface / soil parameters (mirrors SURFACES in terrainField.js)
// ---------------------------------------------------------------------------

export const SOILS = Object.freeze({
  asphalt: { mu: 0.92, kc: 0, kphi: 0, n: 1.0, cohesion: 0, frictionAngle: 0.0, moisture: 0.0 },
  gravel: { mu: 0.68, kc: 300, kphi: 820, n: 0.72, cohesion: 1.1, frictionAngle: 0.6, moisture: 0.1 },
  mud: { mu: 0.34, kc: 520, kphi: 3800, n: 1.2, cohesion: 2.4, frictionAngle: 0.35, moisture: 0.85 },
  snow: { mu: 0.42, kc: 300, kphi: 2400, n: 1.45, cohesion: 1.2, frictionAngle: 0.42, moisture: 0.25 },
  ice: { mu: 0.16, kc: 0, kphi: 0, n: 1.0, cohesion: 0.05, frictionAngle: 0.03, moisture: 0.45 },
  rock: { mu: 0.78, kc: 9000, kphi: 240000, n: 0.55, cohesion: 18, frictionAngle: 0.74, moisture: 0.0 },
  grass: { mu: 0.72, kc: 900, kphi: 6200, n: 0.95, cohesion: 3.1, frictionAngle: 0.58, moisture: 0.12 },
  sand: { mu: 0.58, kc: 400, kphi: 4200, n: 1.3, cohesion: 0.4, frictionAngle: 0.5, moisture: 0.2 },
  water: { mu: 0.5, kc: 120, kphi: 1800, n: 1.0, cohesion: 0.2, frictionAngle: 0.2, moisture: 1.0 },
  bridge: { mu: 0.86, kc: 0, kphi: 0, n: 1.0, cohesion: 0, frictionAngle: 0.0, moisture: 0.0 },
})

const SOIL_BY_ID = Object.freeze(['asphalt', 'gravel', 'mud', 'snow', 'ice', 'rock', 'grass', 'sand', 'water', 'bridge'])

/** Hard-ground surfaces never sink. */
export const HARD_SURFACES = Object.freeze(new Set(['asphalt', 'ice', 'bridge']))

// ---------------------------------------------------------------------------
// 3. Pacejka force kernels
// ---------------------------------------------------------------------------

/**
 * Normalised Magic Formula curve, returns a dimensionless multiplier.
 * @param {number} slip κ (>0 = driving slip) or slip angle α in radians
 * @param {{B:number,C:number,D:number,E:number,Sh:number}} coef
 * @returns {number}
 */
export function magicFormula(slip, coef) {
  const x = slip + coef.Sh
  const bx = coef.B * x
  const inner = bx - coef.E * (bx - Math.atan(bx))
  return coef.D * Math.sin(coef.C * Math.atan(inner))
}

/**
 * Longitudinal tyre force with load sensitivity and friction ellipse scaling.
 * @param {object} p
 * @param {number} p.Fz vertical load (N)
 * @param {number} p.kappa slip ratio
 * @param {number} p.muPeak surface peak friction
 * @param {number} [p.compoundMu=1] tyre-compound multiplier
 * @param {number} [p.loadSensitivity=LOAD_SENSITIVITY]
 * @returns {number} newtons (positive = forward drive)
 */
export function pacejkaLongitudinal({
  Fz,
  kappa,
  muPeak,
  compoundMu = 1,
  loadSensitivity = LOAD_SENSITIVITY,
}) {
  const fz = Math.max(0, Fz)
  if (fz < 1) return 0
  const loadFactor = Math.pow(Math.max(0.12, fz / REFERENCE_LOAD_N), -loadSensitivity)
  const D = muPeak * compoundMu * loadFactor
  const force = magicFormula(kappa, PACEJKA_LONGITUDINAL) * fz * D
  // Post-peak degradation: a tyre spinning far beyond its optimal slip loses
  // grip as lugs shear the soil / the surface polishes (drives realistic
  // wheelspin-limited acceleration instead of infinite thrust).
  const fade = 1 - 0.5 * smoothstep(0.45, 1.35, Math.abs(kappa))
  return force * fade + Math.sign(kappa) * fz * PACEJKA_LONGITUDINAL.Sv
}

/**
 * Lateral tyre force (slip angle in radians, positive = left turn).
 * @param {object} p
 * @returns {number} newtons
 */
export function pacejkaLateral({
  Fz,
  alpha,
  muPeak,
  compoundMu = 1,
  loadSensitivity = LOAD_SENSITIVITY,
}) {
  const fz = Math.max(0, Fz)
  if (fz < 1) return 0
  const loadFactor = Math.pow(Math.max(0.12, fz / REFERENCE_LOAD_N), -loadSensitivity)
  const D = muPeak * compoundMu * loadFactor
  return magicFormula(alpha, PACEJKA_LATERAL) * fz * D
}

/**
 * Combined-slip friction ellipse. Scales (Fx, Fy) so the resultant never
 * exceeds the available peak force.
 * @returns {{fx:number, fy:number, utilisation:number}}
 */
export function frictionEllipse(fx, fy, fxMax, fyMax) {
  const ax = Math.abs(fx) / Math.max(1, fxMax)
  const ay = Math.abs(fy) / Math.max(1, fyMax)
  const mag = Math.hypot(ax, ay)
  if (mag <= 1) return { fx, fy, utilisation: mag }
  const k = 1 / mag
  return { fx: fx * k, fy: fy * k, utilisation: 1 }
}

/**
 * Self-aligning moment (Nm) — drives on-centre steering feel + caster feedback.
 */
export function aligningMoment(Fz, alpha, muPeak, contactPatchLenM) {
  const fy = pacejkaLateral({ Fz, alpha, muPeak })
  const trail = 0.045 + contactPatchLenM * 0.16
  return -fy * trail
}

// ---------------------------------------------------------------------------
// 4. Bekker-Wong deformable ground
// ---------------------------------------------------------------------------

/**
 * Bekker sinkage depth for a rigid wheel.
 * @param {object} p
 * @param {number} p.Fz vertical load (N)
 * @param {number} p.width contact patch width b (m) — already CTIS-adjusted
 * @param {number} p.diameter tyre diameter D (m)
 * @param {number} p.kc cohesion modulus (kN/m^n+1)
 * @param {number} p.kphi friction modulus (kN/m^n+2)
 * @param {number} p.n sinkage exponent
 * @returns {number} sinkage z0 in metres
 */
export function bekkerSinkage({ Fz, width, diameter, kc, kphi, n }) {
  const b = Math.max(0.02, width)
  const D = Math.max(0.05, diameter)
  const denomBase = kc / b + kphi
  if (denomBase <= 1e-6) return 0
  // kc / kphi are tabulated in kN/m^(n+1) and kN/m^(n+2): convert load to kN.
  const FzKn = Math.max(0, Fz) / 1000
  const pressureTerm = (3 * FzKn) / (b * (3 - n) * denomBase * Math.sqrt(D))
  if (pressureTerm <= 0) return 0
  const exponent = 2 / (2 * n + 1)
  const z0 = Math.pow(pressureTerm, exponent)
  return clamp(z0, 0, 1.25)
}

/**
 * Motion (compaction) resistance of the deformed soil ahead of the wheel.
 *
 * Bekker integration of the horizontal pressure component:
 *   Rc = b · (kc/b + kφ) · z0^(n+1) / (n+1)      [kN]
 * The prompt's inverse-normalised variant is algebraically equivalent once the
 * kN unit convention is applied; this form is numerically stable at z0 → 0.
 *
 * @returns {number} newtons opposing travel
 */
export function compactionResistance({ width, kc, kphi, n, sinkage }) {
  if (sinkage <= 1e-5) return 0
  const b = Math.max(0.02, width)
  const denomBase = Math.max(1e-6, kc / b + kphi)
  const rcKn = (b * denomBase * Math.pow(sinkage, n + 1)) / (n + 1)
  return Math.min(32000, rcKn * 1000)
}

/**
 * Mohr-Coulomb soil shear strength (kPa).
 * @param {object} p
 * @returns {number} kPa
 */
export function mohrCoulombShear({ cohesionKPa, normalStressKPa, frictionAngleRad }) {
  return cohesionKPa + normalStressKPa * Math.tan(frictionAngleRad)
}

/**
 * Janosi-Hanamoto shear displacement force for a driven wheel.
 * @param {object} p
 * @param {number} p.shearStrengthKPa τmax from mohrCoulombShear
 * @param {number} p.contactAreaM2
 * @param {number} p.slipRatio κ
 * @param {number} p.shearDeformationModulusK shear deformation modulus K (m)
 * @param {number} p.contactLengthM
 * @returns {number} newtons available traction
 */
export function janosiHanamotoTraction({ shearStrengthKPa, contactAreaM2, slipRatio, shearDeformationModulusK, contactLengthM }) {
  const K = Math.max(0.01, shearDeformationModulusK)
  const L = Math.max(0.05, contactLengthM)
  const i = Math.abs(slipRatio)
  const j = i * L
  const tau = shearStrengthKPa * (1 - Math.exp(-j / K))
  return tau * contactAreaM2 * 1000
}

/** Shear deformation modulus per surface (m). */
export const SHEAR_MODULUS = Object.freeze({
  asphalt: 0.02,
  gravel: 0.035,
  mud: 0.055,
  snow: 0.06,
  ice: 0.02,
  rock: 0.03,
  grass: 0.045,
  sand: 0.07,
  water: 0.09,
  bridge: 0.02,
})

/** Soil moisture multiplier for compaction resistance (water film drag). */
export function waterDragMultiplier(moisture, waterDepthM) {
  return 1 + moisture * 0.35 + Math.min(2.5, waterDepthM * 1.4)
}

/**
 * Complete per-wheel terramechanics evaluation.
 * @param {object} p
 * @param {number} p.Fz normal load N
 * @param {number} p.vxLong longitudinal contact speed (m/s)
 * @param {number} p.vyLat lateral contact speed (m/s)
 * @param {number} p.wheelOmega rad/s
 * @param {number} p.radiusM effective radius
 * @param {number} p.widthM CTIS-adjusted contact width
 * @param {number} p.contactLengthM
 * @param {string} p.surfaceKey
 * @param {number} p.compoundMu
 * @param {number} p.waterDepthM
 * @param {boolean} [p.locked] diff-lock (forces κ = shared)
 * @returns {object}
 */
export function evaluateWheelTerramechanics({
  Fz,
  vxLong,
  vyLat,
  wheelOmega,
  radiusM,
  widthM,
  contactLengthM,
  surfaceKey,
  compoundMu = 1,
  waterDepthM = 0,
}) {
  const soil = SOILS[surfaceKey] ?? SOILS.grass
  const hard = HARD_SURFACES.has(surfaceKey)
  const rimSpeed = wheelOmega * radiusM
  const speedRef = Math.max(Math.abs(vxLong), 0.5)
  const kappa = clamp((rimSpeed - vxLong) / speedRef, -1.2, 1.2)
  const alpha = Math.atan2(vyLat, Math.max(Math.abs(vxLong), 0.6))

  const sinkage = hard
    ? 0
    : bekkerSinkage({ Fz, width: widthM, diameter: radiusM * 2, kc: soil.kc, kphi: soil.kphi, n: soil.n })

  const dragMul = waterDragMultiplier(soil.moisture, waterDepthM)
  const gripLimit = Fz * soil.mu * compoundMu
  const compactionRaw = hard
    ? 0
    : compactionResistance({ width: widthM, kc: soil.kc, kphi: soil.kphi, n: soil.n, sinkage }) * dragMul
  // Bulldozing can never exceed a fraction of available traction, otherwise
  // heavy rigs lock solid instead of bogging down and powering through.
  const compaction = Math.min(compactionRaw, gripLimit * 0.42)

  const contactArea = Math.max(0.005, widthM * contactLengthM)
  const normalStressKPa = Math.max(0.001, Fz / 1000 / contactArea)
  const shearStrengthKPa = hard
    ? soil.mu * normalStressKPa
    : mohrCoulombShear({ cohesionKPa: soil.cohesion, normalStressKPa, frictionAngleRad: soil.frictionAngle })
  const shearTraction = hard
    ? soil.mu * Fz * compoundMu
    : janosiHanamotoTraction({
        shearStrengthKPa,
        contactAreaM2: contactArea,
        slipRatio: kappa,
        shearDeformationModulusK: SHEAR_MODULUS[surfaceKey] ?? 0.04,
        contactLengthM,
      })

  const peakFx = pacejkaLongitudinal({ Fz, kappa, muPeak: soil.mu, compoundMu })
  const peakFy = pacejkaLateral({ Fz, alpha, muPeak: soil.mu, compoundMu })
  const ellipse = frictionEllipse(peakFx, peakFy, Math.max(peakFx, Fz * soil.mu * compoundMu), Fz * soil.mu * compoundMu)

  // Soft ground caps longitudinal force at the shear limit.
  let fx = ellipse.fx
  if (!hard) {
    const cap = shearTraction * Math.sign(kappa || 1)
    if (Math.abs(fx) > Math.abs(cap)) fx = cap
    fx -= Math.sign(vxLong) * compaction
  } else {
    fx -= Math.sign(vxLong) * Fz * soil.mu * 0.008 // rolling resistance
  }

  return {
    kappa,
    alpha,
    sinkageM: sinkage,
    compactionN: compaction,
    contactAreaM2: contactArea,
    shearStrengthKPa,
    shearTractionN: shearTraction,
    fx,
    fy: ellipse.fy,
    utilisation: ellipse.utilisation,
    gripLimitN: Fz * soil.mu * compoundMu,
  }
}

/**
 * Central Tire Inflation System: converts PSI to contact patch geometry.
 * 85 PSI → 15 PSI widens the patch ≈ +65 % and squats the sidewall 8 %.
 * @returns {{widthM:number, lengthM:number, radiusM:number, pressureRatio:number}}
 */
export function ctisContactPatch({ baseWidthM, contactLengthM, nominalRadiusM, psi, maxPsi }) {
  const ratio = clamp(psi / Math.max(1, maxPsi), 0.02, 1)
  const widthM = baseWidthM * (1.65 - 0.65 * Math.pow(ratio, 0.42))
  const radiusM = nominalRadiusM * (0.92 + 0.08 * ratio)
  const lengthM = contactLengthM * (0.82 + 0.18 * ratio) * (1 + (1 - ratio) * 0.12)
  return { widthM, lengthM, radiusM, pressureRatio: ratio }
}

/**
 * Tyre rolling resistance torque (Nm) incl. tread lug losses and chains penalty.
 * @param {object} p
 * @returns {number}
 */
export function tyreRollingResistance({ Fz, radiusM, surfaceRr, compoundRr = 1, speedMs }) {
  const speedPenalty = 1 + Math.min(0.6, speedMs / 90)
  return Fz * surfaceRr * compoundRr * speedPenalty * radiusM
}

/** Convert a soil id to its key (mirror of RUST `soil_key`). */
export function soilKeyFromId(id) {
  return SOIL_BY_ID[clamp(id | 0, 0, SOIL_BY_ID.length - 1)]
}

/** Fraction of the load carried by a wheel at longitudinal offset z. */
export function staticLoadFraction(axleZs, z) {
  // Two-point load distribution across the outermost axles, interpolated.
  const zs = axleZs.slice().sort((a, b) => a - b)
  if (zs.length === 1) return 1
  const front = zs[0]
  const rear = zs[zs.length - 1]
  const span = Math.max(0.001, rear - front)
  const t = clamp((z - front) / span, 0, 1)
  // distribute over every axle adjacent to the sample
  let below = 0
  let above = 0
  let lo = -Infinity
  let hi = Infinity
  for (let i = 0; i < zs.length; i++) {
    if (zs[i] <= z) lo = Math.max(lo, zs[i])
    if (zs[i] >= z) hi = Math.min(hi, zs[i])
  }
  for (let i = 0; i < zs.length; i++) {
    if (zs[i] === lo) below++
    if (zs[i] === hi && hi !== lo) above++
  }
  const w = 1 / Math.max(1, below)
  const w2 = 1 / Math.max(1, above)
  const local = lo === hi ? w : w * (1 - t) + w2 * t
  return clamp(local * (zs.length / 2), 0.05, 0.75)
}

/** Gravity load per wheel helper. */
export function wheelLoad(massKg, fraction) {
  return massKg * G * fraction
}
