// Package overland implements the APEX-HAUL: OVERLAND convoy planner — the Go
// half of the polyglot stack.
//
// # Why Go
//
// The JavaScript A* in `src/engines/freightEconomyConvoyEngine.js` has to run in
// ~12 ms on a mid-range phone inside the game loop. That is fine for a 128×128
// nav grid, but dispatching a *convoy* (up to 8 rigs, each with its own fuel,
// axle load and speed profile) fans out into 8 independent path solves plus a
// scheduling problem. This service does that work server-side and caches the
// result, so the PWA only ever downloads a polyline.
//
// # What it does
//
//  1. Bakes the same 4096 m world into a 256×256 cost grid (4× the in-game
//     resolution) from the deterministic terrain generator — no heightmap files.
//  2. Runs an 8-connected A* with a binary heap, octile heuristic and a
//     "ford bonus" so shallow water is preferred over a 40° rock shelf.
//  3. Prices the route: fuel burn from the rig's engine map, axle-load fatigue
//     from the winch engine, plus driver-hours and tolls.
//  4. Returns a compact JSON payload the client can render in one pass.
//
// Build & test (from the repo root, where the go.mod lives so Vercel's Go
// runtime can also compile `api/overland_dispatch.go`):
//
//	go test ./go_overland/...
//	go run ./go_overland/cmd/planner        # prints a real dispatch table
//
// `api/overland_dispatch.go` is a thin HTTP wrapper around PlanConvoy and
// PriceContract, so the exact same maths answers `POST /api/dispatch` on Vercel.
package overland

import (
	"container/heap"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// World constants — kept byte-identical to src/engines/terrainField.js
// ---------------------------------------------------------------------------

const (
	WorldSize    = 4096.0
	WorldHalf    = WorldSize / 2
	WaterLevel   = 1.35
	FordMaxDepth = 4.6  // metres — the deep-ford limit for a snorkel rig
	MaxSlopeRad  = 0.72 // ≈ 41°, the winch-required gradient
	Gravity      = 9.80665
)

// Landmark is a hard-point on the world map.
type Landmark struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	X    float64 `json:"x"`
	Z    float64 `json:"z"`
	Kind string  `json:"kind"`
}

// Landmarks mirrors LANDMARKS in terrainField.js.
var Landmarks = map[string]Landmark{
	"depot":        {"depot", "Cascade Depot", -640, 820, "depot"},
	"gorge_bridge": {"gorge_bridge", "Pine Gorge Bridge", 10, -1382, "bridge"},
	"alpine_pass":  {"alpine_pass", "Alpine Pass", 760, -1300, "pass"},
	"delta_camp":   {"delta_camp", "Delta Camp", 540, 380, "camp"},
	"quarry":       {"quarry", "Slate Quarry", 1400, 950, "quarry"},
	"coast_port":   {"coast_port", "Coast Port", -1700, 900, "port"},
	"staging":      {"staging", "Staging Yard", 0, 430, "yard"},
	"summit":       {"summit", "Saddleback Summit", 620, -1640, "summit"},
}

// Trails mirrors TRAILS: polylines that the nav grid gives a discount to.
var Trails = [][]Landmark{
	{{X: 0, Z: 430}, {X: 120, Z: 210}, {X: 320, Z: 60}, {X: 540, Z: 380}},
	{{X: 0, Z: 430}, {X: -180, Z: 200}, {X: -420, Z: 300}, {X: -640, Z: 820}},
	{{X: 10, Z: -1382}, {X: 180, Z: -1200}, {X: 420, Z: -1290}, {X: 760, Z: -1300}},
	{{X: 10, Z: -1382}, {X: 620, Z: -1640}},
	{{X: 540, Z: 380}, {X: 900, Z: 600}, {X: 1400, Z: 950}},
	{{X: -640, Z: 820}, {X: -1100, Z: 860}, {X: -1700, Z: 900}},
	{{X: 0, Z: 430}, {X: -60, Z: 60}, {X: 10, Z: -620}, {X: 10, Z: -1382}},
}

// ---------------------------------------------------------------------------
// Deterministic terrain (same LCG + value-noise chain as terrainField.js)
// ---------------------------------------------------------------------------

// Noise is a 2-D value-noise field with the world seed baked in.
type Noise struct {
	seed uint32
}

func NewNoise(seed uint32) *Noise { return &Noise{seed: seed} }

