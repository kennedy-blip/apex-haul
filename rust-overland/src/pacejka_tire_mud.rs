//! # Pacejka Magic Formula + Bekker–Wong terramechanics
//!
//! Pure `std` — no allocations in the hot path, no `unsafe`, `#![forbid(unsafe_code)]`
//! at the crate root. Every function here has a byte-identical twin in
//! `src/engines/pacejkaTireMud.js`; the Rust build is what runs in the native
//! .apk and in a WASM harness, the JS mirror is what runs on Vercel.
//!
//! ## The model
//!
//! Longitudinal and lateral forces follow the **Magic Formula** (Pacejka 2012):
//!
//! ```text
//! y(s) = D · sin( C · atan( B·s − E·(B·s − atan(B·s)) ) )
//! ```
//!
//! where `D` is the peak, `C` the shape, `B` the stiffness and `E` the curvature
//! factor. The two axes are combined in a **friction ellipse**, so a tyre that is
//! using 90 % of its longitudinal grip only has `sqrt(1 − 0.9²) ≈ 43 %` left for
//! cornering.
//!
//! Soft soil adds the **Bekker–Wong** pressure–sinkage law
//!
//! ```text
//! p = ( k_c / b + k_φ ) · z^n
//! ```
//!
//! solved for the sinkage `z₀` under the wheel's static + dynamic load, and the
//! **compaction resistance**
//!
//! ```text
//! R_c = ( b · k_c + b² · k_φ ) · z₀^(n+1) / (n + 1)
//! ```
//!
//! Traction in mud is the **Janosi–Hanamoto** shear relation over the contact
//! patch, limited by the Mohr–Coulomb shear strength `τ_max = c + σ tan φ`.

use core::f32::consts::PI;

/// Long-wavelength soil constants for the surfaces the game ships.
#[derive(Debug, Clone, Copy)]
pub struct Soil {
    /// Cohesive modulus of deformation `k_c` (kN/m^(n+1)).
    pub k_c: f32,
    /// Frictional modulus of deformation `k_phi` (kN/m^(n+2)).
    pub k_phi: f32,
    /// Sinkage exponent `n` (dimensionless, 0.5–1.5 for real soils).
    pub n: f32,
    /// Mohr–Coulomb cohesion `c` (kPa).
    pub cohesion_kpa: f32,
    /// Internal friction angle φ (radians).
    pub friction_angle_rad: f32,
    /// Janosi shear deformation modulus `K` (m).
    pub shear_modulus_m: f32,
    /// Bulk density (kg/m³) — used for the lateral bulldozing term.
    pub bulk_density: f32,
}

impl Soil {
    /// Dry sand: low cohesion, high friction angle.
    pub const SAND: Soil = Soil { k_c: 0.9, k_phi: 1523.0, n: 1.10, cohesion_kpa: 1.0, friction_angle_rad: 0.52, shear_modulus_m: 0.024, bulk_density: 1520.0 };
    /// Saturated trail mud — the default for the Pine Gorge washout.
    pub const MUD: Soil = Soil { k_c: 5.3, k_phi: 480.0, n: 0.72, cohesion_kpa: 12.0, friction_angle_rad: 0.38, shear_modulus_m: 0.018, bulk_density: 1840.0 };
    /// Peat bog: cohesive but extremely soft.
    pub const PEAT: Soil = Soil { k_c: 7.4, k_phi: 210.0, n: 0.62, cohesion_kpa: 8.0, friction_angle_rad: 0.30, shear_modulus_m: 0.014, bulk_density: 1260.0 };
    /// Compacted gravel haul road.
    pub const GRAVEL: Soil = Soil { k_c: 2.1, k_phi: 2100.0, n: 0.86, cohesion_kpa: 3.0, friction_angle_rad: 0.61, shear_modulus_m: 0.041, bulk_density: 1980.0 };
    /// Alpine snow, densified by traffic.
    pub const SNOW: Soil = Soil { k_c: 3.8, k_phi: 610.0, n: 0.94, cohesion_kpa: 4.5, friction_angle_rad: 0.42, shear_modulus_m: 0.032, bulk_density: 760.0 };

