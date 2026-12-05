package source

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"time"

	"library-events/internal/event"
)

// BiblioCommons Events serves every system on it from one JSON gateway:
//
//	https://gateway.bibliocommons.com/v2/libraries/<slug>/events?startDate=&endDate=&limit=100&page=N
//
// Each page carries the events plus every entity they reference (locations,
// audiences, types), so branch names never need hard-coding. The feed is
// grouped by series, not sorted by date, hence the startDate/endDate filter
// (which the gateway honors) instead of stopping at a horizon.
var biblioGateway = "https://gateway.bibliocommons.com/v2/libraries/"

// limit=200 returns HTTP 500 on deep pages; 100 paginates cleanly.
const biblioPageLimit = 100

type biblioPage struct {
	Events struct {
		Pagination struct {
			Pages int `json:"pages"`
			Count int `json:"count"`
		} `json:"pagination"`
	} `json:"events"`
	Entities struct {
		Events    map[string]biblioEvent `json:"events"`
		Locations map[string]struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"locations"`
		Audiences map[string]biblioNamed `json:"eventAudiences"`
		Types     map[string]biblioNamed `json:"eventTypes"`
		Programs  map[string]biblioNamed `json:"eventPrograms"`
	} `json:"entities"`
}

type biblioNamed struct {
	Name string `json:"name"`
}

type biblioEvent struct {
	ID         string `json:"id"`
	IsFull     bool   `json:"isFull"`
	Definition struct {
		Start            string   `json:"start"` // local wall clock, "2026-07-21T18:00"
		End              string   `json:"end"`
		Title            string   `json:"title"`
		Description      string   `json:"description"` // HTML
		BranchLocationID string   `json:"branchLocationId"`
		LocationDetails  string   `json:"locationDetails"`
		IsVirtual        bool     `json:"isVirtual"`
		IsCancelled      bool     `json:"isCancelled"`
		AudienceIDs      []string `json:"audienceIds"`
		TypeIDs          []string `json:"typeIds"`
		ProgramID        *string  `json:"programId"`
	} `json:"definition"`
}

// BiblioCommons returns a System backed by the gateway feed for slug, whose
// public event pages live at https://<slug>.bibliocommons.com/events/<id>.
func BiblioCommons(id, name, short, site, slug string) System {
	return System{
		ID: id, Name: name, Short: short, Site: site,
		Fetch: func(ctx context.Context, w Window, _ Prev) (Result, error) {
			return fetchBiblio(ctx, slug, w)
		},
	}
}

func fetchBiblio(ctx context.Context, slug string, w Window) (Result, error) {
	pageURL := func(page int) string {
		q := url.Values{
			"startDate": {w.From.Format("2006-01-02")},
			"endDate":   {w.To.Format("2006-01-02")},
			"limit":     {fmt.Sprint(biblioPageLimit)},
			"page":      {fmt.Sprint(page)},
		}
		return biblioGateway + slug + "/events?" + q.Encode()
	}
	fetch := func(page int) (*biblioPage, error) {
		body, err := get(ctx, pageURL(page), map[string]string{"Accept": "application/json"})
		if err != nil {
			return nil, err
		}
		var p biblioPage
		if err := json.Unmarshal(body, &p); err != nil {
			return nil, fmt.Errorf("page %d: %w", page, err)
		}
		return &p, nil
	}

	first, err := fetch(1)
	if err != nil {
		return Result{}, err
	}
	pages := []*biblioPage{first}
	if n := first.Events.Pagination.Pages; n > 1 {
		rest := make([]*biblioPage, n-1)
		errs := make([]error, n-1)
		parallel(n-1, 6, func(i int) { rest[i], errs[i] = fetch(i + 2) })
		for i, e := range errs {
			// A missing page silently drops ~100 events; better to fail the
			// system and keep serving the last complete copy.
			if e != nil {
				return Result{}, fmt.Errorf("page %d of %d: %w", i+2, n, e)
			}
		}
		pages = append(pages, rest...)
	}

	// Merge entities across pages; the same event can appear on two pages
	// if the feed shifts mid-scrape, so key by id.
	locs := map[string]string{}
	named := map[string]string{} // audience/type/program id -> name
	evs := map[string]biblioEvent{}
	for _, p := range pages {
		for id, l := range p.Entities.Locations {
			locs[id] = strings.TrimSpace(l.Name)
		}
		for _, m := range []map[string]biblioNamed{p.Entities.Audiences, p.Entities.Types, p.Entities.Programs} {
			for id, n := range m {
				named[id] = n.Name
			}
		}
		for id, e := range p.Entities.Events {
			evs[id] = e
		}
	}

	eventBase := "https://" + slug + ".bibliocommons.com/events/"
	branches := map[string]string{}
	var out []event.Event
	for _, e := range evs {
		d := e.Definition
		start, err := parseWallClock(d.Start)
		if err != nil || !w.Contains(start) {
			continue
		}
		branch, bname := d.BranchLocationID, locs[d.BranchLocationID]
		if branch == "" || bname == "" {
			branch, bname = "online", "Online"
			if !d.IsVirtual {
				branch, bname = "other", "Other locations"
			}
		}
		branches[branch] = bname

		var audNames, typeNames []string
		for _, id := range d.AudienceIDs {
			audNames = append(audNames, named[id])
		}
		for _, id := range d.TypeIDs {
			typeNames = append(typeNames, named[id])
		}
		if d.ProgramID != nil && named[*d.ProgramID] != "" {
			typeNames = append(typeNames, named[*d.ProgramID])
		}

		ev := event.Event{
			Title:  strings.TrimSpace(d.Title),
			Start:  start,
			Branch: branch,
			URL:    eventBase + e.ID,
			Where:  strings.TrimSpace(d.LocationDetails),
			Desc:   stripHTML(d.Description),
			Aud:    event.Audiences(audNames...),
			Tags:   dedupe(typeNames),
		}
		if end, err := parseWallClock(d.End); err == nil && !end.Before(start) {
			ev.End = &end
		}
		switch {
		case d.IsCancelled:
			ev.Status = "cancelled"
		case e.IsFull:
			ev.Status = "full"
		}
		ev.Cat = event.Categorize(ev.Title, typeNames...)
		out = append(out, ev)
	}
	event.Sort(out)
	return Result{Branches: sortedBranches(branches), Events: out}, nil
}

// parseWallClock reads a bare local timestamp ("2026-07-21T18:00", seconds
// optional) in Pacific time.
func parseWallClock(s string) (time.Time, error) {
	s = strings.TrimSpace(s)
	for _, layout := range []string{"2006-01-02T15:04", "2006-01-02T15:04:05"} {
		if t, err := time.ParseInLocation(layout, s, event.TZ); err == nil {
			return t, nil
		}
	}
	return time.Time{}, fmt.Errorf("unparseable time %q", s)
}

func dedupe(ss []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range ss {
		s = strings.TrimSpace(s)
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// sortedBranches turns an id->name map into a list sorted by name, with the
// synthetic online/other buckets last.
func sortedBranches(m map[string]string) []event.Branch {
	out := make([]event.Branch, 0, len(m))
	for id, name := range m {
		out = append(out, event.Branch{ID: id, Name: name})
	}
	last := func(id string) bool { return id == "online" || id == "other" }
	sort.Slice(out, func(i, j int) bool {
		if last(out[i].ID) != last(out[j].ID) {
			return !last(out[i].ID)
		}
		return out[i].Name < out[j].Name
	})
	return out
}