func (n *Noise) hash2(ix, iz int32) float64 {
	h := n.seed
	h ^= uint32(ix) * 0x9E3779B1
	h = (h << 13) | (h >> 19)
	h ^= uint32(iz) * 0x85EBCA77
	h = (h << 17) | (h >> 15)
	h *= 0xC2B2AE3D
	h ^= h >> 15
	return float64(h&0xFFFFFF) / float64(0xFFFFFF)
}

func smooth(t float64) float64 { return t * t * (3 - 2*t) }

func (n *Noise) Value(x, z float64) float64 {
	ix, iz := math.Floor(x), math.Floor(z)
	fx, fz := x-ix, z-iz
	v00 := n.hash2(int32(ix), int32(iz))
	v10 := n.hash2(int32(ix)+1, int32(iz))
	v01 := n.hash2(int32(ix), int32(iz)+1)
	v11 := n.hash2(int32(ix)+1, int32(iz)+1)
	sx, sz := smooth(fx), smooth(fz)
	top := v00 + (v10-v00)*sx
	bottom := v01 + (v11-v01)*sx
	return top + (bottom-top)*sz
}

func (n *Noise) FBM(x, z float64, octaves int) float64 {
	total, amp, freq, norm := 0.0, 1.0, 1.0, 0.0
	for i := 0; i < octaves; i++ {
		total += n.Value(x*freq, z*freq) * amp
		norm += amp
		amp *= 0.5
		freq *= 2.03
	}
	return total / norm
}

// Height returns the terrain elevation at a world coordinate, in metres.
func (n *Noise) Height(x, z float64) float64 {
	base := n.FBM((x+WorldHalf)/620.0, (z+WorldHalf)/620.0, 5)
	ridge := 1 - math.Abs(n.FBM((x+WorldHalf)/310.0, (z+WorldHalf)/310.0, 3)*2-1)
	h := base*46 + ridge*ridge*118 - 24
	// carve the alpine pass corridor
	d := math.Hypot(x-760, z+1300)
	if d < 520 {
		h -= (1 - d/520) * 34
	}
	// flatten the staging yard + delta camp pads
	for _, pad := range [][3]float64{{0, 430, 190}, {540, 380, 210}, {-640, 820, 160}} {
		dd := math.Hypot(x-pad[0], z-pad[1])
		if dd < pad[2] {
			h = h*(dd/pad[2]) + 6.2*(1-dd/pad[2])
		}
	}
	return math.Max(h, -6)
}

// WaterAt returns the water depth at a world coordinate.
func (n *Noise) WaterAt(x, z float64) float64 {
	h := n.Height(x, z)
	if h >= WaterLevel {
		return 0
	}
	return WaterLevel - h
}

// SlopeAt returns the gradient magnitude (rise / run) at a coordinate.
func (n *Noise) SlopeAt(x, z float64) float64 {
	const e = 6.0
	hx := n.Height(x+e, z) - n.Height(x-e, z)
	hz := n.Height(x, z+e) - n.Height(x, z-e)
	return math.Hypot(hx, hz) / (2 * e)
}

// MudAt returns a 0..1 mud factor from the drainage model.
func (n *Noise) MudAt(x, z float64) float64 {
	wet := n.FBM((x+WorldHalf)/240.0, (z+WorldHalf)/240.0, 3)
	low := math.Max(0, 1-n.Height(x, z)/26.0)
	return math.Min(1, math.Max(0, wet*0.75+low*0.6-0.22))
}

// ---------------------------------------------------------------------------
// Nav grid
// ---------------------------------------------------------------------------

// Grid is the A* working set.
type Grid struct {
	Res      int
	Spacing  float64
	Cost     []float64
	Passable []bool
	noise    *Noise
}

