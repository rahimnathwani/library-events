// Package event holds the normalized event shape every source produces and
// the per-system JSON files the scraper writes for the static frontend.
package event

import (
	"sort"
	"time"
	_ "time/tzdata" // CI runners and containers may lack a zoneinfo database
)

// TZ is the zone all Bay Area events are parsed and emitted in. Sources that
// publish bare wall-clock times are read in it; runners are usually UTC.
var TZ = mustLoadTZ()

func mustLoadTZ() *time.Location {
	loc, err := time.LoadLocation("America/Los_Angeles")
	if err != nil {
		panic(err)
	}
	return loc
}

// Event is one dated occurrence at one branch.
type Event struct {
	Title  string     `json:"title"`
	Start  time.Time  `json:"start"`
	End    *time.Time `json:"end,omitempty"`
	Branch string     `json:"branch"` // branch id, unique within the system
	URL    string     `json:"url"`
	Where  string     `json:"where,omitempty"`  // room or venue detail
	Status string     `json:"status,omitempty"` // "", "full", "cancelled"
	Cat    string     `json:"cat"`              // category key, see Categorize
	Aud    []string   `json:"aud,omitempty"`    // subset of kids, teens, adults
	Tags   []string   `json:"tags,omitempty"`   // source types/topics, searchable

	// Desc is the plain-text description. In the written file it is replaced
	// by DescIdx, an index into the file's shared Descs list, because
	// recurring events repeat the same text hundreds of times.
	Desc    string `json:"-"`
	DescIdx *int   `json:"d,omitempty"`
}

// Branch is one physical (or virtual) location of a library system.
type Branch struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// SystemFile is public/data/<system>.json.
type SystemFile struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	FetchedAt time.Time `json:"fetchedAt"`
	Branches  []Branch  `json:"branches"`
	Descs     []string  `json:"descs"`
	Events    []Event   `json:"events"`
}

// SystemSummary is one entry of public/data/index.json: enough for the
// library picker without downloading any events.
type SystemSummary struct {
	ID        string       `json:"id"`
	Name      string       `json:"name"`
	Short     string       `json:"short"`
	Site      string       `json:"site"`
	FetchedAt time.Time    `json:"fetchedAt"`
	Count     int          `json:"count"`
	Bytes     int          `json:"bytes"`           // size of the system file, for the picker
	Stale     bool         `json:"stale,omitempty"` // last scrape failed; serving the previous copy
	Error     string       `json:"error,omitempty"`
	Branches  []BranchStat `json:"branches"`
}

type BranchStat struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// Index is public/data/index.json.
type Index struct {
	GeneratedAt time.Time       `json:"generatedAt"`
	DaysAhead   int             `json:"daysAhead"`
	Categories  []CategoryDef   `json:"categories"`
	Systems     []SystemSummary `json:"systems"`
}

// Sort orders events by start, then title, then branch, so output files are
// stable between runs and diffs stay small.
func Sort(evs []Event) {
	sort.SliceStable(evs, func(i, j int) bool {
		a, b := evs[i], evs[j]
		if !a.Start.Equal(b.Start) {
			return a.Start.Before(b.Start)
		}
		if a.Title != b.Title {
			return a.Title < b.Title
		}
		return a.Branch < b.Branch
	})
}