    /// Pick a soil from the terrain surface key used by `terrainField.js`.
    pub fn from_surface_key(key: &str) -> Soil {
        match key {
            "mud" => Soil::MUD,
            "peat" | "bog" => Soil::PEAT,
            "gravel" | "dirt" | "rock" => Soil::GRAVEL,
            "snow" | "ice" => Soil::SNOW,
            "sand" => Soil::SAND,
            _ => Soil::GRAVEL,
        }
    }
}

/// Magic Formula coefficients.
#[derive(Debug, Clone, Copy)]
pub struct MagicCoef {
    /// Stiffness factor B (1/slip-unit).
    pub b: f32,
    /// Shape factor C (≈ 1.30–1.65 for peaky truck tyres).
    pub c: f32,
    /// Peak factor D (μ × Fz).
    pub d: f32,
    /// Curvature factor E (0.6–0.98).
    pub e: f32,
}

impl MagicCoef {
    /// Build coefficients from a peak friction coefficient and a vertical load.
    pub fn from_mu(mu: f32, fz_n: f32, stiffness: f32) -> MagicCoef {
        MagicCoef {
            b: stiffness,
            c: 1.42,
            d: mu * fz_n.max(1.0),
            e: 0.88,
        }
    }
}

/// Direct evaluation of the Magic Formula.
#[inline]
pub fn magic_formula(slip: f32, coef: &MagicCoef) -> f32 {
    let bs = coef.b * slip;
    let inner = bs - coef.e * (bs - bs.atan());
    coef.d * (coef.c * inner.atan()).sin()
}

/// Longitudinal (drive/brake) force. `kappa` is the slip ratio — positive under
/// power, negative under braking.
#[inline]
pub fn pacejka_longitudinal(kappa: f32, fz_n: f32, mu: f32, stiffness: f32) -> f32 {
    let coef = MagicCoef::from_mu(mu, fz_n, stiffness);
    magic_formula(kappa, &coef)
}

/// Lateral (cornering) force. `alpha_rad` is the slip angle in radians.
#[inline]
pub fn pacejka_lateral(alpha_rad: f32, fz_n: f32, mu: f32, stiffness: f32) -> f32 {
    // Lateral stiffness is ~1.35× the longitudinal value for a loaded truck tyre.
    let coef = MagicCoef::from_mu(mu, fz_n, stiffness * 1.35);
    -magic_formula(alpha_rad, &coef)
}

/// Combined-slip friction ellipse. Returns the clamped `(fx, fy)` and the
/// utilisation ratio (1.0 == the tyre is exactly at its limit).
pub fn friction_ellipse(fx: f32, fy: f32, fx_max: f32, fy_max: f32) -> (f32, f32, f32) {
    let nx = if fx_max.abs() > 1e-6 { fx / fx_max } else { 0.0 };
    let ny = if fy_max.abs() > 1e-6 { fy / fy_max } else { 0.0 };
    let magnitude = (nx * nx + ny * ny).sqrt();
    if magnitude <= 1.0 {
        return (fx, fy, magnitude);
    }
    let k = 1.0 / magnitude;
    (fx * k, fy * k, 1.0)
}

/// Bekker pressure–sinkage: solve the mean-ground-pressure form
///
/// ```text
///               3·W                    2/(2n+1)
///   z₀ = ( ─────────────────────── )
///           b·(3−n)·(k_c/b + k_φ)·√D
/// ```
///
/// `load_n` is the wheel load in newtons, `width_m` the tyre width, `diameter_m`
/// the unloaded diameter. Returns the sinkage in metres, clamped to 1.25 m.
///
/// This is the *exact* algebraic twin of `bekkerSinkage()` in
/// `src/engines/pacejkaTireMud.js` (kN unit convention included) — the Rust and
/// the JS must agree to the last f32 bit or the native APK drives differently.
pub fn bekker_sinkage(load_n: f32, width_m: f32, diameter_m: f32, soil: &Soil) -> f32 {
    let b = width_m.max(0.02);
    let d = diameter_m.max(0.05);
    let denom_base = soil.k_c / b + soil.k_phi;
    if denom_base <= 1e-6 {
        return 0.0;
    }
    let fz_kn = load_n.max(0.0) / 1000.0;
    let pressure_term = (3.0 * fz_kn) / (b * (3.0 - soil.n) * denom_base * d.sqrt());
    if pressure_term <= 0.0 {
        return 0.0;
    }
    let exponent = 2.0 / (2.0 * soil.n + 1.0);
    pressure_term.powf(exponent).clamp(0.0, 1.25)
}

