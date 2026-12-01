<div align="center">

# APEX-HAUL: OVERLAND

**A 60 FPS WebGL2 open-world heavy-truck simulator that runs on a phone, offline, in a dead zone.**

Pacejka Magic Formula tyres · Bekker–Wong terramechanics · articulated 18-wheeler physics ·
knuckle-boom crane stability · winch recovery · deformable terrain · ghost replay ·
five languages, one model

`1.0.0-build.36` · day 36 · Vue 3.5 · Rust · Go · Java · GLSL ES 3.00

</div>

---

## What this is

You are a heavy-haul driver in the Meru highlands. A 4096 × 4096 m world of gorge, alpine
switchbacks, mud bogs and a coast port, built from a deterministic terrain generator — no
heightmap files, no asset pipeline, no download wait. Everything is computed: the ruts your
tires cut, the mud that swallows a 44-inch swamper, the torque that reaches the ground, the
moment a knuckle-boom crane tips past its outrigger line.

The interesting part is not that it renders. It is that **the physics is the product**, and it
is implemented five times over in five languages that are checked against each other on every
commit.

| Language | Lives in | Does | Verified by |
| --- | --- | --- | --- |
| **Vue 3.5 + ES2024** | `src/` | the whole game: simulator, renderer, HUD, dispatcher, vault | 44 engine tests · 28 jsdom checks |
| **GLSL ES 3.00** | `src/shaders/` | 15 programs: PBR world + liquid-glass HUD | syntax lint · stage pairing · size budget |
| **Rust** | `rust-overland/` | the reference tyre + terramechanics + chassis solver, `cdylib` + WASM | 19 unit-test invariants · ABI probe |
| **Go 1.22** | `go_overland/`, `api/` | convoy A* planner + live freight pricing on Vercel | 10 planner tests · 6 handler tests |
| **Java 17** | `android/…/ai/arena/apexhaul/` | 200 Hz gyro fusion, firing-frequency haptics | contract checks · amplitude caps |

```sh
npm install
npm run dev        # http://0.0.0.0:5173
npm test           # engine contract + jsdom integration + smoke
npm run build      # production bundle + service-worker precache manifest
```

---

## The physics, and why it is written this way

### Pacejka Magic Formula

```text
y(s) = D · sin( C · atan( B·s − E·(B·s − atan(B·s)) ) )
```

`D = μ·Fz` with load sensitivity `(Fz/Fz₀)^−0.085` — a tyre loses grip as it is loaded, which
is why a fully-laden 6×6 brakes worse than the same truck empty. Longitudinal slip peaks at
**κ ≈ 0.37** for the shipped coefficients; past that the curve falls away and wheelspin stops
being useful. Every wheel runs through a **friction ellipse**, so a tyre using 90 % of its
grip to accelerate has only `√(1 − 0.81) ≈ 44 %` left to corner with.

That single equation is why the truck feels like a truck: it cannot brake and turn at the same
time, and applying throttle mid-corner pushes the nose wide.

### Bekker–Wong terramechanics

```text
z₀ = ( 3·W / ( b·(3−n)·( k_c/b + k_φ )·√D ) ) ^ ( 2/(2n+1) )
R_c = b · ( k_c/b + k_φ ) · z₀^(n+1) / (n+1)
```

A 24 kN front axle on saturated mud sinks **247 mm**; on gravel, **103 mm**. Sinkage is not
decoration — it feeds contact length, which feeds shear area, which caps the tractive force.
Run the numbers in `tests/engines.test.mjs`, or the Rust mirror in `cargo test`.

### Janosi–Hanamoto shear

```text
τ / τ_max = 1 − e^( −(l/K)·|κ| )
τ_max = c + σ·tan φ
```

The reason flooring a bogged truck digs it deeper: the soil can only hand back a fraction of its
Mohr–Coulomb strength, and spinning the wheel past that fraction just makes a longer rut.

### CTIS (central tyre inflation)

Deflating from 85 → 15 PSI widens the contact patch from **360 mm to 481 mm** (+34 %), and a
fully flat tyre reaches 549 mm (+52 %). More patch, less sinkage, more traction — the game's
single most useful control, exactly as on the real thing.

### Articulated chassis

```text
ψ̇ = ( v / L )·sin ψ − ( h / L )·ω·cos ψ
```

with a 72° jackknife alarm, a fifth-wheel constraint that is re-solved every step (the trailer
cannot slowly drift off its plate), and a ZMP stability solve that reports the crane's margin to
the tipping line in metres rather than as a boolean.

---

## The cockpit