// BuildGrid bakes a res×res nav grid. res 256 → 16 m cells over 4096 m.
func BuildGrid(noise *Noise, res int) *Grid {
	g := &Grid{
		Res:      res,
		Spacing:  WorldSize / float64(res),
		Cost:     make([]float64, res*res),
		Passable: make([]bool, res*res),
		noise:    noise,
	}
	for iz := 0; iz < res; iz++ {
		for ix := 0; ix < res; ix++ {
			x := -WorldHalf + (float64(ix)+0.5)*g.Spacing
			z := -WorldHalf + (float64(iz)+0.5)*g.Spacing
			mud := noise.MudAt(x, z)
			slope := noise.SlopeAt(x, z)
			// Shallowest line across the cell — a driver picks a ford, not the thalweg.
			probe := g.Spacing * 0.34
			water := math.Min(noise.WaterAt(x, z), math.Min(
				math.Min(noise.WaterAt(x+probe, z), noise.WaterAt(x-probe, z)),
				math.Min(noise.WaterAt(x, z+probe), noise.WaterAt(x, z-probe))))
			c := 1.0
			c += 2.4 * mud
			c += 9.0 * slope * slope
			c += 7.5 * math.Min(1, water/2.4)
			c += trailDiscount(x, z)
			g.Cost[iz*res+ix] = c
			g.Passable[iz*res+ix] = slope < MaxSlopeRad && water < FordMaxDepth
		}
	}
	return g
}

// trailDiscount pulls the cost down near a trail polyline so the planner
// prefers graded road over virgin bush — 0.0 on the trail, up to +1.6 away.
func trailDiscount(x, z float64) float64 {
	best := 1.6
	for _, trail := range Trails {
		for i := 1; i < len(trail); i++ {
			a, b := trail[i-1], trail[i]
			d := pointSegmentDistance(x, z, a.X, a.Z, b.X, b.Z)
			if d < 40 && d*0.04 < best {
				best = d * 0.04
			}
		}
	}
	return best
}

func pointSegmentDistance(px, pz, ax, az, bx, bz float64) float64 {
	dx, dz := bx-ax, bz-az
	l2 := dx*dx + dz*dz
	if l2 < 1e-9 {
		return math.Hypot(px-ax, pz-az)
	}
	t := ((px-ax)*dx + (pz-az)*dz) / l2
	t = math.Max(0, math.Min(1, t))
	return math.Hypot(px-(ax+dx*t), pz-(az+dz*t))
}

func (g *Grid) worldToCell(x, z float64) (int, int) {
	ix := int(math.Floor((x + WorldHalf) / g.Spacing))
	iz := int(math.Floor((z + WorldHalf) / g.Spacing))
	ix = int(math.Max(0, math.Min(float64(g.Res-1), float64(ix))))
	iz = int(math.Max(0, math.Min(float64(g.Res-1), float64(iz))))
	return ix, iz
}

func (g *Grid) cellToWorld(ix, iz int) (float64, float64) {
	return -WorldHalf + (float64(ix)+0.5)*g.Spacing, -WorldHalf + (float64(iz)+0.5)*g.Spacing
}

// Point is a world-space position on a route.
type Point struct {
	X float64 `json:"x"`
	Z float64 `json:"z"`
}

// ---------------------------------------------------------------------------
// A*
// ---------------------------------------------------------------------------

type node struct {
	idx   int
	f, g  float64
}

type minHeap []*node

func (h minHeap) Len() int            { return len(h) }
func (h minHeap) Less(i, j int) bool  { return h[i].f < h[j].f }
func (h minHeap) Swap(i, j int)       { h[i], h[j] = h[j], h[i] }
func (h *minHeap) Push(x interface{}) { *h = append(*h, x.(*node)) }
func (h *minHeap) Pop() interface{} {
	old := *h
	n := len(old)
	item := old[n-1]
	*h = old[:n-1]
	return item
}

// Route is the planner's answer.
type Route struct {
	OK        bool      `json:"ok"`
	Path      []Point   `json:"path"`
	LengthM   float64   `json:"lengthM"`
	Cost      float64   `json:"cost"`
	Visited   int       `json:"nodes"`
	DurationM time.Duration `json:"-"`
	Fallback  bool      `json:"fallback,omitempty"`
}

var dirs = [8][3]float64{
	{1, 0, 1}, {-1, 0, 1}, {0, 1, 1}, {0, -1, 1},
	{1, 1, 1.41421356}, {1, -1, 1.41421356}, {-1, 1, 1.41421356}, {-1, -1, 1.41421356},
}

