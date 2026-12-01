//! # Articulated chassis: fifth-wheel kinematics, jackknife and ZMP stability
//!
//! The tractor–trailer pair is a classic two-body articulated system. With the
//! tractor at pose `(x₁, z₁, θ₁)` and the trailer at `(x₂, z₂, θ₂)`, the hitch
//! constraint says the trailer's kingpin must always coincide with the tractor's
//! fifth-wheel plate:
//!
//! ```text
//!   x₂ + L·sin θ₂ = x₁ − h·sin θ₁
//!   z₂ + L·cos θ₂ = z₁ − h·cos θ₁
//! ```
//!
//! where `L` is the trailer wheelbase and `h` the distance from the tractor's
//! rear axle to the fifth wheel. Differentiating gives the articulation rate
//!
//! ```text
//!   ψ̇ = ( v₁ / L ) · sin ψ − ( h / L ) · ω₁ · cos ψ ,      ψ = θ₁ − θ₂
//! ```
//!
//! which is what the backing-arc predictor integrates. The **jackknife alarm**
//! fires the moment `|ψ|` passes 72°: beyond that, the trailer's rear tyres are
//! scrubbing sideways faster than steering input can recover them.
//!
//! The **zero-moment point (ZMP)** of the crane solve is the weighted average of
//! every mass in the system, projected onto the ground; the rig is stable while
//! that point stays inside the support polygon of tyre patches + outriggers.

use core::f32::consts::PI;

/// Jackknife alarm threshold in radians (72°).
pub const JACKKNIFE_LIMIT_RAD: f32 = 72.0 * PI / 180.0;

/// Gravity (m/s²) — matching `mathCore.js` exactly.
pub const G: f32 = 9.80665;

/// Wrap an angle into `(−π, π]`.
#[inline]
pub fn wrap_angle(a: f32) -> f32 {
    let mut x = (a + PI) % (2.0 * PI);
    if x < 0.0 {
        x += 2.0 * PI;
    }
    x - PI
}

/// A pose in the world XZ plane. `heading` is measured so that
/// `forward = (sin θ, cos θ)` — the convention used by every JS engine here.
#[derive(Debug, Clone, Copy, Default)]
pub struct Pose {
    pub x: f32,
    pub z: f32,
    pub heading: f32,
}

impl Pose {
    pub fn new(x: f32, z: f32, heading: f32) -> Pose {
        Pose { x, z, heading }
    }

    /// Forward unit vector.
    #[inline]
    pub fn forward(&self) -> (f32, f32) {
        (self.heading.sin(), self.heading.cos())
    }

    /// Advance the pose by a body velocity for `dt` seconds.
    pub fn integrate(&mut self, v_ms: f32, yaw_rate: f32, dt: f32) {
        self.heading = wrap_angle(self.heading + yaw_rate * dt);
        let (fx, fz) = self.forward();
        self.x += fx * v_ms * dt;
        self.z += fz * v_ms * dt;
    }
}

/// Bicycle-model yaw rate for a tractor with wheelbase `wb` at speed `v` and a
/// road-wheel angle `delta` (radians). Saturates at the friction limit so the
/// truck cannot pivot on the spot.
pub fn bicycle_yaw_rate(v_ms: f32, wheelbase_m: f32, delta_rad: f32, mu: f32) -> f32 {
    let wb = wheelbase_m.max(0.5);
    let kinematic = (v_ms / wb) * delta_rad.tan();
    // Lateral grip ceiling: a_lat = v · ω ≤ μ · g
    let max_yaw = if v_ms.abs() > 0.5 {
        (mu * G / v_ms.abs()).min(1.8)
    } else {
        1.8
    };
    kinematic.clamp(-max_yaw, max_yaw)
}

/// Fifth-wheel constraint: is the trailer's kingpin still on the plate?
/// Returns the residual distance (0 == perfectly coupled).
pub fn hitch_residual(tractor: &Pose, trailer: &Pose, trailer_wheelbase_m: f32, hitch_offset_m: f32) -> f32 {
    let (tfx, tfz) = trailer.forward();
    let kingpin_x = trailer.x + tfx * trailer_wheelbase_m;
    let kingpin_z = trailer.z + tfz * trailer_wheelbase_m;
    let (fx, fz) = tractor.forward();
    let plate_x = tractor.x - fx * hitch_offset_m;
    let plate_z = tractor.z - fz * hitch_offset_m;
    ((kingpin_x - plate_x).powi(2) + (kingpin_z - plate_z).powi(2)).sqrt()
}

