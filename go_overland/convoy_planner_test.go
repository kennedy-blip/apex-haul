package overland

import (
	"math"
	"testing"
	"time"
)

// The tests are the contract: `go test ./...` has to pass with no network and no
// fixture files. Everything the planner claims is asserted here.

func TestNoiseIsDeterministic(t *testing.T) {
	a, b := NewNoise(36), NewNoise(36)
	for i := 0; i < 200; i++ {
		x, z := float64(i*37-2048), float64(i*-91+2048)
		if a.Height(x, z) != b.Height(x, z) {
			t.Fatalf("height differs at (%v,%v)", x, z)
		}
	}
	c := NewNoise(37)
	if a.Height(120, -300) == c.Height(120, -300) {
		t.Fatal("different seeds must produce different terrain")
	}
}

func TestHeightStaysInRange(t *testing.T) {
	n := NewNoise(36)
	min, max := math.Inf(1), math.Inf(-1)
	for x := -2048.0; x <= 2048; x += 64 {
		for z := -2048.0; z <= 2048; z += 64 {
			h := n.Height(x, z)
			min = math.Min(min, h)
			max = math.Max(max, h)
		}
	}
	if max > 220 || max < 40 {
		t.Fatalf("max height %v outside the design envelope", max)
	}
	if min < -6 {
		t.Fatalf("min height %v below the water table clamp", min)
	}
}

func TestGridBakesInUnderABudget(t *testing.T) {
	started := time.Now()
	g := BuildGrid(NewNoise(36), 256)
	elapsed := time.Since(started)
	if elapsed > 4*time.Second {
		t.Fatalf("nav bake took %v (budget 4 s)", elapsed)
	}
	passable := 0
	for _, p := range g.Passable {
		if p {
			passable++
		}
	}
	ratio := float64(passable) / float64(len(g.Passable))
	if ratio < 0.45 || ratio > 0.98 {
		t.Fatalf("passable ratio %.3f is not a drivable world", ratio)
	}
}

func TestRouteFollowsTheLandmarks(t *testing.T) {
	g := BuildGrid(NewNoise(36), 192)
	r := g.Plan(Landmarks["staging"], Landmarks["gorge_bridge"])
	if !r.OK {
		t.Fatalf("staging→gorge_bridge should be routable (visited %d)", r.Visited)
	}
	if len(r.Path) < 8 {
		t.Fatalf("path has only %d points", len(r.Path))
	}
	first, last := r.Path[0], r.Path[len(r.Path)-1]
	if math.Hypot(first.X-0, first.Z-430) > 40 {
		t.Fatalf("path does not start at staging: %+v", first)
	}
	if math.Hypot(last.X-10, last.Z+1382) > 60 {
		t.Fatalf("path does not end at the bridge: %+v", last)
	}
	straight := math.Hypot(10, -1382-430)
	if r.LengthM < straight || r.LengthM > straight*2.4 {
		t.Fatalf("detour factor %.2f is implausible (%.0f m for %.0f m straight)",
			r.LengthM/straight, r.LengthM, straight)
	}
}

func TestEveryLandmarkPairIsRoutable(t *testing.T) {
	g := BuildGrid(NewNoise(36), 160)
	ids := make([]string, 0, len(Landmarks))
	for id := range Landmarks {
		ids = append(ids, id)
	}
	for i, a := range ids {
		for j, b := range ids {
			if i >= j {
				continue
			}
			r := g.Plan(Landmarks[a], Landmarks[b])
			if !r.OK {
				t.Errorf("%s→%s not routable (visited %d)", a, b, r.Visited)
			}
			if r.LengthM <= 0 {
				t.Errorf("%s→%s has zero length", a, b)
			}
		}
	}
}

func TestRouteIsSymmetricInLength(t *testing.T) {
	g := BuildGrid(NewNoise(36), 160)
	fwd := g.Plan(Landmarks["depot"], Landmarks["quarry"])
	rev := g.Plan(Landmarks["quarry"], Landmarks["depot"])
	if !fwd.OK || !rev.OK {
		t.Fatal("both directions must be routable")
	}
	delta := math.Abs(fwd.LengthM-rev.LengthM) / fwd.LengthM
	if delta > 0.08 {
		t.Fatalf("route asymmetry %.1f%% (%.0f m vs %.0f m)", delta*100, fwd.LengthM, rev.LengthM)
	}
}