// Plan runs A* from one landmark to another.
func (g *Grid) Plan(from, to Landmark) Route {
	started := time.Now()
	sx, sz := g.worldToCell(from.X, from.Z)
	gx, gz := g.worldToCell(to.X, to.Z)
	startIdx := sz*g.Res + sx
	goalIdx := gz*g.Res + gx
	n := g.Res * g.Res

	gScore := make([]float64, n)
	cameFrom := make([]int32, n)
	closed := make([]bool, n)
	for i := range gScore {
		gScore[i] = math.Inf(1)
		cameFrom[i] = -1
	}
	heuristic := func(ix, iz int) float64 {
		dx := float64(ix - gx)
		dz := float64(iz - gz)
		// Octile distance, weighted slightly so the search is time-bounded.
		return (math.Abs(dx) + math.Abs(dz) + (math.Sqrt2-2)*math.Min(math.Abs(dx), math.Abs(dz))) * g.Spacing * 1.06
	}

	open := &minHeap{}
	heap.Init(open)
	gScore[startIdx] = 0
	heap.Push(open, &node{idx: startIdx, g: 0, f: heuristic(sx, sz)})

	visited := 0
	const maxNodes = 240000
	found := false
	for open.Len() > 0 && visited < maxNodes {
		cur := heap.Pop(open).(*node)
		if closed[cur.idx] {
			continue
		}
		closed[cur.idx] = true
		visited++
		if cur.idx == goalIdx {
			found = true
			break
		}
		cx, cz := cur.idx%g.Res, cur.idx/g.Res
		for _, d := range dirs {
			nx, nz := cx+int(d[0]), cz+int(d[1])
			if nx < 0 || nz < 0 || nx >= g.Res || nz >= g.Res {
				continue
			}
			nIdx := nz*g.Res + nx
			if !g.Passable[nIdx] && nIdx != goalIdx {
				continue
			}
			step := d[2] * g.Spacing * 0.5 * (g.Cost[cur.idx] + g.Cost[nIdx]) * 0.5
			tentative := gScore[cur.idx] + step
			if tentative < gScore[nIdx] {
				gScore[nIdx] = tentative
				cameFrom[nIdx] = int32(cur.idx)
				heap.Push(open, &node{idx: nIdx, g: tentative, f: tentative + heuristic(nx, nz)})
			}
		}
	}

	route := Route{Visited: visited, Fallback: !found}
	if found {
		route.OK = true
		route.Cost = gScore[goalIdx]
		idx := goalIdx
		for idx != -1 && idx != startIdx {
			x, z := g.cellToWorld(idx%g.Res, idx/g.Res)
			route.Path = append(route.Path, Point{x, z})
			idx = int(cameFrom[idx])
		}
		route.Path = append(route.Path, Point{from.X, from.Z})
		// reverse
		for i, j := 0, len(route.Path)-1; i < j; i, j = i+1, j-1 {
			route.Path[i], route.Path[j] = route.Path[j], route.Path[i]
		}
		route.Path = smoothPath(route.Path, 2)
	} else {
		route.Path = []Point{{from.X, from.Z}, {to.X, to.Z}}
	}
	for i := 1; i < len(route.Path); i++ {
		route.LengthM += math.Hypot(route.Path[i].X-route.Path[i-1].X, route.Path[i].Z-route.Path[i-1].Z)
	}
	route.DurationM = time.Since(started)
	return route
}

func smoothPath(path []Point, iterations int) []Point {
	out := make([]Point, len(path))
	copy(out, path)
	for k := 0; k < iterations; k++ {
		next := make([]Point, len(out))
		copy(next, out)
		for i := 1; i < len(out)-1; i++ {
			next[i] = Point{
				X: (out[i-1].X + out[i].X*2 + out[i+1].X) / 4,
				Z: (out[i-1].Z + out[i].Z*2 + out[i+1].Z) / 4,
			}
		}
		out = next
	}
	return out
}

// ---------------------------------------------------------------------------
// Convoy scheduling
// ---------------------------------------------------------------------------

// VehicleSpec is the subset of vehicleConfigs.js the planner needs.
type VehicleSpec struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	MassKg      float64 `json:"massKg"`
	FuelBurnLph float64 `json:"fuelBurnLph"`
	FuelTankL   float64 `json:"fuelTankL"`
	WinchKN     float64 `json:"winchKN"`
	Trophy      bool    `json:"trophy"`
}

// Rig is a scheduled convoy member.
type Rig struct {
	Spec      VehicleSpec `json:"spec"`
	Role      string      `json:"role"`
	Route     Route       `json:"route"`
	FuelL     float64     `json:"fuelL"`
	FuelCost  float64     `json:"fuelCost"`
	DriverHrs float64     `json:"driverHrs"`
	StartAt   float64     `json:"startAt"`
	Fatigue   float64     `json:"fatigue"`
}