/// Snap the trailer pose so the hitch constraint is exactly satisfied after an
/// integration step (prevents the pair from slowly separating).
pub fn resolve_hitch(tractor: &Pose, trailer: &mut Pose, trailer_wheelbase_m: f32, hitch_offset_m: f32) {
    let (fx, fz) = tractor.forward();
    let plate_x = tractor.x - fx * hitch_offset_m;
    let plate_z = tractor.z - fz * hitch_offset_m;
    let (tfx, tfz) = trailer.forward();
    trailer.x = plate_x - tfx * trailer_wheelbase_m;
    trailer.z = plate_z - tfz * trailer_wheelbase_m;
}

/// Articulation angle `ψ = θ₁ − θ₂`, wrapped to `(−π, π]`.
#[inline]
pub fn articulation(tractor_heading: f32, trailer_heading: f32) -> f32 {
    wrap_angle(tractor_heading - trailer_heading)
}

/// Articulation rate from the coupled kinematic model.
#[inline]
pub fn articulation_rate(v_ms: f32, yaw_rate: f32, psi: f32, trailer_wheelbase_m: f32, hitch_offset_m: f32) -> f32 {
    let l = trailer_wheelbase_m.max(1.0);
    (v_ms / l) * psi.sin() - (hitch_offset_m / l) * yaw_rate * psi.cos()
}

/// Jackknife severity 0..1 (1.0 == the 72° alarm threshold).
#[inline]
pub fn jackknife_severity(psi: f32) -> f32 {
    (psi.abs() / JACKKNIFE_LIMIT_RAD).min(1.0)
}

/// Predictive backing arc. Returns `Vec<(x, z, psi)>` sampled every `step_m`
/// metres along the predicted trailer path with the current steer held.
pub fn predict_backing_arc(
    tractor: &Pose,
    trailer: &Pose,
    tractor_speed_ms: f32,
    tractor_yaw_rate: f32,
    trailer_wheelbase_m: f32,
    hitch_offset_m: f32,
    steps: usize,
    step_m: f32,
) -> Vec<(f32, f32, f32)> {
    let mut out = Vec::with_capacity(steps);
    let mut heading = trailer.heading;
    let mut x = trailer.x;
    let mut z = trailer.z;
    let mut psi = articulation(tractor.heading, trailer.heading);
    let l = trailer_wheelbase_m.max(2.0);
    let dir = if tractor_speed_ms >= 0.0 { 1.0 } else { -1.0 };
    for _ in 0..steps {
        // Integrate the trailer's own yaw from the articulation rate.
        let yaw_accel = articulation_rate(tractor_speed_ms, tractor_yaw_rate, psi, l, hitch_offset_m);
        heading = wrap_angle(heading + yaw_accel * 0.18);
        x += heading.sin() * step_m * dir;
        z += heading.cos() * step_m * dir;
        psi = wrap_angle(tractor.heading - heading);
        out.push((x, z, psi));
    }
    out
}

/// Fifth-wheel coupling test used by the top-down hitch cam.
///
/// Returns `Ok(())` when the kingpin is within `tol_m` of the plate and the two
/// hulls are aligned within `max_angle_rad`; otherwise a human-readable reason.
pub fn try_hitch(
    tractor: &Pose,
    trailer: &Pose,
    trailer_wheelbase_m: f32,
    hitch_offset_m: f32,
    tol_m: f32,
    max_angle_rad: f32,
) -> Result<(), HitchError> {
    let residual = hitch_residual(tractor, trailer, trailer_wheelbase_m, hitch_offset_m);
    let angle_err = (tractor.heading - trailer.heading).abs().min(wrap_angle(tractor.heading - trailer.heading).abs());
    if residual >= tol_m {
        return Err(HitchError::TooFar {
            distance_m: residual - tol_m,
        });
    }
    if angle_err >= max_angle_rad {
        return Err(HitchError::Misaligned {
            angle_rad: angle_err,
        });
    }
    Ok(())
}

/// Why a coupling attempt failed.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum HitchError {
    TooFar { distance_m: f32 },
    Misaligned { angle_rad: f32 },
}

/// A point mass contributing to the ZMP solve.
#[derive(Debug, Clone, Copy)]
pub struct Mass {
    pub x: f32,
    pub z: f32,
    pub kg: f32,
}

/// Support polygon in the body frame (a convex quad: four tyre/outrigger lines).
#[derive(Debug, Clone, Copy)]
pub struct SupportPolygon {
    pub min_x: f32,
    pub max_x: f32,
    pub min_z: f32,
    pub max_z: f32,
}

impl SupportPolygon {
    /// Build from the truck's tyre patches, extended by deployed outriggers.
    pub fn for_truck(track_m: f32, wheelbase_m: f32, outriggers: usize) -> SupportPolygon {
        let half_track = track_m * 0.52;
        let front = -wheelbase_m * 0.5;
        let rear = wheelbase_m * 0.5 + 1.2;
        if outriggers >= 4 {
            let spread = (half_track.max(3.1)) + 0.35;
            let reach = front.abs().max(rear.abs()) + 0.6;
            SupportPolygon { min_x: -spread, max_x: spread, min_z: -reach, max_z: reach }
        } else if outriggers == 2 {
            let spread = half_track + 0.35;
            SupportPolygon { min_x: -spread, max_x: spread, min_z: front, max_z: rear + 0.6 }
        } else {
            SupportPolygon { min_x: -half_track, max_x: half_track, min_z: front, max_z: rear }
        }
    }

