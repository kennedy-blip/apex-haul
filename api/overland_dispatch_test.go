package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The handler is the only public surface; these tests treat it as a black box
// and assert the JSON contract the PWA depends on.

func newRequest(method, target, body string) *http.Request {
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, target, nil)
	} else {
		r = httptest.NewRequest(method, target, strings.NewReader(body))
	}
	return r
}

func TestBannerWithoutQuery(t *testing.T) {
	SetResolution("128")
	rec := httptest.NewRecorder()
	Handler(rec, newRequest(http.MethodGet, "/api/overland_dispatch", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	var resp dispatchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("bad json: %v", err)
	}
	if !resp.OK || resp.Service != "apex-haul-overland-dispatch" {
		t.Fatalf("bad banner: %+v", resp)
	}
	if len(resp.Landmarks) != 8 {
		t.Fatalf("expected 8 landmarks, got %d", len(resp.Landmarks))
	}
	if resp.Route != nil {
		t.Fatal("a banner must not carry a route")
	}
}

func TestPlanStagingToBridge(t *testing.T) {
	SetResolution("160")
	rec := httptest.NewRecorder()
	Handler(rec, newRequest(http.MethodGet, "/api/overland_dispatch?from=staging&to=gorge_bridge", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var resp dispatchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("bad json: %v", err)
	}
	if resp.Route == nil || !resp.Route.OK {
		t.Fatalf("route missing: %+v", resp.Route)
	}
	if resp.Route.LengthM < 1500 || resp.Route.LengthM > 5000 {
		t.Fatalf("implausible length %.0f m", resp.Route.LengthM)
	}
	if resp.Quote == nil || resp.Quote.Quote <= 0 {
		t.Fatal("quote must carry a price")
	}
	if len(resp.Convoy) != 3 {
		t.Fatalf("expected 3 convoy legs, got %d", len(resp.Convoy))
	}
	if resp.Convoy[0].Role != "lead" {
		t.Fatalf("first rig must lead, got %q", resp.Convoy[0].Role)
	}
}

func TestPostBodySelectsThePair(t *testing.T) {
	SetResolution("128")
	rec := httptest.NewRecorder()
	Handler(rec, newRequest(http.MethodPost, "/api/overland_dispatch", `{"from":"depot","to":"quarry"}`))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	var resp dispatchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("bad json: %v", err)
	}
	if resp.From == nil || resp.From.ID != "depot" {
		t.Fatalf("from not echoed: %+v", resp.From)
	}
	if resp.To == nil || resp.To.ID != "quarry" {
		t.Fatalf("to not echoed: %+v", resp.To)
	}
}

func TestUnknownLandmarkIsA400(t *testing.T) {
	SetResolution("128")
	rec := httptest.NewRecorder()
	Handler(rec, newRequest(http.MethodGet, "/api/overland_dispatch?from=atlantis&to=depot", ""))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "unknown origin") {
		t.Fatalf("body: %s", rec.Body.String())
	}
}

func TestOptionsPreflight(t *testing.T) {
	rec := httptest.NewRecorder()
	Handler(rec, newRequest(http.MethodOptions, "/api/overland_dispatch", ""))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status %d", rec.Code)
	}
	if rec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatal("CORS header missing")
	}
}

func TestMethodNotAllowed(t *testing.T) {
	rec := httptest.NewRecorder()
	Handler(rec, newRequest(http.MethodDelete, "/api/overland_dispatch", ""))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status %d", rec.Code)
	}
}

func TestWarmupReportsTheBake(t *testing.T) {
	SetResolution("96")
	rec := httptest.NewRecorder()
	Handler(rec, newRequest(http.MethodGet, "/api/overland_dispatch?warmup=1", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("bad json: %v", err)
	}
	if body["ok"] != true {
		t.Fatalf("bad body: %+v", body)
	}
	if body["resolution"].(float64) != 96 {
		t.Fatalf("resolution override ignored: %+v", body["resolution"])
	}
}
