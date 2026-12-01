/**
 * APEX-HAUL: OVERLAND — vehicle specification library
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * All figures are engineering-plausible SI values used directly by the runtime
 * vehicle solver (Pacejka tire model + Bekker-Wong terramechanics) and mirrored
 * 1:1 by rust-overland/src/*.rs for the native/WASM path.
 */

/** @typedef {'scout'|'logger'|'hauler'|'wheeler'|'dakar'} VehicleId */

export const TIRE_COMPOUNDS = Object.freeze({
  highway: {
    id: 'highway',
    label: 'Highway Ribbed 11R22.5',
    mu: 1.0,
    rollingResistance: 0.008,
    widthFactor: 1.0,
    lugDepth: 0.012,
    wearPerKm: 0.4,
    blurb: 'Low rolling resistance, excellent asphalt grip, punishes you in deep mud.',
  },
  allterrain: {
    id: 'allterrain',
    label: 'All-Terrain A/T 3-Ply',
    mu: 0.94,
    rollingResistance: 0.019,
    widthFactor: 1.08,
    lugDepth: 0.026,
    wearPerKm: 0.9,
    blurb: 'Balanced expedition compound. The default fleet choice.',
  },
  swamper: {
    id: 'swamper',
    label: 'Deep-Lug Mud Swamper 44"',
    mu: 0.86,
    rollingResistance: 0.041,
    widthFactor: 1.24,
    lugDepth: 0.061,
    wearPerKm: 2.4,
    blurb: 'Huge self-cleaning lugs. +42% Mohr-Coulomb shear in mud, howls on tarmac.',
  },
  chains: {
    id: 'chains',
    label: 'Studded Ice Chains',
    mu: 1.12,
    rollingResistance: 0.026,
    widthFactor: 1.02,
    lugDepth: 0.038,
    wearPerKm: 3.6,
    blurb: 'Carbide studs bite ice. Rough ride above 40 km/h.',
  },
})

export const TIRE_COMPOUND_LIST = Object.freeze(Object.values(TIRE_COMPOUNDS))

export const PAINT_SCHEMES = Object.freeze([
  { id: 'obsidian', label: 'Obsidian Graphite', body: [0.055, 0.07, 0.098], accent: [0.96, 0.62, 0.04], stripe: [0.0, 0.94, 1.0] },
  { id: 'rescue', label: 'Rescue Signal Orange', body: [0.94, 0.35, 0.05], accent: [0.06, 0.07, 0.09], stripe: [0.98, 0.98, 0.95] },
  { id: 'arctic', label: 'Arctic Camo White', body: [0.88, 0.91, 0.94], accent: [0.13, 0.19, 0.31], stripe: [0.0, 0.85, 0.92] },
  { id: 'forest', label: 'Timberland Olive', body: [0.16, 0.27, 0.17], accent: [0.85, 0.72, 0.19], stripe: [0.36, 0.4, 0.28] },
  { id: 'dakar', label: 'Dakar Rally Red', body: [0.78, 0.06, 0.09], accent: [0.06, 0.06, 0.07], stripe: [0.99, 0.8, 0.02] },
  { id: 'cyan', label: 'Haulage Cyan', body: [0.03, 0.32, 0.4], accent: [0.98, 0.72, 0.16], stripe: [0.0, 0.94, 1.0] },
])

export const SNORKEL_OPTIONS = Object.freeze([
  { id: 'none', label: 'Stock Intake', intakeHeight: 1.05, massKg: 0, drag: 0 },
  { id: 'low', label: 'Low-Mount Raised Intake', intakeHeight: 1.55, massKg: 14, drag: 0.012 },
  { id: 'roof', label: 'Raised Roof Snorkel', intakeHeight: 2.42, massKg: 38, drag: 0.041 },
  { id: 'safari', label: 'Safari Max Snorkel + Pre-Cleaner', intakeHeight: 2.96, massKg: 52, drag: 0.058 },
])

/**
 * Build a normalized axle descriptor.
 * `z` is the longitudinal offset from the vehicle centre of gravity in metres
 * (negative = forward, positive = rearward).
 */
