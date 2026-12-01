//! `cargo bench` harness for the articulation solver.
//!
//! Nightly-only `#[bench]` is avoided on purpose: this file uses plain `std::time`
//! so `cargo run --release --bench dispatch_planner` works on stable.

use apex_overland::{predict_backing_arc, Pose};
use std::time::Instant;

fn main() {
    let tractor = Pose::new(0.0, 0.0, 0.4);
    let trailer = Pose::new(-3.0, -9.0, 0.22);
    let iterations = 200_000usize;

    let started = Instant::now();
    let mut last = 0.0f32;
    for i in 0..iterations {
        let yaw = 0.1 + (i % 40) as f32 * 0.005;
        let arc = predict_backing_arc(&tractor, &trailer, 4.0, yaw, 9.0, 3.2, 24, 1.5);
        last += arc.last().map(|p| p.2).unwrap_or(0.0);
    }
    let elapsed = started.elapsed();
    println!(
        "backing arc: {} iterations in {:?} → {:.0} ns / 24-step arc",
        iterations,
        elapsed,
        elapsed.as_nanos() as f64 / iterations as f64
    );
    println!("checksum {last:.4}");
}
