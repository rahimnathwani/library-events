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

// LibraryCalendar (LibraryMarket, Drupal) has a public JSON feed of every
// event in a date range:
//
//	https://<host>/events/feed/json?start=YYYY-MM-DD&end=YYYY-MM-DD
//
// Without start/end it returns years of events, so always pass both.
func LibraryCalendar(id, name, short, site, host string) System {
	return System{ID: id, Name: name, Short: short, Site: site,
		Fetch: func(ctx context.Context, w Window, _ Prev) (Result, error) {
			return fetchLibraryCalendar(ctx, "https://"+host, w)
		},
	}
}

type lcEvent struct {
	ID              string `json:"id"`
	Title           string `json:"title"`
	Type            string `json:"type"` // lc_event, lc_closing, lc_reservation
	URL             string `json:"url"`
	StartDate       string `json:"start_date"` // local, "2026-12-05 11:00:00"
	EndDate         string `json:"end_date"`
	Description     string `json:"description"` // HTML
	ModerationState string `json:"moderation_state"`
	OnlineAddress   any    `json:"online_address"`
	// These are {id: name} objects, or [] when empty.
	Branch      json.RawMessage `json:"branch"`
	Room        json.RawMessage `json:"room"`
	ProgramType json.RawMessage `json:"program_type"`
	AgeGroup    json.RawMessage `json:"age_group"`
}

func fetchLibraryCalendar(ctx context.Context, base string, w Window) (Result, error) {
	q := url.Values{"start": {w.From.Format("2006-01-02")}, "end": {w.To.Format("2006-01-02")}}
	body, err := get(ctx, base+"/events/feed/json?"+q.Encode(), map[string]string{"Accept": "application/json"})
	if err != nil {
		return Result{}, err
	}
	var raw []lcEvent
	if err := json.Unmarshal(body, &raw); err != nil {
		return Result{}, fmt.Errorf("librarycalendar: %w", err)
	}

	branches := map[string]string{}
	var out []event.Event
	for _, e := range raw {
		if e.Type != "lc_event" {
			continue // room reservations and closures aren't events
		}
		start, err := time.ParseInLocation("2006-01-02 15:04:05", e.StartDate, event.TZ)
		if err != nil || !w.Contains(start) {
			continue
		}
		branch, bname := "online", "Online"
		if ids, names := idNames(e.Branch); len(ids) > 0 {
			branch, bname = ids[0], names[0]
		}
		branches[branch] = bname
		_, rooms := idNames(e.Room)
		_, types := idNames(e.ProgramType)
		_, ages := idNames(e.AgeGroup)

		ev := event.Event{
			Title:  strings.TrimSpace(e.Title),
			Start:  start,
			Branch: branch,
			URL:    e.URL,
			Where:  strings.Join(rooms, ", "),
			Desc:   stripHTML(e.Description),
			Aud:    event.Audiences(ages...),
			Tags:   dedupe(types),
		}
		// Multi-day installations (a month-long StoryWalk) report an end
		// weeks later; only same-day ends are useful as a time range.
		if end, err := time.ParseInLocation("2006-01-02 15:04:05", e.EndDate, event.TZ); err == nil && end.After(start) && end.Sub(start) < 24*time.Hour {
			ev.End = &end
		}
		if e.ModerationState == "cancelled" {
			ev.Status = "cancelled"
		}
		ev.Cat = event.Categorize(ev.Title, types...)
		out = append(out, ev)
	}
	event.Sort(out)
	return Result{Branches: sortedBranches(branches), Events: out}, nil
}

// idNames reads a LibraryCalendar {id: name} object (or [] when empty) into
// parallel slices sorted by id, so output is deterministic.
func idNames(raw json.RawMessage) (ids, names []string) {
	var m map[string]string
	if json.Unmarshal(raw, &m) != nil {
		return nil, nil
	}
	for id := range m {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		names = append(names, strings.TrimSpace(m[id]))
	}
	return ids, names
}