function axle(label, z, track, opts = {}) {
  return Object.freeze({
    label,
    z,
    track,
    steer: opts.steer ?? 0,
    driven: opts.driven ?? false,
    dual: opts.dual ?? false,
    liftable: opts.liftable ?? false,
    springRateKn: opts.springRateKn ?? 320,
    dampingKns: opts.dampingKns ?? 28,
    travelMm: opts.travelMm ?? 220,
  })
}

/**
 * @type {Record<string, any>}
 */
export const VEHICLES = Object.freeze({
  kodiak: {
    id: 'kodiak',
    name: 'Kodiak 4x4 Scout',
    shortName: 'Kodiak',
    className: 'Rock-Crawler Recon',
    icon: '🐻‍❄️',
    tagline: 'Coil-sprung rock crawler with a roof snorkel and a self-recovering battery winch.',
    massKg: 2380,
    cgHeightM: 0.72,
    wheelbaseM: 2.74,
    trackM: 1.66,
    bodyLengthM: 4.34,
    bodyWidthM: 1.94,
    bodyHeightM: 2.06,
    cabStyle: 'scout',
    roofSnorkel: true,
    logBunk: false,
    crane: false,
    sleeper: false,
    trophy: false,
    fuelTankL: 122,
    fuelBurnLph: 17.5,
    engine: {
      layout: 'Inline-4 Turbo-Diesel',
      displacementL: 2.8,
      cylinders: 4,
      idleRpm: 720,
      redlineRpm: 4400,
      governorRpm: 4600,
      peakTorqueNm: 560,
      peakTorqueRpm: 2100,
      peakPowerKw: 150,
      turboMaxKPa: 142,
      turboLagTauS: 0.34,
      intercoolerEfficiency: 0.72,
      inertiaKgM2: 0.62,
      frictionNm: 46,
      jakeBrakeNm: 190,
    },
    gearbox: {
      name: '6-Speed Crawlbox + 2.7:1 Transfer Case',
      ratios: [4.52, 2.68, 1.79, 1.31, 1.0, 0.79],
      reverse: 4.02,
      finalDrive: 4.88,
      lowRange: 2.72,
      topGearAuto: 6,
      splitterRatios: [],
    },
    axles: [
      axle('Front Coil', -1.37, 1.66, { steer: 1, driven: true, springRateKn: 210, dampingKns: 19, travelMm: 305 }),
      axle('Rear Coil', 1.37, 1.66, { driven: true, springRateKn: 230, dampingKns: 21, travelMm: 330 }),
    ],
    tires: {
      radiusM: 0.437,
      widthM: 0.292,
      maxPsi: 62,
      minPsi: 9,
      defaultPsi: 38,
      recommendedPsiHighway: 40,
      recommendedPsiMud: 13,
      compound: 'allterrain',
      contactPatchLenM: 0.34,
    },
    winch: { capacityKn: 118, spoolSpeedMs: 1.35, cableMassKgPerM: 0.62, synthetic: true, autonomous: true },
    craneArm: null,
    trailer: null,
    diffLocks: 2,
    awdModes: ['2WD', '4WD'],
    paintDefault: 'forest',
    cameraHeightM: 1.52,
    cabInterior: { seatOffset: [-0.42, 1.16, -0.62], wheelRadius: 0.19, windowHeight: 0.98 },
    handling: { gripBalance: 0.54, arbStiffness: 0.36, ackermann: 0.72, maxSteerDeg: 38, steerRateDeg: 128 },
  },

  titan: {
    id: 'titan',
    name: 'Titan 6x6 Timber Logger',
    shortName: 'Titan',
    className: 'Heavy Timber Logger',
    icon: '🌲',
    tagline: 'Twin tandem bogies, log-bunk carrier and a 12.7 L turbo-diesel that never quits.',
    massKg: 12400,
    cgHeightM: 1.18,
    wheelbaseM: 4.62,
    trackM: 2.04,
    bodyLengthM: 8.9,
    bodyWidthM: 2.42,
    bodyHeightM: 3.18,
    cabStyle: 'logger',
    roofSnorkel: true,
    logBunk: true,
    crane: true,
    sleeper: false,
    trophy: false,
    fuelTankL: 460,
    fuelBurnLph: 38.5,
    engine: {
      layout: 'Inline-6 12.7 L Turbo-Diesel',
      displacementL: 12.7,
      cylinders: 6,
      idleRpm: 560,
      redlineRpm: 2100,
      governorRpm: 2300,
      peakTorqueNm: 2230,
      peakTorqueRpm: 1100,
      peakPowerKw: 415,
      turboMaxKPa: 186,
      turboLagTauS: 0.62,
      intercoolerEfficiency: 0.78,
      inertiaKgM2: 3.9,
      frictionNm: 240,
      jakeBrakeNm: 1180,
    },
    gearbox: {
      name: '18-Speed Eaton-Fuller Splitter',
      ratios: [14.2, 12.6, 10.4, 9.2, 7.62, 6.76, 5.58, 4.95, 4.09, 3.63, 3.0, 2.66, 2.2, 1.95, 1.6, 1.42, 1.17, 0.93],
      reverse: 15.4,
      finalDrive: 4.56,
      lowRange: 1.0,
      topGearAuto: 18,
      splitterRatios: [1.0, 0.89],
    },
    axles: [
      axle('Steer Axle 1', -2.31, 2.06, { steer: 1, springRateKn: 640, dampingKns: 46, travelMm: 190 }),
      axle('Tandem Drive A', 1.42, 1.92, { driven: true, dual: true, springRateKn: 1180, dampingKns: 82, travelMm: 165 }),
      axle('Tandem Drive B', 2.72, 1.92, { driven: true, dual: true, springRateKn: 1180, dampingKns: 82, travelMm: 165 }),
    ],
    tires: {
      radiusM: 0.546,
      widthM: 0.318,
      maxPsi: 110,
      minPsi: 16,
      defaultPsi: 88,
      recommendedPsiHighway: 95,
      recommendedPsiMud: 22,
      compound: 'allterrain',
      contactPatchLenM: 0.44,
    },
    winch: { capacityKn: 156, spoolSpeedMs: 0.95, cableMassKgPerM: 1.35, synthetic: false, autonomous: false },
    craneArm: { reachM: 8.6, mainBoomM: 5.4, jibM: 3.2, capacityKg: 4200, slewRateDegS: 42, luffRateDegS: 26 },
    trailer: null,
    diffLocks: 3,
    awdModes: ['2WD', '6WD'],
    paintDefault: 'forest',
    cameraHeightM: 2.4,
    cabInterior: { seatOffset: [-0.36, 2.12, -1.34], wheelRadius: 0.24, windowHeight: 1.1 },
    handling: { gripBalance: 0.42, arbStiffness: 0.66, ackermann: 0.58, maxSteerDeg: 32, steerRateDeg: 84 },
  },

  goliath: {
    id: 'goliath',
    name: 'Goliath 8x8 Tactical Heavy Hauler',
    shortName: 'Goliath',
    className: 'Super-Heavy Prime Mover',
    icon: '🛡️',
    tagline: 'Twin-steer 8-wheel-drive monster built for 70-ton transformer low-boy moves.',
    massKg: 24300,
    cgHeightM: 1.42,
    wheelbaseM: 5.9,
    trackM: 2.24,
    bodyLengthM: 10.6,
    bodyWidthM: 2.9,
    bodyHeightM: 3.62,
    cabStyle: 'tactical',
    roofSnorkel: true,
    logBunk: false,
    crane: false,
    sleeper: true,
    trophy: false,
    fuelTankL: 780,
    fuelBurnLph: 61,
    engine: {
      layout: 'V8 15.9 L Twin-Turbo Diesel',
      displacementL: 15.9,
      cylinders: 8,
      idleRpm: 520,
      redlineRpm: 2000,
      governorRpm: 2200,
      peakTorqueNm: 3350,
      peakTorqueRpm: 980,
      peakPowerKw: 522,
      turboMaxKPa: 224,
      turboLagTauS: 0.74,
      intercoolerEfficiency: 0.81,
      inertiaKgM2: 6.2,
      frictionNm: 360,
      jakeBrakeNm: 1640,
    },
    gearbox: {
      name: '12-Speed Powershift Torque-Converter',
      ratios: [9.6, 8.42, 6.98, 6.1, 5.02, 4.4, 3.62, 3.16, 2.6, 2.28, 1.86, 1.02],
      reverse: 10.8,
      finalDrive: 6.72,
      lowRange: 1.68,
      topGearAuto: 12,
      splitterRatios: [],
    },
    axles: [
      axle('Twin-Steer 1', -2.94, 2.26, { steer: 1, driven: true, springRateKn: 980, dampingKns: 62, travelMm: 210 }),
      axle('Twin-Steer 2', -1.34, 2.26, { steer: 0.45, driven: true, springRateKn: 1120, dampingKns: 74, travelMm: 210 }),
      axle('Drive Tandem A', 2.22, 2.12, { driven: true, dual: true, springRateKn: 1620, dampingKns: 104, travelMm: 180 }),
      axle('Drive Tandem B', 3.46, 2.12, { driven: true, dual: true, springRateKn: 1620, dampingKns: 104, travelMm: 180 }),
    ],
    tires: {
      radiusM: 0.635,
      widthM: 0.394,
      maxPsi: 130,
      minPsi: 18,
      defaultPsi: 105,
      recommendedPsiHighway: 112,
      recommendedPsiMud: 26,
      compound: 'swamper',
      contactPatchLenM: 0.5,
    },
    winch: { capacityKn: 264, spoolSpeedMs: 0.72, cableMassKgPerM: 2.1, synthetic: false, autonomous: false },
    craneArm: null,
    trailer: {
      type: 'lowboy',
      label: '85 t Hydraulic Low-Boy',
      lengthM: 14.2,
      massKg: 21000,
      cargoMassKg: 85000,
      axles: 4,
      trackM: 2.5,
      hitchOffsetM: 2.9,
    },
    diffLocks: 4,
    awdModes: ['2WD', '8WD'],
    paintDefault: 'obsidian',
    cameraHeightM: 2.9,
    cabInterior: { seatOffset: [-0.4, 2.62, -1.7], wheelRadius: 0.26, windowHeight: 1.2 },
    handling: { gripBalance: 0.38, arbStiffness: 0.82, ackermann: 0.44, maxSteerDeg: 28, steerRateDeg: 62 },
  },

  pacifica: {
    id: 'pacifica',
    name: 'Pacifica 6x4 Highway 18-Wheeler',
    shortName: 'Pacifica',
    className: 'Long-Nose Sleeper Tractor',
    icon: '🚛',
    tagline: 'Classic long-nose tractor with a 12-speed splitter and a 53-foot van trailer.',
    massKg: 9360,
    cgHeightM: 1.24,
    wheelbaseM: 5.02,
    trackM: 2.14,
    bodyLengthM: 7.4,
    bodyWidthM: 2.56,
    bodyHeightM: 3.96,
    cabStyle: 'pacifica',
    roofSnorkel: false,
    logBunk: false,
    crane: false,
    sleeper: true,
    trophy: false,
    fuelTankL: 1140,
    fuelBurnLph: 44,
    engine: {
      layout: 'Inline-6 14.9 L Turbo-Diesel',
      displacementL: 14.9,
      cylinders: 6,
      idleRpm: 600,
      redlineRpm: 1950,
      governorRpm: 2100,
      peakTorqueNm: 2790,
      peakTorqueRpm: 1050,
      peakPowerKw: 455,
      turboMaxKPa: 198,
      turboLagTauS: 0.68,
      intercoolerEfficiency: 0.79,
      inertiaKgM2: 5.1,
      frictionNm: 280,
      jakeBrakeNm: 1420,
    },
    gearbox: {
      name: '12-Speed Eaton-Fuller Super 10 (+ Splitter)',
      ratios: [12.4, 11.0, 6.98, 6.2, 4.55, 4.05, 3.36, 2.99, 2.42, 2.15, 1.72, 1.30],
      reverse: 13.6,
      finalDrive: 3.36,
      lowRange: 1.0,
      topGearAuto: 12,
      splitterRatios: [1.0, 0.86],
    },
    axles: [
      axle('Steer Axle', -2.51, 2.18, { steer: 1, springRateKn: 720, dampingKns: 52, travelMm: 170 }),
      axle('Drive Bogie A', 1.16, 1.86, { driven: true, dual: true, springRateKn: 1260, dampingKns: 88, travelMm: 150 }),
      axle('Drive Bogie B', 2.46, 1.86, { driven: true, dual: true, springRateKn: 1260, dampingKns: 88, travelMm: 150 }),
    ],
    tires: {
      radiusM: 0.523,
      widthM: 0.315,
      maxPsi: 120,
      minPsi: 20,
      defaultPsi: 100,
      recommendedPsiHighway: 105,
      recommendedPsiMud: 28,
      compound: 'highway',
      contactPatchLenM: 0.42,
    },
    winch: { capacityKn: 98, spoolSpeedMs: 1.05, cableMassKgPerM: 0.98, synthetic: false, autonomous: false },
    craneArm: null,
    trailer: {
      type: 'van53',
      label: "53' Dry Van Trailer",
      lengthM: 16.15,
      massKg: 6800,
      cargoMassKg: 23500,
      axles: 2,
      trackM: 2.44,
      hitchOffsetM: 3.1,
    },
    diffLocks: 2,
    awdModes: ['2WD', '6WD'],
    paintDefault: 'cyan',
    cameraHeightM: 2.5,
    cabInterior: { seatOffset: [-0.42, 2.24, -1.92], wheelRadius: 0.27, windowHeight: 1.16 },
    handling: { gripBalance: 0.36, arbStiffness: 0.58, ackermann: 0.52, maxSteerDeg: 34, steerRateDeg: 74 },
  },

  dakar: {
    id: 'dakar',
    name: 'Dakar Raid 4x4 Trophy Truck',
    shortName: 'Dakar',
    className: 'Rally-Raid Trophy Truck',
    icon: '🏁',
    tagline: '750 hp long-travel desert racer with 460 mm bypass shocks and a 196 km/h top speed.',
    massKg: 2090,
    cgHeightM: 0.62,
    wheelbaseM: 3.05,
    trackM: 1.92,
    bodyLengthM: 5.1,
    bodyWidthM: 2.16,
    bodyHeightM: 1.82,
    cabStyle: 'trophy',
    roofSnorkel: true,
    logBunk: false,
    crane: false,
    sleeper: false,
    trophy: true,
    fuelTankL: 265,
    fuelBurnLph: 66,
    engine: {
      layout: 'V8 6.2 L Supercharged Petrol',
      displacementL: 6.2,
      cylinders: 8,
      idleRpm: 1100,
      redlineRpm: 7200,
      governorRpm: 7400,
      peakTorqueNm: 890,
      peakTorqueRpm: 4200,
      peakPowerKw: 559,
      turboMaxKPa: 92,
      turboLagTauS: 0.16,
      intercoolerEfficiency: 0.9,
      inertiaKgM2: 0.34,
      frictionNm: 58,
      jakeBrakeNm: 120,
    },
    gearbox: {
      name: '6-Speed Albins Sequential',
      ratios: [4.18, 2.94, 2.24, 1.78, 1.42, 0.99],
      reverse: 3.4,
      finalDrive: 4.11,
      lowRange: 1.0,
      topGearAuto: 6,
      splitterRatios: [],
    },
    axles: [
      axle('Front Bypass', -1.52, 1.94, { steer: 1, driven: true, springRateKn: 190, dampingKns: 26, travelMm: 460 }),
      axle('Rear Bypass', 1.53, 1.94, { driven: true, springRateKn: 205, dampingKns: 29, travelMm: 510 }),
    ],
    tires: {
      radiusM: 0.468,
      widthM: 0.33,
      maxPsi: 46,
      minPsi: 11,
      defaultPsi: 30,
      recommendedPsiHighway: 34,
      recommendedPsiMud: 16,
      compound: 'swamper',
      contactPatchLenM: 0.36,
    },
    winch: { capacityKn: 76, spoolSpeedMs: 2.1, cableMassKgPerM: 0.42, synthetic: true, autonomous: false },
    craneArm: null,
    trailer: null,
    diffLocks: 2,
    awdModes: ['2WD', '4WD'],
    paintDefault: 'dakar',
    cameraHeightM: 1.34,
    cabInterior: { seatOffset: [-0.38, 1.18, -0.72], wheelRadius: 0.18, windowHeight: 0.86 },
    handling: { gripBalance: 0.58, arbStiffness: 0.44, ackermann: 0.66, maxSteerDeg: 36, steerRateDeg: 116 },
  },
})