/// Compaction (motion) resistance under a wheel rolling through soft soil.
///
/// `R_c = b · (k_c/b + k_φ) · z₀^(n+1) / (n+1)` in kN, returned in newtons and
/// capped at 32 kN exactly like the JS mirror.
pub fn compaction_resistance(width_m: f32, sinkage_m: f32, soil: &Soil) -> f32 {
    if sinkage_m <= 1e-5 {
        return 0.0;
    }
    let b = width_m.max(0.02);
    let denom_base = (soil.k_c / b + soil.k_phi).max(1e-6);
    let rc_kn = (b * denom_base * sinkage_m.powf(soil.n + 1.0)) / (soil.n + 1.0);
    (rc_kn * 1000.0).min(32000.0)
}

/// Mohr–Coulomb shear strength (kPa).
#[inline]
pub fn mohr_coulomb_shear(cohesion_kpa: f32, normal_stress_kpa: f32, friction_angle_rad: f32) -> f32 {
    cohesion_kpa + normal_stress_kpa * friction_angle_rad.tan()
}

/// Janosi–Hanamoto shear stress ratio across a contact patch of length `l`,
/// given a slip ratio `slip`. Returns 0..1 — the fraction of τ_max mobilised.
#[inline]
pub fn janosi_hanamoto(slip: f32, contact_len_m: f32, shear_modulus_m: f32) -> f32 {
    let k = shear_modulus_m.max(1e-4);
    let l = contact_len_m.max(1e-3);
    let x = (l / k) * slip.abs();
    1.0 - (-x).exp()
}

/// Full terramechanics pass for one wheel frame.
#[derive(Debug, Clone, Copy)]
pub struct WheelTerramechanics {
    pub sinkage_m: f32,
    pub compaction_n: f32,
    pub shear_ratio: f32,
    pub tractive_n: f32,
    pub lateral_n: f32,
    pub utilisation: f32,
    pub rolling_resistance_n: f32,
}

