package source

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"

	"library-events/internal/event"
)

// Communico ("Attend") serves a whole window of events, every branch, as one
// flat JSON array from its calendar widget's data endpoint:
//
//	https://<sub>.libnet.info/eeventcaldata?event_type=0&req={"date":"2026-12-05","days":60,...}
func Communico(id, name, short, site, sub string) System {
	return System{ID: id, Name: name, Short: short, Site: site,
		Fetch: func(ctx context.Context, w Window, _ Prev) (Result, error) {
			return fetchCommunico(ctx, "https://"+sub+".libnet.info", w)
		},
	}
}

type communicoEvent struct {
	ID              string   `json:"id"`
	Title           string   `json:"title"`
	SubTitle        string   `json:"sub_title"`
	Description     string   `json:"description"`
	LongDescription string   `json:"long_description"`
	RawStart        string   `json:"raw_start_time"` // local, "2026-12-05 10:00:00"
	RawEnd          string   `json:"raw_end_time"`
	Library         string   `json:"library"`
	LocationID      string   `json:"location_id"`
	VenueRoom       *string  `json:"venue_room"`
	URL             string   `json:"url"`
	Changed         *string  `json:"changed"` // "1" cancelled, "3" rescheduled
	Private         string   `json:"private_event"`
	EventType       string   `json:"event_type"` // INPERSON, ONLINE, ...
	TimeString      string   `json:"time_string"`
	Tags            []string `json:"tagsArray"`
	Ages            []string `json:"agesArray"`
	MaxAttendee     string   `json:"max_attendee"`
	Registrants     string   `json:"total_registrants"`
}

func fetchCommunico(ctx context.Context, base string, w Window) (Result, error) {
	days := int(w.To.Sub(w.From).Hours()/24) + 1
	req, _ := json.Marshal(map[string]any{
		"private": false, "date": w.From.Format("2006-01-02"), "days": days,
		"locations": []string{}, "ages": []string{}, "types": []string{},
	})
	body, err := get(ctx, base+"/eeventcaldata?event_type=0&req="+url.QueryEscape(string(req)), map[string]string{"Accept": "application/json"})
	if err != nil {
		return Result{}, err
	}
	var raw []communicoEvent
	if err := json.Unmarshal(body, &raw); err != nil {
		return Result{}, fmt.Errorf("communico: %w", err)
	}

	branches := map[string]string{}
	var out []event.Event
	for _, e := range raw {
		if e.Private == "1" || (e.Changed != nil && *e.Changed == "3") { // rescheduled: the new event is listed separately
			continue
		}
		start, err := time.ParseInLocation("2006-01-02 15:04:05", e.RawStart, event.TZ)
		if err != nil || !w.Contains(start) {
			continue
		}
		branch, bname := e.LocationID, strings.TrimSpace(e.Library)
		if strings.EqualFold(e.EventType, "ONLINE") || bname == "" {
			branch, bname = "online", "Online"
		}
		branches[branch] = bname

		title := strings.TrimSpace(e.Title)
		if s := strings.TrimSpace(e.SubTitle); s != "" && !strings.EqualFold(s, title) {
			title += ": " + s
		}
		desc := stripHTML(e.LongDescription)
		if desc == "" {
			desc = collapse(e.Description)
		}
		ev := event.Event{
			Title:  title,
			Start:  start,
			Branch: branch,
			URL:    e.URL,
			Desc:   desc,
			Aud:    event.Audiences(e.Ages...),
			Tags:   dedupe(e.Tags),
		}
		if e.VenueRoom != nil {
			ev.Where = strings.TrimSpace(*e.VenueRoom)
		}
		// All-day exhibits run 00:00-23:59; an end time there is noise.
		if end, err := time.ParseInLocation("2006-01-02 15:04:05", e.RawEnd, event.TZ); err == nil && end.After(start) && e.TimeString != "All day" {
			ev.End = &end
		}
		if e.Changed != nil && *e.Changed == "1" {
			ev.Status = "cancelled"
		} else if e.MaxAttendee != "" && e.MaxAttendee != "0" && atoi(e.Registrants) >= atoi(e.MaxAttendee) {
			ev.Status = "full"
		}
		ev.Cat = event.Categorize(title, e.Tags...)
		out = append(out, ev)
	}
	event.Sort(out)
	return Result{Branches: sortedBranches(branches), Events: out}, nil
}

func atoi(s string) int {
	n := 0
	for _, c := range s {
		if c < '0' || c > '9' {
			return n
		}
		n = n*10 + int(c-'0')
	}
	return n
}
