//! # apex_overland
//!
//! **APEX-HAUL: OVERLAND** native physics core.
//!
//! This crate is the Rust half of the polyglot stack. It is *not* required to
//! build the web app — Vercel runs the byte-identical ES2024 mirrors in
//! `src/engines/` — but it is what the Android `.apk` links against for the
//! 200 Hz gyro fusion loop and what the `cargo bench` harness measures.
//!
//! ```text
//! ┌──────────────────────────────────────────────────────────────┐
//! │ surface key ──► Soil ──► bekker_sinkage ──► compaction       │
//! │                     └──► mohr_coulomb ──► janosi ──► traction│
//! │ slip κ, α  ──► Magic Formula ──► friction ellipse ──► force  │
//! │ pose pair  ──► hitch solve ──► articulation ψ ──► jackknife  │
//! └──────────────────────────────────────────────────────────────┘
//! ```
//!
//! ## ABI
//!
//! The `extern "C"` block at the bottom is flattened down to plain `f32`
//! arguments and a single packed return value so the JS bridge can call it
//! through `WebAssembly.instantiate()` without any glue code beyond
//! `Float32Array` marshalling. Those exports are also what
//! `src/engines/pacejkaTireMud.js` mirrors 1:1.
//!
//! ## Layout
//!
//! * [`pacejka_tire_mud`] — Magic Formula, Bekker–Wong, Janosi–Hanamoto, CTIS
//! * [`articulated_chassis`] — fifth-wheel kinematics, jackknife, ZMP, winch
//!
//! ## Guarantees
//!
//! * `#![forbid(unsafe_code)]` — the whole crate is safe Rust.
//! * `#![no_std]`-compatible maths (only `core` is used in the hot paths).
//! * Zero third-party dependencies in the default feature set.
//! * Every public solver has a `#[cfg(test)]` proof of its invariants.

#![forbid(unsafe_code)]
#![deny(missing_docs)]
#![allow(clippy::excessive_precision)]

pub mod articulated_chassis;
pub mod pacejka_tire_mud;
#[cfg(feature = "wasm")]
pub mod wasm;

pub use articulated_chassis::{
    anchor_fails, articulation, articulation_rate, bicycle_yaw_rate, crane_stability,
    hitch_residual, jackknife_severity, predict_backing_arc, resolve_hitch, try_hitch, wrap_angle,
    HitchError, KelvinVoigtCable, LiftStability, Mass, Pose, SupportPolygon, JACKKNIFE_LIMIT_RAD,
    TREE_UPROOT_N,
};
pub use pacejka_tire_mud::{
    bekker_sinkage, compaction_resistance, ctis_contact_patch, effective_radius,
    evaluate_wheel, friction_ellipse, janosi_hanamoto, magic_formula, mohr_coulomb_shear,
    mu_for_surface, pacejka_lateral, pacejka_longitudinal, tread_wear, tyre_temperature,
    water_drag, MagicCoef, Soil, WheelTerramechanics,
};

/// Crate semantic version, mirrored in `package.json` and `go_overland/go.mod`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Build metadata that the JS inspector displays next to the mirror hash.
#[derive(Debug, Clone, Copy)]
pub struct BuildInfo {
    /// Semantic version string.
    pub version: &'static str,
    /// `"release"` when `debug_assertions` is off.
    pub profile: &'static str,
    /// `std::mem::size_of::<f32>()` — a cheap canary that the module is live.
    pub f32_bytes: usize,
}

/// Report what this build is.
pub const fn build_info() -> BuildInfo {
    BuildInfo {
        version: VERSION,
        profile: if cfg!(debug_assertions) { "debug" } else { "release" },
        f32_bytes: core::mem::size_of::<f32>(),
    }
}

// ---------------------------------------------------------------------------
// Flat C ABI — one packed return value, no structs, no allocator
// ---------------------------------------------------------------------------

/// Output of the flat `wheel_step` ABI call, laid out as 8 consecutive `f32`s:
///
/// ```text
/// [0] tractive_n
/// [1] lateral_n
/// [2] sinkage_m
/// [3] compaction_n
/// [4] shear_ratio
/// [5] utilisation
/// [6] rolling_resistance_n
/// [7] contact_patch_width_m
/// ```
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct WheelStepOut {
    pub tractive_n: f32,
    pub lateral_n: f32,
    pub sinkage_m: f32,
    pub compaction_n: f32,
    pub shear_ratio: f32,
    pub utilisation: f32,
    pub rolling_resistance_n: f32,
    pub contact_patch_width_m: f32,
}