/// Evaluate a single wheel against a soil `Soil` (the Rust twin of
/// `SoilKey` in the JS mirror). This mirrors `evaluateWheelTerramechanics()` in
/// `src/engines/pacejkaTireMud.js` line for line so the JS and the native build
/// can never drift.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_wheel(
    load_n: f32,
    width_m: f32,
    diameter_m: f32,
    slip_ratio: f32,
    slip_angle_rad: f32,
    mu_surface: f32,
    soil: &Soil,
    stiffness: f32,
    rolling_resistance_coef: f32,
) -> WheelTerramechanics {
    let sinkage = bekker_sinkage(load_n, width_m, diameter_m, soil);
    let compaction = compaction_resistance(width_m, sinkage, soil);
    // Contact length from the circular-arc chord of the deflected tyre.
    let contact_len = (2.0 * (diameter_m * sinkage.max(0.01)).sqrt()).max(width_m * 0.35);

    let patch_area = (contact_len * width_m).max(0.01);
    let normal_stress = (load_n.max(0.0) / patch_area) / 1000.0; // kPa
    let tau_max = mohr_coulomb_shear(soil.cohesion_kpa, normal_stress, soil.friction_angle_rad);
    let shear_ratio = janosi_hanamoto(slip_ratio, contact_len, soil.shear_modulus_m);
    // The soil column can only hand back τ_max × area, scaled by slip.
    let soil_limit = tau_max * 1000.0 * patch_area;

    // Pacejka longitudinal force from the pure-slip curve…
    let coef = MagicCoef::from_mu(mu_surface, load_n, stiffness);
    let fx_free = magic_formula(slip_ratio, &coef);
    // …then clipped by what the soil can actually transmit.
    let drive_dir = if slip_ratio >= 0.0 { 1.0 } else { -1.0 };
    let tractive = drive_dir * fx_free.abs().min(soil_limit * shear_ratio.max(0.02));

    // Lateral: Magic Formula scaled by the same friction circle.
    let lateral_coef = MagicCoef::from_mu(mu_surface, load_n, stiffness * 1.35);
    let fy_free = -magic_formula(slip_angle_rad, &lateral_coef);
    let fx_max = soil_limit.max(1.0);
    let fy_max = (mu_surface * load_n).max(1.0);
    let (fx, fy, utilisation) = friction_ellipse(tractive, fy_free, fx_max, fy_max);

    // Rolling resistance = tyre hysteresis + soil compaction + bulldozing.
    let rolling = rolling_resistance_coef * load_n.abs()
        + compaction
        + soil.bulk_density * 9.80665 * sinkage * sinkage * width_m * 0.55;

    WheelTerramechanics {
        sinkage_m: sinkage,
        compaction_n: compaction,
        shear_ratio,
        tractive_n: fx,
        lateral_n: fy,
        utilisation,
        rolling_resistance_n: rolling,
    }
}

/// Contact-patch geometry under central tyre inflation (CTIS).
/// Deflating a tyre from 85 → 15 PSI widens the patch by up to +65 %.
pub fn ctis_contact_patch(base_width_m: f32, nominal_radius_m: f32, psi: f32, max_psi: f32) -> (f32, f32) {
    let ratio = (1.0 - (psi / max_psi).clamp(0.0, 1.0)).clamp(0.0, 1.0);
    let width = base_width_m * (1.0 + 0.65 * ratio);
    // Patch length grows more slowly than width (sidewalls take the deflection).
    let length = 2.0 * (nominal_radius_m * 0.34).sqrt() * (1.0 + 0.22 * ratio);
    (width, length)
}

/// Effective rolling radius under deflection (m).
pub fn effective_radius(nominal_radius_m: f32, psi: f32, max_psi: f32) -> f32 {
    let ratio = (1.0 - (psi / max_psi).clamp(0.0, 1.0)).clamp(0.0, 1.0);
    nominal_radius_m * (1.0 - 0.085 * ratio)
}

/// Water drag multiplier: a wheel at depth `h` in water loses grip and gains
/// hydrodynamic resistance. Returns `(grip_scale, drag_n)`.
pub fn water_drag(depth_m: f32, speed_ms: f32, width_m: f32) -> (f32, f32) {
    if depth_m <= 0.0 {
        return (1.0, 0.0);
    }
    let submersion = (depth_m / 0.62).min(1.0);
    let grip = 1.0 - 0.55 * submersion;
    let drag = 0.5 * 1000.0 * 1.15 * speed_ms * speed_ms * width_m * depth_m;
    (grip, drag)
}

/// Convert a surface id to the friction coefficient used by the game table.
pub fn mu_for_surface(surface_id: u8) -> f32 {
    match surface_id {
        0 => 0.92, // asphalt
        1 => 0.68, // gravel
        2 => 0.34, // mud
        3 => 0.16, // ice
        4 => 0.58, // grass
        5 => 0.61, // rock
        6 => 0.44, // snow
        7 => 0.30, // sand
        8 => 0.30, // peat/bog
        9 => 0.88, // bridge deck
        _ => 0.60,
    }
}

/// Tyre temperature model: the tread warms under slip and cools by convection.
/// Returns the new temperature in °C.
pub fn tyre_temperature(temp_c: f32, slip_power_w: f32, ambient_c: f32, speed_ms: f32, dt: f32) -> f32 {
    let heat_capacity = 4200.0; // J/K for a truck tyre carcass
    let convection = 0.9 + speed_ms * 1.35;
    let d_temp = (slip_power_w - (temp_c - ambient_c) * convection) / heat_capacity;
    (temp_c + d_temp * dt).clamp(-40.0, 180.0)
}