| Station | What it does |
| --- | --- |
| **🛰️ Drive** | 3D viewport, five cameras (cab / chase / mudcam / top-down / cinematic), cab interior with dash gauges and wipers, live telemetry |
| **🪝 Winch** | 35 m cable scan, up to 3 snatch blocks, 42 kN tree-uproot limit, hydraulic crane with outrigger ZMP solve, fifth-wheel backing-arc predictor |
| **🛠️ Garage** | dyno pull, engine tune, tyre compound, paint, snorkel, fleet swap across five rigs |
| **📦 Freight** | eight contracts, live quotes, A* route planning over the 128² nav grid, convoy wingman orders |
| **🗺️ Studio** | nine terrain brushes, five obstacle types, 300 s black-box recorder, ghost replay, IndexedDB vault, QR map seed |
| **📱 APK** | probes the CDN for the signed package, verifies it against the SHA-256 sidecar, offers a QR link |
| **🧠 Inspector** | the polyglot audit: live TS compliance, the Vue reactive graph, engine step budget, the Rust/Go/Java/GLSL halves |

Plus a handset mode that swaps the desktop chrome for a driving wheel, pedals and a swipe-out
telemetry drawer — the same app, one `body` attribute apart.

---

## Offline first

A trail simulator that needs signal is a joke. The service worker precaches every hashed asset
at install and serves navigations **network-first with a 3 s timeout**, so a deploy reaches a
returning driver but a dead zone still boots the cockpit. The APK download and `/api/*` are
deliberately **never** cached: a stale quote is a lie and a stale package is worse.

The IndexedDB vault keeps five stores (replays, career, custom maps, garage builds, sync queue)
and falls back to memory when storage is denied — the app never blocks on a database.

---

## Build & ship

```sh
npm run build                 # vite build + sw precache manifest
npm run apk:bundle            # public/downloads/apex-haul-overland-v1.0.0.apk + sha256
node tools/build-apk-skeleton.mjs   # full Gradle project, no Android SDK needed
```

The **signed** APK comes from `.github/workflows/build-and-bundle-apk.yml`: it verifies the web
build, scaffolds the Android project, registers both native plugins in `MainActivity`, signs
with the release keystore from repository secrets, hashes the artifact and attaches it to the
`overland-v1.0.0` release. Without the secrets the workflow still runs and uploads an unsigned
debug build — forks can verify compilation, and nothing unsigned can reach the download path.

`npm run apk:bundle` without Gradle output produces a **preview bundle**: a valid archive with
the compiled web app, the Gradle skeleton and both plugins. The download modal labels it
`preview` and says so in the UI, because shipping a fake "installable" APK is how you lose a
user's trust once and forever.

---

## Testing

```sh
node tests/engines.test.mjs    # 44 physics invariants (node:test)
node tests/dom.test.mjs        # 28 checks: mounts the real App in jsdom, clicks everything
node tests/smoke.mjs           # 33 gates: hygiene, parity, shaders, CSS, artifacts, polyglot
npm test                       # all three
```

There is no browser and no GPU in CI. That is deliberate: the jsdom walk proves the app
**degrades honestly** — schematic HUD instead of a black screen, simulator badge instead of a
broken sensor, a real toast instead of a silent failure. WebGL2 geometry is validated
analytically; shaders are linted and parity-checked against their generated twins.

The smoke suite is the one that catches the expensive mistakes: a Rust constant drifting from
its JS mirror, a GLSL template literal leaking `${`, a theme missing `--bg-void`, an APK whose
sidecar hash no longer matches, a `tmp_*` harness left in the tree.

---

## Repo map

```text
src/
  engines/        vehicleConfigs · mathCore · terrainField · pacejkaTireMud
                  vehicleDynamicsEngine · openWorld3DRenderer
                  winchArticulatedTrailerEngine · dieselPowertrainAudioEngine
                  freightEconomyConvoyEngine · terrainWorldBuilderEngine
  composables/    useSimulationCore · useSpringPhysics · useRbac
                  useSensorGatekeeper · useVehicleInput
  components/     the eight stations (viewport, winch deck, garage, freight,
                  studio, handset HUD, APK modal, polyglot inspector)
  shaders/        overlandWorldPbr.glsl (8 programs) · liquidGlassHud.glsl (7)
  db/             IndexedDB vault, sync queue, dossier export
rust-overland/    pacejka_tire_mud · articulated_chassis · lib (C ABI) · wasm
go_overland/      convoy_planner (A*, economy, convoy scheduling) · cmd/planner
api/              overland_dispatch.go (Vercel function)
android/          the two hand-written Capacitor plugins
tools/            build-apk-skeleton · bundle-apk · precache-manifest · patch-mainactivity
tests/            engines.test · dom.test · smoke · client/ (mount harness)
```

---

## Licence

MIT. The physics is real; the mountain is fictional. Drive accordingly.

<div align="center"><sub>Built for the driver who reads the diff.</sub></div>