    /// Distance from the ZMP to the nearest support edge (negative == outside).
    pub fn margin(&self, zmp_x: f32, zmp_z: f32) -> f32 {
        let dx = (zmp_x - self.min_x).min(self.max_x - zmp_x);
        let dz = (zmp_z - self.min_z).min(self.max_z - zmp_z);
        dx.min(dz)
    }

    pub fn contains(&self, zmp_x: f32, zmp_z: f32) -> bool {
        zmp_x >= self.min_x && zmp_x <= self.max_x && zmp_z >= self.min_z && zmp_z <= self.max_z
    }
}

/// Zero-moment point: the mass-weighted centroid of every body in the system.
pub fn zmp(masses: &[Mass]) -> (f32, f32, f32) {
    let mut total = 0.0f32;
    let mut sx = 0.0f32;
    let mut sz = 0.0f32;
    for m in masses {
        total += m.kg;
        sx += m.x * m.kg;
        sz += m.z * m.kg;
    }
    if total <= 1e-3 {
        return (0.0, 0.0, 0.0);
    }
    (sx / total, sz / total, total)
}

/// Crane lift stability solve.
///
/// * `truck_kg`  — the bare rig
/// * `boom_kg`   — the knuckle-boom assembly
/// * `load_kg`   — whatever is on the hook
/// * `slew_rad`  — boom azimuth in the body frame
/// * `reach_m`   — current hook reach from the slew pivot
/// * `capacity_kg` — the manufacturer's rated capacity at that geometry
#[derive(Debug, Clone, Copy)]
pub struct LiftStability {
    pub zmp_x: f32,
    pub zmp_z: f32,
    pub total_kg: f32,
    pub margin_m: f32,
    pub utilisation: f32,
    pub tipping_load_kg: f32,
    pub safe: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn crane_stability(
    truck_kg: f32,
    boom_kg: f32,
    load_kg: f32,
    slew_rad: f32,
    reach_m: f32,
    capacity_kg: f32,
    polygon: &SupportPolygon,
    track_m: f32,
) -> LiftStability {
    let boom_reach = reach_m * 0.55;
    let masses = [
        Mass { x: 0.0, z: 0.0, kg: truck_kg },
        Mass { x: slew_rad.sin() * boom_reach, z: slew_rad.cos() * boom_reach, kg: boom_kg },
        Mass { x: slew_rad.sin() * reach_m, z: slew_rad.cos() * reach_m, kg: load_kg },
    ];
    let (zx, zz, total) = zmp(&masses);
    let margin = polygon.margin(zx, zz);
    let lever = reach_m.max(0.5);
    // Moment balance: the outrigger reaction can only resist so much overturning.
    let tipping_load_kg = (total * G * margin.max(0.0)) / (lever * G);
    let capacity_limited = capacity_kg.min(tipping_load_kg);
    let utilisation = if capacity_limited > 1.0 { load_kg / capacity_limited } else { 0.0 };
    LiftStability {
        zmp_x: zx,
        zmp_z: zz,
        total_kg: total,
        margin_m: margin,
        utilisation,
        tipping_load_kg,
        safe: margin > 0.0 && utilisation < 0.86 && zx.abs() < track_m * 0.72,
    }
}

/// A winch cable model: Kelvin–Voigt spring in parallel with a damper.
///
/// `tension = k · max(0, L_actual − L_spooled) + c · stretch_rate`
///
/// Synthetic rope stores less energy but stretches further, which is exactly
/// what the game's `synthetic` flag switches between.
pub struct KelvinVoigtCable {
    pub stiffness_n_per_m: f32,
    pub damping_ns_per_m: f32,
    pub capacity_n: f32,
    pub length_spooled_m: f32,
}

impl KelvinVoigtCable {
    pub fn steel(capacity_kn: f32) -> KelvinVoigtCable {
        KelvinVoigtCable {
            stiffness_n_per_m: 118_000.0,
            damping_ns_per_m: 5_200.0,
            capacity_n: capacity_kn * 1000.0,
            length_spooled_m: 0.0,
        }
    }

    pub fn synthetic(capacity_kn: f32) -> KelvinVoigtCable {
        KelvinVoigtCable {
            stiffness_n_per_m: 48_000.0,
            damping_ns_per_m: 2_600.0,
            capacity_n: capacity_kn * 1000.0,
            length_spooled_m: 0.0,
        }
    }