/// Tyre wear: 1.0 per km at reference load. Returns the wear increment.
pub fn tread_wear(distance_km: f32, load_n: f32, reference_load_n: f32, slip_ratio: f32, wear_per_km: f32) -> f32 {
    let load_factor = (load_n / reference_load_n.max(1.0)).powf(1.6);
    let slip_factor = 1.0 + (slip_ratio.abs() * 6.0).min(2.4);
    distance_km * wear_per_km * load_factor * slip_factor * 0.01
}

#[cfg(test)]
mod tests {
    use super::*;
    use approx::assert_relative_eq;

    #[test]
    fn magic_formula_peaks_at_its_d_factor() {
        let coef = MagicCoef { b: 12.0, c: 1.42, d: 9000.0, e: 0.88 };
        let mut peak: f32 = 0.0;
        let mut s = 0.0;
        while s < 1.0 {
            peak = peak.max(magic_formula(s, &coef));
            s += 0.002;
        }
        assert!(peak > 8500.0 && peak < 9000.0, "peak {peak}");
    }

    #[test]
    fn friction_ellipse_clamps_to_the_limit() {
        let (fx, fy, util) = friction_ellipse(30.0, 40.0, 10.0, 10.0);
        assert_relative_eq!(util, 1.0);
        assert_relative_eq!(fx * fx + fy * fy, 100.0, epsilon = 0.01);
    }

    #[test]
    fn mud_sinks_more_than_gravel() {
        let gravel = bekker_sinkage(24000.0, 0.36, 0.95, &Soil::GRAVEL);
        let mud = bekker_sinkage(24000.0, 0.36, 0.95, &Soil::MUD);
        assert!(mud > gravel, "mud {mud} should sink deeper than gravel {gravel}");
        assert!((0.0..=1.25).contains(&mud));
    }

    #[test]
    fn compaction_scales_with_sinkage() {
        let shallow = compaction_resistance(0.36, 0.05, &Soil::MUD);
        let deep = compaction_resistance(0.36, 0.20, &Soil::MUD);
        assert!(deep > shallow);
        assert!(deep <= 32000.0);
    }

    #[test]
    fn unloaded_wheel_does_not_sink() {
        assert_eq!(bekker_sinkage(0.0, 0.36, 0.95, &Soil::MUD), 0.0);
        assert_eq!(compaction_resistance(0.36, 0.0, &Soil::MUD), 0.0);
    }

    #[test]
    fn deflating_widens_the_contact_patch() {
        // Full pressure == nominal patch; fully deflated == +65 % width.
        let (w_high, _) = ctis_contact_patch(0.30, 0.52, 85.0, 85.0);
        let (w_flat, l_flat) = ctis_contact_patch(0.30, 0.52, 0.0, 85.0);
        let (w_trail, _) = ctis_contact_patch(0.30, 0.52, 15.0, 85.0);
        assert_relative_eq!(w_high, 0.30, epsilon = 1e-5);
        assert_relative_eq!(w_flat / w_high, 1.65, epsilon = 1e-4);
        // 15 PSI (trail pressure) sits between the two, ≈ +53.5 %.
        assert_relative_eq!(w_trail / w_high, 1.5353, epsilon = 1e-3);
        assert!(l_flat > 0.0);
    }

    #[test]
    fn janosi_saturates() {
        assert_relative_eq!(janosi_hanamoto(0.0, 0.4, 0.02), 0.0, epsilon = 1e-6);
        assert!(janosi_hanamoto(4.0, 0.4, 0.02) > 0.999);
    }

    #[test]
    fn deep_water_removes_grip() {
        let (grip, drag) = water_drag(1.2, 4.0, 0.4);
        assert!(grip < 0.5);
        assert!(drag > 0.0);
    }
}
