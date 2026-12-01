//! Micro-benchmark harness: `cargo run --release --example bench_pacejka`.
//!
//! Prints the per-call cost of the wheel solver so the JS mirror's budget
//! (`tests/smoke.mjs` asserts < 40 µs per wheel) has a native reference point.

use apex_overland::{bekker_sinkage, evaluate_wheel, mu_for_surface, Soil};
use std::time::Instant;

fn main() {
    let soils = [Soil::GRAVEL, Soil::MUD, Soil::PEAT, Soil::SNOW, Soil::SAND];
    let loads = [6_000.0f32, 12_000.0, 24_000.0, 36_000.0];
    let iterations = 1_000_000usize;

    println!("apex_overland {} — wheel solver micro-bench", apex_overland::VERSION);
    println!("{:<8} {:>12} {:>14} {:>12}", "soil", "load (N)", "sinkage (mm)", "ns / call");
    println!("{}", "-".repeat(50));

    let mut checksum = 0.0f32;
    for soil in soils {
        for load in loads {
            let started = Instant::now();
            let mut acc = 0.0f32;
            for i in 0..iterations {
                let slip = ((i % 200) as f32 / 200.0) - 0.35;
                let out = evaluate_wheel(load, 0.36, 0.95, slip, 0.05, 0.68, &soil, 12.0, 0.019);
                acc += out.tractive_n;
            }
            let elapsed = started.elapsed();
            checksum += acc;
            let nanos = elapsed.as_nanos() as f64 / iterations as f64;
            println!(
                "{:<8} {:>12.0} {:>14.2} {:>12.1}",
                soil_name(&soil),
                load,
                bekker_sinkage(load, 0.36, 0.95, &soil) * 1000.0,
                nanos
            );
        }
    }
    println!("\nmu table: {:?}", (0..10).map(mu_for_surface).collect::<Vec<_>>());
    println!("checksum {:.3} (prevents the optimiser from eliding the loop)", checksum);
}

fn soil_name(soil: &Soil) -> &'static str {
    if soil.k_c == Soil::GRAVEL.k_c { "gravel" }
    else if soil.k_c == Soil::MUD.k_c { "mud" }
    else if soil.k_c == Soil::PEAT.k_c { "peat" }
    else if soil.k_c == Soil::SNOW.k_c { "snow" }
    else { "sand" }
}