    /// Solve the cable tension for one frame.
    pub fn tension(&self, straight_line_m: f32, stretch_rate_m_s: f32, mass_kg_per_m: f32) -> f32 {
        let stretch = (straight_line_m - self.length_spooled_m).max(0.0);
        let sag_allowance = 0.5 * mass_kg_per_m * straight_line_m * G * 0.02;
        let elastic = self.stiffness_n_per_m * stretch + self.damping_ns_per_m * stretch_rate_m_s.max(0.0);
        (elastic - sag_allowance).max(0.0).min(self.capacity_n * 1.35)
    }
}

/// Tree uproot threshold: a healthy 42 kN tree anchor fails past that load.
pub const TREE_UPROOT_N: f32 = 42_000.0;

/// Should the anchor give way under this tension?
#[inline]
pub fn anchor_fails(anchor_strength_kn: f32, tension_n: f32) -> bool {
    tension_n > anchor_strength_kn * 1000.0 || tension_n > TREE_UPROOT_N && anchor_strength_kn <= 42.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use approx::assert_relative_eq;

    #[test]
    fn wrap_angle_is_stable_around_pi() {
        assert_relative_eq!(wrap_angle(PI + 0.1), -PI + 0.1, epsilon = 1e-5);
        assert_relative_eq!(wrap_angle(-PI - 0.1), PI - 0.1, epsilon = 1e-5);
        assert_relative_eq!(wrap_angle(0.0), 0.0);
    }

    #[test]
    fn bicycle_model_saturates_at_the_friction_limit() {
        // 2° of steer at 90 km/h would be physically impossible without grip.
        let yaw = bicycle_yaw_rate(25.0, 4.6, 6.0_f32.to_radians(), 0.92);
        assert!(yaw.abs() < 0.92 * G / 25.0 + 1e-4);
    }

    #[test]
    fn hitch_constraint_resolves_exactly() {
        let tractor = Pose::new(10.0, -20.0, 0.7);
        let mut trailer = Pose::new(3.0, -26.0, 0.55);
        resolve_hitch(&tractor, &mut trailer, 9.0, 3.2);
        let residual = hitch_residual(&tractor, &trailer, 9.0, 3.2);
        assert!(residual < 1e-3, "residual {residual}");
    }

    #[test]
    fn jackknife_alarm_at_72_degrees() {
        assert_relative_eq!(jackknife_severity(JACKKNIFE_LIMIT_RAD), 1.0, epsilon = 1e-4);
        assert!(jackknife_severity(JACKKNIFE_LIMIT_RAD * 1.4) <= 1.0);
        assert!(jackknife_severity(0.2) < 0.2);
    }

    #[test]
    fn backing_arc_follows_the_articulation_rate() {
        let tractor = Pose::new(0.0, 0.0, 0.0);
        let trailer = Pose::new(0.0, -9.0, 0.0);
        let arc = predict_backing_arc(&tractor, &trailer, 2.0, 0.15, 9.0, 3.2, 12, 1.3);
        assert_eq!(arc.len(), 12);
        // The path must actually move.
        assert!((arc[11].1 - arc[0].1).abs() > 4.0);
    }

    #[test]
    fn zmp_is_the_weighted_centroid() {
        let masses = [Mass { x: 0.0, z: 0.0, kg: 1000.0 }, Mass { x: 10.0, z: 0.0, kg: 1000.0 }];
        let (x, z, total) = zmp(&masses);
        assert_relative_eq!(x, 5.0);
        assert_relative_eq!(z, 0.0, epsilon = 1e-6);
        assert_relative_eq!(total, 2000.0);
    }

    #[test]
    fn crane_tips_when_the_load_leaves_the_polygon() {
        let poly = SupportPolygon::for_truck(2.24, 5.9, 4);
        let safe = crane_stability(24_300.0, 1_450.0, 1_000.0, 0.2, 4.0, 3_200.0, &poly, 2.24);
        let tipped = crane_stability(24_300.0, 1_450.0, 9_000.0, 0.2, 9.5, 3_200.0, &poly, 2.24);
        assert!(safe.utilisation < tipped.utilisation);
        assert!(tipped.margin_m < safe.margin_m);
    }

    #[test]
    fn synthetic_cable_is_softer_than_steel() {
        let steel = KelvinVoigtCable::steel(120.0);
        let synth = KelvinVoigtCable::synthetic(120.0);
        let t_steel = steel.tension(20.0, 0.4, 0.9);
        let t_synth = synth.tension(20.0, 0.4, 0.9);
        assert!(t_steel > t_synth);
    }

    #[test]
    fn tree_uproots_past_its_rating() {
        assert!(!anchor_fails(42.0, 30_000.0));
        assert!(anchor_fails(42.0, 45_000.0));
        assert!(!anchor_fails(60.0, 45_000.0));
    }
}
