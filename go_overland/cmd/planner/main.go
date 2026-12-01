// Command planner prints a real dispatch table from the convoy planner.
//
//	go run ./go_overland/cmd/planner
//	go run ./go_overland/cmd/planner -res 384 -from depot -to coast_port
//
// It is the CLI twin of `POST /api/dispatch`, deliberately sharing every line of
// planning code with the HTTP handler.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"sort"
	"time"

	"github.com/kennedy-blip/apex-haul/go_overland"
)

func main() {
	res := flag.Int("res", 256, "nav grid resolution (256 = 16 m cells)")
	fromID := flag.String("from", "staging", "origin landmark id")
	toID := flag.String("to", "gorge_bridge", "destination landmark id")
	seed := flag.Uint("seed", 36, "world seed")
	jsonOut := flag.Bool("json", false, "emit the API payload instead of a table")
	flag.Parse()

	from, ok := overland.Landmarks[*fromID]
	if !ok {
		fmt.Fprintf(os.Stderr, "unknown landmark %q\n", *fromID)
		os.Exit(2)
	}
	to, ok := overland.Landmarks[*toID]
	if !ok {
		fmt.Fprintf(os.Stderr, "unknown landmark %q\n", *toID)
		os.Exit(2)
	}

	noise := overland.NewNoise(uint32(*seed))
	started := time.Now()
	grid := overland.BuildGrid(noise, *res)
	if !*jsonOut {
		fmt.Printf("APEX-HAUL OVERLAND convoy planner — %dx%d nav bake in %v\n\n", *res, *res, time.Since(started))
	}

	specs := []overland.VehicleSpec{
		{ID: "kodiak_scout", Name: "Kodiak 4x4 Scout", MassKg: 2380, FuelBurnLph: 18.4, FuelTankL: 122, WinchKN: 118},
		{ID: "boreal_6x6", Name: "Boreal 6x6 Hauler", MassKg: 6100, FuelBurnLph: 27.9, FuelTankL: 210, WinchKN: 168},
		{ID: "pacifica_helios", Name: "Pacifica 8x8 Helios", MassKg: 4820, FuelBurnLph: 24.1, FuelTankL: 180, WinchKN: 142, Trophy: true},
	}

	cache := overland.NewCache()
	route, hit := cache.Get(from.ID, to.ID)
	if !hit {
		route = grid.Plan(from, to)
		cache.Put(from.ID, to.ID, route)
	}
	convoy := overland.PlanConvoy(grid, from, to, specs, 1.62)
	quote := overland.PriceContract(convoy, 1.62, 34.0, 0.95)

	if *jsonOut {
		payload := map[string]interface{}{
			"from":   from,
			"to":     to,
			"route":  map[string]interface{}{"points": len(route.Path), "lengthM": route.LengthM, "nodes": route.Visited, "ms": float64(route.DurationM.Microseconds()) / 1000},
			"convoy": convoy,
			"quote":  quote,
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(payload); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}

	fmt.Printf("%-14s → %-14s %6.2f km  %5d nodes  %6.2f ms  cached=%v\n\n",
		from.Name, to.Name, route.LengthM/1000, route.Visited,
		float64(route.DurationM.Microseconds())/1000, hit)

	sort.Slice(convoy, func(i, j int) bool { return convoy[i].StartAt < convoy[j].StartAt })
	fmt.Printf("Convoy of %d rigs → %.2f km, %.0f min, payout $%.0f (quote $%.0f)\n",
		len(convoy), quote.DistanceKm, quote.Minutes, quote.Payout, quote.Quote)
	for _, r := range convoy {
		fmt.Printf("  %-22s %-8s start +%4.0f min  %5.1f L  $%7.2f  fatigue %.0f%%\n",
			r.Spec.Name, r.Role, r.StartAt, r.FuelL, r.FuelCost, r.Fatigue*100)
	}
	fmt.Printf("\nbreakdown: fuel $%.2f · crew $%.2f · wear $%.2f · tolls $%.2f · margin %.0f%%\n",
		quote.FuelCost, quote.DriverCost, quote.WearCost, quote.TollCost, quote.MarginPct)
}
