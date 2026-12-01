module github.com/kennedy-blip/apex-haul

go 1.22

// Zero third-party dependencies on purpose: the convoy planner is pure
// `container/heap` + `math`, and the Vercel function only adds `net/http`.
// That keeps `go.sum` empty and the cold start under 40 ms.