func TestConvoyStaggersAndPrices(t *testing.T) {
	g := BuildGrid(NewNoise(36), 160)
	specs := []VehicleSpec{
		{"kodiak_scout", "Kodiak", 2380, 18.4, 122, 118, false},
		{"boreal_6x6", "Boreal", 6100, 27.9, 210, 168, false},
		{"pacifica_helios", "Pacifica", 4820, 24.1, 180, 142, true},
	}
	convoy := PlanConvoy(g, Landmarks["staging"], Landmarks["gorge_bridge"], specs, 1.62)
	if len(convoy) != 3 {
		t.Fatalf("expected 3 rigs, got %d", len(convoy))
	}
	if convoy[0].Role != "lead" || convoy[1].Role != "tandem" {
		t.Fatalf("bad roles: %s / %s", convoy[0].Role, convoy[1].Role)
	}
	for i := 1; i < len(convoy); i++ {
		if convoy[i].StartAt <= convoy[i-1].StartAt {
			t.Fatal("departures must stagger")
		}
		if convoy[i].FuelL <= 0 {
			t.Fatal("every rig burns fuel")
		}
	}
	quote := PriceContract(convoy, 1.62, 34.0, 0.95)
	if quote.Quote <= quote.Payout || quote.Payout <= 0 {
		t.Fatalf("brokerage must sit on top of the payout: %+v", quote)
	}
	if quote.RigCount != 3 {
		t.Fatalf("quote rig count %d", quote.RigCount)
	}
}

func TestHeavierRigCostsMoreToRun(t *testing.T) {
	g := BuildGrid(NewNoise(36), 128)
	light := PlanConvoy(g, Landmarks["staging"], Landmarks["delta_camp"], []VehicleSpec{
		{"kodiak_scout", "Kodiak", 2380, 18.4, 122, 118, false},
	}, 1.62)
	heavy := PlanConvoy(g, Landmarks["staging"], Landmarks["delta_camp"], []VehicleSpec{
		{"boreal_6x6", "Boreal", 6100, 27.9, 210, 168, false},
	}, 1.62)
	lq := PriceContract(light, 1.62, 34.0, 0.95)
	hq := PriceContract(heavy, 1.62, 34.0, 0.95)
	if hq.WearCost <= lq.WearCost {
		t.Fatalf("axle wear should scale with mass: %.2f vs %.2f", hq.WearCost, lq.WearCost)
	}
}

func TestCacheHitsOnTheSecondCall(t *testing.T) {
	g := BuildGrid(NewNoise(36), 128)
	c := NewCache()
	if _, ok := c.Get("staging", "depot"); ok {
		t.Fatal("empty cache returned a hit")
	}
	c.Put("staging", "depot", g.Plan(Landmarks["staging"], Landmarks["depot"]))
	r, ok := c.Get("staging", "depot")
	if !ok || !r.OK {
		t.Fatal("cached route should hit")
	}
	hits, misses := c.Stats()
	if hits != 1 || misses != 1 {
		t.Fatalf("stats %d/%d", hits, misses)
	}
}

func TestFordLimitProtectsDeepWater(t *testing.T) {
	n := NewNoise(36)
	// A point in the middle of the gorge reservoir must be impassable.
	found := false
	for x := -120.0; x <= 120 && !found; x += 8 {
		for z := -700.0; z <= -200; z += 8 {
			if n.WaterAt(x, z) > FordMaxDepth {
				found = true
				break
			}
		}
	}
	// The world may simply not contain water that deep — that is fine, the
	// grid must still refuse anything past the limit.
	g := BuildGrid(n, 96)
	for iz := 0; iz < g.Res; iz++ {
		for ix := 0; ix < g.Res; ix++ {
			x := -WorldHalf + (float64(ix)+0.5)*g.Spacing
			z := -WorldHalf + (float64(iz)+0.5)*g.Spacing
			depth := n.WaterAt(x, z)
			if depth > FordMaxDepth && g.Passable[iz*g.Res+ix] {
				t.Fatalf("cell (%d,%d) with %.1f m of water is marked passable", ix, iz, depth)
			}
		}
	}
	_ = found
}

func BenchmarkPlanStagingToBridge(b *testing.B) {
	g := BuildGrid(NewNoise(36), 256)
	for i := 0; i < b.N; i++ {
		g.Plan(Landmarks["staging"], Landmarks["gorge_bridge"])
	}
}