export const VEHICLE_LIST = Object.freeze(Object.values(VEHICLES))

/** Tier gate: which RBAC role is required to drive each rig. */
export const VEHICLE_ROLE_REQUIREMENT = Object.freeze({
  kodiak: 'trail_driver',
  titan: 'trail_driver',
  dakar: 'trail_driver',
  pacifica: 'fleet_captain',
  goliath: 'fleet_captain',
})

/** Purchasable / unlockable garage upgrades keyed by vehicle. */
export const UPGRADE_CATALOG = Object.freeze([
  { id: 'ecu_stage1', label: 'Stage 1 ECU + Intercooler', cost: 8200, torqueMult: 1.12, boostAddKPa: 22 },
  { id: 'ecu_stage2', label: 'Stage 2 Turbo + Injectors', cost: 21400, torqueMult: 1.24, boostAddKPa: 48 },
  { id: 'suspension_long', label: 'Long-Travel Bypass Suspension', cost: 15600, travelMult: 1.32, springMult: 1.1 },
  { id: 'winch_synthetic', label: 'Synthetic Line + 2x Spool Speed', cost: 6800, winchMult: 1.4 },
  { id: 'snorkel_roof', label: 'Raised Roof Snorkel Kit', cost: 3400, snorkel: 'roof' },
  { id: 'diff_pneumatic', label: 'Pneumatic Diff Locks (All Axles)', cost: 9100, diffLocks: 4 },
  { id: 'aux_fuel', label: 'Auxiliary Long-Range Fuel Cells', cost: 5200, fuelMult: 1.45 },
  { id: 'lightbar', label: '48" Roof LED Lightbar (18,000 lm)', cost: 2900, lightbar: true },
])

/**
 * Effective tyre radius after pressure change (sidewall squat).
 * Lower pressure = shorter, wider contact patch.
 * @param {number} nominalRadius
 * @param {number} psi
 * @param {number} maxPsi
 * @returns {number}
 */
export function effectiveRadius(nominalRadius, psi, maxPsi) {
  const t = Math.min(1, Math.max(0, psi / Math.max(1, maxPsi)))
  // 8% squat at minimum pressure, 0% at max pressure.
  return nominalRadius * (0.92 + 0.08 * t)
}

/**
 * Contact-patch width blow-up from the Central Tire Inflation System.
 * 85 PSI -> 15 PSI widens the patch about +65%.
 * @param {number} baseWidth
 * @param {number} psi
 * @param {number} maxPsi
 * @returns {number}
 */
export function contactWidth(baseWidth, psi, maxPsi) {
  const t = Math.min(1, Math.max(0, psi / Math.max(1, maxPsi)))
  return baseWidth * (1.65 - 0.65 * Math.pow(t, 0.42))
}

export function getVehicle(id) {
  return VEHICLES[id] ?? VEHICLES.kodiak
}

export function getAxleCount(id) {
  return getVehicle(id).axles.length
}
