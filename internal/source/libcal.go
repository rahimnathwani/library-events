package source

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"library-events/internal/event"
)

// Springshare LibCal: city libraries that run their calendar on LibCal answer
// a public AJAX list endpoint per calendar id:
//
//	https://<sub>.libcal.com/ajax/calendar/list?c=<cid>&date=0000-00-00&perpage=100&page=N
//
// date=0000-00-00 means "upcoming", but the list stops at about 240 events,
// which busy calendars reach within the 60-day window. Past that point the
// fetcher asks day by day (date=YYYY-MM-DD returns one day).
type LibCalConfig struct {
	Sub       string   // subdomain, e.g. "sunnyvale"
	Calendars []int    // calendar ids ("c=" values)
	Branches  []Branch // first is the default; others matched by keyword
}

// Branch maps keywords found in an event's campus or room to a branch.
type Branch struct {
	ID, Name string
	Keywords []string
}

func LibCal(id, name, short, site string, cfg LibCalConfig) System {
	return System{ID: id, Name: name, Short: short, Site: site,
		Fetch: func(ctx context.Context, w Window, _ Prev) (Result, error) {
			return fetchLibCal(ctx, "https://"+cfg.Sub+".libcal.com", cfg, w)
		},
	}
}

const libcalCap = 230 // total_results at or above this means the list was truncated

type libcalList struct {
	Total   int           `json:"total_results"`
	Results []libcalEvent `json:"results"`
}

type libcalEvent struct {
	ID          json.Number `json:"id"`
	Title       string      `json:"title"`
	Description string      `json:"description"` // HTML
	URL         string      `json:"url"`
	StartDT     string      `json:"startdt"` // local, "2026-12-05 10:30:00"
	EndDT       string      `json:"enddt"`
	AllDay      bool        `json:"all_day"`
	Location    string      `json:"location"`
	Campus      string      `json:"campus"`
	Online      bool        `json:"online_event"`
	Audiences   []struct {
		Name string `json:"name"`
	} `json:"audiences"`
	Categories []struct {
		Name string `json:"name"`
	} `json:"categories_arr"`
}

func fetchLibCal(ctx context.Context, base string, cfg LibCalConfig, w Window) (Result, error) {
	list := func(cid int, date string, page int) (*libcalList, error) {
		u := fmt.Sprintf("%s/ajax/calendar/list?c=%d&date=%s&perpage=100&page=%d", base, cid, date, page)
		body, err := get(ctx, u, map[string]string{"Accept": "application/json", "X-Requested-With": "XMLHttpRequest"})
		if err != nil {
			return nil, err
		}
		var l libcalList
		if err := json.Unmarshal(body, &l); err != nil {
			return nil, fmt.Errorf("libcal c=%d: %w", cid, err)
		}
		return &l, nil
	}

	byID := map[string]libcalEvent{}
	for _, cid := range cfg.Calendars {
		var got []libcalEvent
		total := 0
		for page := 1; page <= 5; page++ {
			l, err := list(cid, "0000-00-00", page)
			if err != nil {
				return Result{}, err
			}
			total = l.Total
			got = append(got, l.Results...)
			if len(l.Results) < 100 || len(got) >= l.Total {
				break
			}
		}
		if total >= libcalCap {
			// Truncated: fill from the last day the list reached (which may be
			// partial) to the window end, one day at a time.
			last := w.From
			for _, e := range got {
				if t, err := time.ParseInLocation("2006-01-02 15:04:05", e.StartDT, event.TZ); err == nil && t.After(last) && t.Before(w.To) {
					last = t
				}
			}
			var days []string
			for d := time.Date(last.Year(), last.Month(), last.Day(), 0, 0, 0, 0, event.TZ); d.Before(w.To); d = d.AddDate(0, 0, 1) {
				days = append(days, d.Format("2006-01-02"))
			}
			var mu sync.Mutex
			var firstErr error
			parallel(len(days), 3, func(i int) {
				l, err := list(cid, days[i], 1)
				mu.Lock()
				defer mu.Unlock()
				if err != nil {
					if firstErr == nil {
						firstErr = err
					}
					return
				}
				got = append(got, l.Results...)
			})
			if firstErr != nil {
				return Result{}, fmt.Errorf("libcal day fill: %w", firstErr)
			}
		}
		for _, e := range got {
			byID[e.ID.String()] = e
		}
	}

	branches := map[string]string{}
	var out []event.Event
	for _, e := range byID {
		start, err := time.ParseInLocation("2006-01-02 15:04:05", e.StartDT, event.TZ)
		if err != nil || !w.Contains(start) {
			continue
		}
		b := matchBranch(cfg.Branches, e.Campus+" | "+e.Location)
		if e.Online || strings.Contains(strings.ToLower(e.Location), "online") || strings.Contains(strings.ToLower(e.Location), "zoom") {
			b = Branch{ID: "online", Name: "Online"}
		}
		branches[b.ID] = b.Name

		var aud, cats []string
		for _, a := range e.Audiences {
			aud = append(aud, a.Name)
		}
		for _, c := range e.Categories {
			cats = append(cats, c.Name)
		}
		ev := event.Event{
			Title:  strings.TrimSpace(e.Title),
			Start:  start,
			Branch: b.ID,
			URL:    e.URL,
			Where:  strings.TrimSpace(e.Location),
			Desc:   stripHTML(e.Description),
			Aud:    event.Audiences(aud...),
			Tags:   dedupe(cats),
		}
		if end, err := time.ParseInLocation("2006-01-02 15:04:05", e.EndDT, event.TZ); err == nil && end.After(start) && !e.AllDay {
			ev.End = &end
		}
		ev.Cat = event.Categorize(ev.Title, cats...)
		out = append(out, ev)
	}
	event.Sort(out)
	return Result{Branches: sortedBranches(branches), Events: out}, nil
}

// matchBranch returns the first branch with a keyword in s (case-insensitive),
// or the first branch, which is the system's main library.
func matchBranch(bs []Branch, s string) Branch {
	s = strings.ToLower(s)
	for _, b := range bs {
		for _, k := range b.Keywords {
			if strings.Contains(s, strings.ToLower(k)) {
				return b
			}
		}
	}
	return bs[0]
}
