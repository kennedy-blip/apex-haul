//! WASM boundary — enabled with `--features wasm`.
//!
//! This module is a *thin* shim: every function forwards straight into the
//! `no_std` solvers in [`crate::pacejka_tire_mud`] and
//! [`crate::articulated_chassis`]. Keeping it thin is deliberate — the JS mirror
//! in `src/engines/` is the code path Vercel executes, so anything that lives
//! only here must be provably re-derivable from the mirror.
//!
//! Build the module with:
//!
//! ```sh
//! rustup target add wasm32-unknown-unknown
//! cargo build --release --target wasm32-unknown-unknown --features wasm
//! wasm-bindgen target/wasm32-unknown-unknown/release/apex_overland.wasm \
//!   --out-dir ../../public/wasm --target web --no-typescript
//! ```

use wasm_bindgen::prelude::*;

/// One-shot module banner printed to the console by the JS loader.
#[wasm_bindgen(start)]
pub fn start() {
    let info = crate::build_info();
    web_sys_log(&format!(
        "[apex_overland] v{} ({}) — f32×{} ABI v{}",
        info.version,
        info.profile,
        info.f32_bytes,
        crate::apex_abi_version()
    ));
}

#[wasm_bindgen(inline_js = "export function __apex_log(m){ try { console.log(m) } catch(_) {} }")]
extern "C" {
    #[wasm_bindgen(js_name = __apex_log)]
    fn web_sys_log(msg: &str);
}

/// Wheel terramechanics for one frame. Returns a flat 8-element `Float32Array`.
#[wasm_bindgen]
pub fn wheel_step(
    load_n: f32,
    width_m: f32,
    diameter_m: f32,
    slip_ratio: f32,
    slip_angle_rad: f32,
    mu_surface: f32,
    surface_key_id: u32,
    psi: f32,
    max_psi: f32,
) -> Vec<f32> {
    let out = crate::apex_wheel_step(
        load_n,
        width_m,
        diameter_m,
        slip_ratio,
        slip_angle_rad,
        mu_surface,
        surface_key_id,
        psi,
        max_psi,
    );
    vec![
        out.tractive_n,
        out.lateral_n,
        out.sinkage_m,
        out.compaction_n,
        out.shear_ratio,
        out.utilisation,
        out.rolling_resistance_n,
        out.contact_patch_width_m,
    ]
}

/// Articulation angle after one integration step (radians).
#[wasm_bindgen]
pub fn articulation_step(
    tractor_heading: f32,
    trailer_heading: f32,
    v_ms: f32,
    yaw_rate: f32,
    trailer_wheelbase_m: f32,
    hitch_offset_m: f32,
    dt: f32,
) -> f32 {
    crate::apex_articulation_step(
        tractor_heading,
        trailer_heading,
        v_ms,
        yaw_rate,
        trailer_wheelbase_m,
        hitch_offset_m,
        dt,
    )
}

/// Jackknife severity 0..1.
#[wasm_bindgen]
pub fn jackknife(tractor_heading: f32, trailer_heading: f32) -> f32 {
    crate::apex_jackknife(tractor_heading, trailer_heading)
}

/// Crane ZMP margin in metres (negative == past the tipping line).
#[wasm_bindgen]
pub fn crane_margin(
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
    crate::apex_crane_margin(
        truck_kg,
        boom_kg,
        load_kg,
        slew_rad,
        reach_m,
        capacity_kg,
        track_m,
        wheelbase_m,
        outriggers,
    )
}

/// Surface friction table (`0 asphalt … 9 bridge`).
#[wasm_bindgen]
pub fn mu_for_surface(surface_key_id: u32) -> f32 {
    crate::apex_mu_for_surface(surface_key_id)
}

/// ABI probe.
#[wasm_bindgen]
pub fn abi_version() -> u32 {
    crate::apex_abi_version()
}