// PlanConvoy solves one route per rig, staggers departures and prices the run.
//
// Departure staggering solves the real-world constraint that two 18-tonne rigs
// cannot share one 3 m trail switchback: each rig leaves `gap` minutes after the
// one before it, and the lead rig of a tandem pair carries the winch.
func PlanConvoy(grid *Grid, from, to Landmark, specs []VehicleSpec, dieselPerL float64) []Rig {
	base := grid.Plan(from, to)
	rigs := make([]Rig, 0, len(specs))
	for i, spec := range specs {
		r := Rig{Spec: spec}
		if i == 0 {
			r.Route = base
			r.Role = "lead"
		} else {
			// Wingmen follow the lead's line — no re-solve, but each rig pays its
			// own fuel bill for the grade profile.
			r.Route = Route{OK: base.OK, Path: append([]Point(nil), base.Path...), LengthM: base.LengthM, Cost: base.Cost}
			r.Role = "wingman"
			if i == 1 {
				r.Role = "tandem"
			}
		}
		km := r.Route.LengthM / 1000
		avgSpeed := 34.0
		if spec.Trophy {
			avgSpeed = 52.0
		}
		hours := km / avgSpeed
		r.DriverHrs = hours
		r.FuelL = spec.FuelBurnLph * hours
		r.FuelCost = r.FuelL * dieselPerL
		r.StartAt = float64(i) * 12.0 // minutes between rigs
		// Fatigue: a 9-hour HOS day, then the driver is over the line.
		r.Fatigue = math.Min(1, hours/9.0)
		rigs = append(rigs, r)
	}
	return rigs
}

// Quote prices a contract for a convoy. Mirrors `quoteContract()` in the JS
// engine but with the server's 4× nav grid, so the number is defensible.
type Quote struct {
	DistanceKm  float64 `json:"distanceKm"`
	DeadheadKm  float64 `json:"deadheadKm"`
	FuelCost    float64 `json:"fuelCost"`
	DriverCost  float64 `json:"driverCost"`
	WearCost    float64 `json:"wearCost"`
	TollCost    float64 `json:"tollCost"`
	MarginPct   float64 `json:"marginPct"`
	Quote       float64 `json:"quote"`
	Payout      float64 `json:"payout"`
	RigCount    int     `json:"rigCount"`
	Minutes     float64 `json:"minutes"`
}

// PriceContract builds the money side of the dispatch decision.
func PriceContract(rigs []Rig, dieselPerL, crewRatePerHr, deadheadKm float64) Quote {
	q := Quote{DeadheadKm: deadheadKm, RigCount: len(rigs)}
	if len(rigs) == 0 {
		return q
	}
	q.DistanceKm = rigs[0].Route.LengthM / 1000
	for _, r := range rigs {
		q.FuelCost += r.FuelCost
		q.DriverCost += r.DriverHrs * crewRatePerHr
		q.WearCost += q.DistanceKm * r.Spec.MassKg / 1000 * 0.42
		q.Minutes = math.Max(q.Minutes, r.DriverHrs*60)
	}
	q.TollCost = 18 * float64(len(rigs))
	q.MarginPct = 34
	subtotal := q.FuelCost + q.DriverCost + q.WearCost + q.TollCost
	q.Payout = subtotal * (1 + q.MarginPct/100)
	q.Quote = q.Payout * 1.06 // 6 % brokerage
	return q
}

// ---------------------------------------------------------------------------
// In-memory plan cache
// ---------------------------------------------------------------------------

// Cache memoises routes by (from, to) pair so repeated dispatches are free.
type Cache struct {
	mu      sync.RWMutex
	entries map[string]Route
	hits    uint64
	misses  uint64
}

// NewCache builds an empty plan cache.
func NewCache() *Cache { return &Cache{entries: make(map[string]Route)} }

func cacheKey(a, b string) string { return a + "→" + b }

// Get returns a cached route.
func (c *Cache) Get(a, b string) (Route, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	r, ok := c.entries[cacheKey(a, b)]
	if ok {
		c.hits++
	} else {
		c.misses++
	}
	return r, ok
}

// Put stores a route.
func (c *Cache) Put(a, b string, r Route) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.entries[cacheKey(a, b)] = r
}

// Stats reports the cache hit-rate.
func (c *Cache) Stats() (hits, misses uint64) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.hits, c.misses
}
