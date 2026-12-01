// Package handler is the Vercel Go serverless entry point for
// **APEX-HAUL: OVERLAND**.
//
// It answers three routes under `/api/*`:
//
//	GET  /api/overland_dispatch              → service banner + world summary
//	POST /api/overland_dispatch              → convoy plan + live quote
//	GET  /api/overland_dispatch?from=…&to=…  → same, as a shareable link
//
// The handler is intentionally thin: every number it returns comes from
// `go_overland` (the same package the CLI and the Go tests use). Nothing here
// touches the network, a database or an environment secret, so a cold start is
// a single nav-grid bake (~16 ms at 256², tuned by `RESOLUTION`).
package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	overland "github.com/kennedy-blip/apex-haul/go_overland"
)

// World seed — the same 36 the PWA ships with (`BUILD.day`).
const worldSeed = 36

// RESOLUTION is overridable per-deployment; 256 = 16 m cells is the sweet spot
// between A* precision and a sub-50 ms cold start.
const defaultResolution = 256

// Rig fleet the dispatcher will schedule. Mirrors the drivable roster in
// `src/engines/vehicleConfigs.js` (mass, burn, tank, winch).
var fleet = []overland.VehicleSpec{
	{ID: "kodiak_scout", Name: "Kodiak 4x4 Scout", MassKg: 2380, FuelBurnLph: 18.4, FuelTankL: 122, WinchKN: 118},
	{ID: "boreal_6x6", Name: "Boreal 6x6 Hauler", MassKg: 6100, FuelBurnLph: 27.9, FuelTankL: 210, WinchKN: 168},
	{ID: "pacifica_helios", Name: "Pacifica 8x8 Helios", MassKg: 4820, FuelBurnLph: 24.1, FuelTankL: 180, WinchKN: 142, Trophy: true},
}

// Process-lifetime caches. Vercel reuses a warm instance for minutes at a time,
// so baking the grid once per instance turns every later dispatch into a
// sub-millisecond cache read.
var (
	once     sync.Once
	grid     *overland.Grid
	cache    *overland.Cache
	bakedAt  time.Time
	bakeCost time.Duration
	initErr  error
)

func boot() {
	started := time.Now()
	noise := overland.NewNoise(worldSeed)
	grid = overland.BuildGrid(noise, resolution())
	cache = overland.NewCache()
	bakeCost = time.Since(started)
	bakedAt = time.Now()
}

func resolution() int {
	if v := strings.TrimSpace(envResolution); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 64 && n <= 512 {
			return n
		}
	}
	return defaultResolution
}

// envResolution is populated from Vercel's RESOLUTION env var at deploy time.
// Kept as a package var so tests can override it without touching os.Getenv.
var envResolution = ""

// SetResolution overrides the nav-grid resolution before the first request.
// Used by `api/overland_dispatch_test.go` and by the deploy script.
func SetResolution(v string) { envResolution = v }

// dispatchResponse is the JSON contract the PWA's freight board consumes.
type dispatchResponse struct {
	OK        bool               `json:"ok"`
	Service   string             `json:"service"`
	Version   string             `json:"version"`
	Seed      int                `json:"seed"`
	Resolution int               `json:"resolution"`
	BakeMs    float64            `json:"bakeMs"`
	From      *overland.Landmark `json:"from,omitempty"`
	To        *overland.Landmark `json:"to,omitempty"`
	Route     *routeSummary      `json:"route,omitempty"`
	Convoy    []convoyLeg        `json:"convoy,omitempty"`
	Quote     *overland.Quote    `json:"quote,omitempty"`
	Landmarks []overland.Landmark `json:"landmarks,omitempty"`
	Ms        float64            `json:"ms"`
	Error     string             `json:"error,omitempty"`
}

type routeSummary struct {
	Points  int     `json:"points"`
	LengthM float64 `json:"lengthM"`
	Nodes   int     `json:"nodes"`
	MS      float64 `json:"ms"`
	OK      bool    `json:"ok"`
	Path    []overland.Point `json:"path,omitempty"`
}

type convoyLeg struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Role      string  `json:"role"`
	StartMin  float64 `json:"startMin"`
	FuelL     float64 `json:"fuelL"`
	FuelCost  float64 `json:"fuelCost"`
	DriverHrs float64 `json:"driverHrs"`
	Fatigue   float64 `json:"fatigue"`
}

