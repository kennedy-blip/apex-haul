# apex_overland — native physics core

The Rust half of **APEX-HAUL: OVERLAND**. This crate is the reference
implementation for the terrain-vehicle contact model; the ES2024 modules in
`src/engines/` are line-for-line mirrors of it, and `tests/smoke.mjs` diffs the
two implementations on a fixed grid of inputs so they can never drift.

| Module | Mirrors | What it proves |
| --- | --- | --- |
| `pacejka_tire_mud.rs` | `src/engines/pacejkaTireMud.js` | Pacejka Magic Formula, Bekker–Wong sinkage, Janosi–Hanamoto shear, CTIS patch geometry |
| `articulated_chassis.rs` | `src/engines/winchArticulatedTrailerEngine.js` | Fifth-wheel constraint, articulation rate, 72° jackknife alarm, ZMP crane stability, Kelvin–Voigt winch cable |

## Build

```sh
cargo test --release          # 19 invariant proofs, no external deps
cargo run --release --example bench_pacejka   # ns/wheel reference numbers
cargo build --release --features json          # JSON bridge for the Go planner
```

## WebAssembly

```sh
rustup target add wasm32-unknown-unknown
cargo build --release --target wasm32-unknown-unknown --features wasm
wasm-bindgen target/wasm32-unknown-unknown/release/apex_overland.wasm \
  --out-dir ../public/wasm --target web --no-typescript
```

WASM is an **optional accelerator**. The app detects
`/wasm/apex_overland_bg.wasm` with a `HEAD` probe at boot and silently keeps the
JS mirror if the module is missing — the PWA must work from a cold cache offline.

## Guarantees

* `#![forbid(unsafe_code)]` — no FFI casting, no raw pointers.
* Zero runtime dependencies in the default feature set.
* Every constant is shared with the JS mirror and checked by `cargo test`.
* `f32` throughout, so the WASM and JS paths round identically.

## The maths

### Pacejka Magic Formula

```text
y(s) = D · sin( C · atan( B·s − E·(B·s − atan(B·s)) ) )
```

`D = μ·Fz`, `C = 1.42`, `E = 0.88` for a loaded truck tyre; `B` comes from the
carcass stiffness (12 for the Kodiak's 37" all-terrain, 9.4 for the 44" swamper,
which squirms more before it bites).

### Bekker–Wong sinkage

Mean ground pressure form, the same algebra the JS uses:

```text
z₀ = ( 3·W / ( b·(3−n)·( k_c/b + k_φ )·√D ) ) ^ ( 2/(2n+1) )
```

For the 24 kN Kodiak front axle on saturated mud (`k_c 5.3`, `k_φ 480`,
`n 0.72`) that is **247 mm** of sinkage; on gravel it is 103 mm.

### Janosi–Hanamoto shear

```text
τ / τ_max = 1 − e^( −(l/K)·|κ| )
```

so a wheel only ever transmits the fraction of its Mohr–Coulomb strength that
the slip has actually mobilised — the physical reason a bogged truck cannot
"just floor it" out.

### Articulation

```text
ψ̇ = ( v / L )·sin ψ − ( h / L )·ω·cos ψ
```

with the jackknife alarm at `|ψ| = 72°` and the auto-detach winch at 2.6 m.