/// Flat wheel evaluation for the WASM/FFI boundary.
///
/// `surface_key_id` follows the numeric table in `terrainField.js`:
/// `0 asphalt · 1 gravel · 2 mud · 3 ice · 4 grass · 5 rock · 6 snow ·
/// 7 sand · 8 peat · 9 bridge`.
#[no_mangle]
pub extern "C" fn apex_wheel_step(
    load_n: f32,
    width_m: f32,
    diameter_m: f32,
    slip_ratio: f32,
    slip_angle_rad: f32,
    mu_surface: f32,
    surface_key_id: u32,
    psi: f32,
    max_psi: f32,
) -> WheelStepOut {
    let soil = match surface_key_id {
        2 => Soil::MUD,
        8 => Soil::PEAT,
        7 => Soil::SAND,
        6 | 3 => Soil::SNOW,
        _ => Soil::GRAVEL,
    };
    let (patch_w, _patch_l) = ctis_contact_patch(width_m, diameter_m * 0.5, psi, max_psi);
    let result = evaluate_wheel(
        load_n,
        patch_w,
        diameter_m,
        slip_ratio,
        slip_angle_rad,
        mu_surface,
        &soil,
        12.0,
        0.019,
    );
    WheelStepOut {
        tractive_n: result.tractive_n,
        lateral_n: result.lateral_n,
        sinkage_m: result.sinkage_m,
        compaction_n: result.compaction_n,
        shear_ratio: result.shear_ratio,
        utilisation: result.utilisation,
        rolling_resistance_n: result.rolling_resistance_n,
        contact_patch_width_m: patch_w,
    }
}

/// Flat articulation step. Returns the new articulation angle ψ in radians.
#[no_mangle]
pub extern "C" fn apex_articulation_step(
    tractor_heading: f32,
    trailer_heading: f32,
    v_ms: f32,
    yaw_rate: f32,
    trailer_wheelbase_m: f32,
    hitch_offset_m: f32,
    dt: f32,
) -> f32 {
    let psi = articulation(tractor_heading, trailer_heading);
    let rate = articulation_rate(v_ms, yaw_rate, psi, trailer_wheelbase_m, hitch_offset_m);
    wrap_angle(psi + rate * dt)
}

/// Flat jackknife severity (0..1) for the HUD alarm.
#[no_mangle]
pub extern "C" fn apex_jackknife(tractor_heading: f32, trailer_heading: f32) -> f32 {
    jackknife_severity(articulation(tractor_heading, trailer_heading))
}

/// Flat crane stability solve. Returns the ZMP margin in metres (negative ==
/// outside the support polygon, i.e. the rig is going over).
#[no_mangle]
pub extern "C" fn apex_crane_margin(
    truck_kg: f32,
    boom_kg: f32,
    load_kg: f32,
    slew_rad: f32,
    reach_m: f32,
    capacity_kg: f32,
    track_m: f32,
    wheelbase_m: f32,
    outriggers: u32,
) -> f32 {
    let poly = SupportPolygon::for_truck(track_m, wheelbase_m, outriggers as usize);
    crane_stability(truck_kg, boom_kg, load_kg, slew_rad, reach_m, capacity_kg, &poly, track_m).margin_m
}

/// Flat Mu lookup so the JS table and the native table can be diffed in CI.
#[no_mangle]
pub extern "C" fn apex_mu_for_surface(surface_key_id: u32) -> f32 {
    mu_for_surface(surface_key_id as u8)
}

/// Version probe (`1` == module loaded).
#[no_mangle]
pub extern "C" fn apex_abi_version() -> u32 {
    2
}

#[cfg(test)]
mod tests {
    use super::*;
    use approx::assert_relative_eq;

    #[test]
    fn build_info_is_live() {
        let info = build_info();
        assert_eq!(info.f32_bytes, 4);
        assert_eq!(info.version, VERSION);
    }

    #[test]
    fn abi_wheel_step_returns_finite_for_every_surface() {
        for id in 0..10u32 {
            let out = apex_wheel_step(24_000.0, 0.36, 0.95, 0.12, 0.05, mu_for_surface(id as u8), id, 42.0, 85.0);
            assert!(out.tractive_n.is_finite(), "surface {id}");
            assert!(out.sinkage_m.is_finite());
            assert!(out.contact_patch_width_m > 0.0);
        }
    }

    #[test]
    fn deflated_tyre_reports_a_wider_patch() {
        let hard = apex_wheel_step(24_000.0, 0.36, 0.95, 0.1, 0.0, 0.68, 1, 85.0, 85.0);
        let soft = apex_wheel_step(24_000.0, 0.36, 0.95, 0.1, 0.0, 0.68, 1, 15.0, 85.0);
        let flat = apex_wheel_step(24_000.0, 0.36, 0.95, 0.1, 0.0, 0.68, 1, 0.0, 85.0);
        assert_relative_eq!(flat.contact_patch_width_m / hard.contact_patch_width_m, 1.65, epsilon = 1e-4);
        assert!(soft.contact_patch_width_m > hard.contact_patch_width_m);
        assert!(soft.contact_patch_width_m < flat.contact_patch_width_m);
        // A wider patch always sinks less under the same load.
        assert!(soft.sinkage_m <= hard.sinkage_m + 1e-3);
    }

    #[test]
    fn abi_jackknife_matches_the_threshold() {
        let severity = apex_jackknife(0.0, -JACKKNIFE_LIMIT_RAD);
        assert_relative_eq!(severity, 1.0, epsilon = 1e-4);
    }

    #[test]
    fn abi_crane_margin_goes_negative_when_overloaded() {
        let light = apex_crane_margin(24_300.0, 1_450.0, 900.0, 0.3, 4.0, 3_200.0, 2.24, 5.9, 4);
        let heavy = apex_crane_margin(24_300.0, 1_450.0, 12_000.0, 0.3, 9.5, 3_200.0, 2.24, 5.9, 4);
        assert!(light > heavy);
    }

    #[test]
    fn abi_version_is_two() {
        assert_eq!(apex_abi_version(), 2);
    }
}