// Handler is the Vercel entry point.
func Handler(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	once.Do(boot)

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=30, s-maxage=300")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

	switch r.Method {
	case http.MethodOptions:
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodGet, http.MethodPost:
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
		writeJSON(w, dispatchResponse{OK: false, Error: "use GET or POST"})
		return
	}

	resp := dispatchResponse{
		OK:         true,
		Service:    "apex-haul-overland-dispatch",
		Version:    "1.0.0",
		Seed:       worldSeed,
		Resolution: grid.Res,
		BakeMs:     ms(bakeCost),
		Landmarks:  landmarkList(),
	}

	// `?warmup=1` pays the nav bake without planning, so the PWA can prime the
	// serverless instance from the service-worker install step.
	if r.URL.Query().Get("warmup") == "1" {
		warmupResponse(w, started)
		return
	}

	// Origin / destination may come from the query string or a JSON body.
	fromID, toID := r.URL.Query().Get("from"), r.URL.Query().Get("to")
	if r.Method == http.MethodPost {
		var body struct {
			From string `json:"from"`
			To   string `json:"to"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&body); err == nil {
			if body.From != "" {
				fromID = body.From
			}
			if body.To != "" {
				toID = body.To
			}
		}
	}
	if fromID == "" && toID == "" {
		resp.Ms = ms(time.Since(started))
		writeJSON(w, resp)
		return
	}
	from, ok := overland.Landmarks[fromID]
	if !ok {
		w.WriteHeader(http.StatusBadRequest)
		writeJSON(w, dispatchResponse{OK: false, Error: fmt.Sprintf("unknown origin %q", fromID)})
		return
	}
	to, ok := overland.Landmarks[toID]
	if !ok {
		w.WriteHeader(http.StatusBadRequest)
		writeJSON(w, dispatchResponse{OK: false, Error: fmt.Sprintf("unknown destination %q", toID)})
		return
	}

	var route overland.Route
	if cached, hit := cache.Get(from.ID, to.ID); hit {
		route = cached
	} else {
		route = grid.Plan(from, to)
		cache.Put(from.ID, to.ID, route)
	}

	convoy := overland.PlanConvoy(grid, from, to, fleet, 1.62)
	quote := overland.PriceContract(convoy, 1.62, 34.0, 0.95)
	sort.Slice(convoy, func(i, j int) bool { return convoy[i].StartAt < convoy[j].StartAt })

	resp.From = &from
	resp.To = &to
	resp.Route = &routeSummary{
		Points:  len(route.Path),
		LengthM: route.LengthM,
		Nodes:   route.Visited,
		MS:      ms(route.DurationM),
		OK:      route.OK,
		Path:    route.Path,
	}
	resp.Quote = &quote
	for _, rig := range convoy {
		resp.Convoy = append(resp.Convoy, convoyLeg{
			ID:        rig.Spec.ID,
			Name:      rig.Spec.Name,
			Role:      rig.Role,
			StartMin:  rig.StartAt,
			FuelL:     rig.FuelL,
			FuelCost:  rig.FuelCost,
			DriverHrs: rig.DriverHrs,
			Fatigue:   rig.Fatigue,
		})
	}
	resp.Ms = ms(time.Since(started))
	writeJSON(w, resp)
}

// warmupResponse reports the bake cost without planning anything. Used by the
// PWA's service-worker `install` step to pay the cold start off the critical path.
func warmupResponse(w http.ResponseWriter, started time.Time) {
	writeJSON(w, map[string]interface{}{
		"ok":            true,
		"resolution":    grid.Res,
		"bakeMs":        ms(bakeCost),
		"bakedAt":       bakedAt.UTC().Format(time.RFC3339),
		"landmarkCount": len(overland.Landmarks),
		"ms":            ms(time.Since(started)),
	})
}

func landmarkList() []overland.Landmark {
	out := make([]overland.Landmark, 0, len(overland.Landmarks))
	for _, l := range overland.Landmarks {
		out = append(out, l)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000.0 }

func writeJSON(w http.ResponseWriter, v interface{}) {
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}
