package source

import (
	"bufio"
	"bytes"
	"context"
	"strings"
	"time"

	"library-events/internal/event"
)

// ICalConfig describes a city library whose only machine-readable events
// source is an iCalendar feed on the city website (CivicPlus, WordPress).
type ICalConfig struct {
	FeedURL string
	// EventURL builds an event's page from its UID when the feed has no
	// per-event URL (CivicPlus: ".../Calendar.aspx?EID=<uid>"). Optional.
	EventURL func(uid string) string
	// Keep filters events; nil keeps all. Citywide feeds need it.
	Keep func(v vevent) bool
	// Branches are matched against LOCATION then CATEGORIES; first is default.
	Branches []Branch
}

func ICal(id, name, short, site string, cfg ICalConfig) System {
	return System{ID: id, Name: name, Short: short, Site: site,
		Fetch: func(ctx context.Context, w Window, _ Prev) (Result, error) {
			body, err := get(ctx, cfg.FeedURL, map[string]string{"Accept": "text/calendar"})
			if err != nil {
				return Result{}, err
			}
			return icalEvents(parseICal(body), cfg, w), nil
		},
	}
}

func icalEvents(vs []vevent, cfg ICalConfig, w Window) Result {
	branches := map[string]string{}
	seen := map[string]bool{}
	var out []event.Event
	for _, v := range vs {
		if cfg.Keep != nil && !cfg.Keep(v) {
			continue
		}
		start, allDay, err := v.time("DTSTART")
		if err != nil || !w.Contains(start) || seen[v.get("UID")+start.String()] {
			continue
		}
		seen[v.get("UID")+start.String()] = true

		loc := v.get("LOCATION")
		b := matchBranch(cfg.Branches, loc+" | "+v.get("CATEGORIES"))
		branches[b.ID] = b.Name

		link := v.get("URL")
		if !strings.HasPrefix(link, "http") || strings.Contains(link, "iCalendar.aspx") {
			link = ""
		}
		if link == "" && cfg.EventURL != nil && v.get("UID") != "" {
			link = cfg.EventURL(v.get("UID"))
		}
		desc := v.get("DESCRIPTION")
		if strings.Contains(desc, "<") {
			desc = stripHTML(desc)
		}
		if strings.HasPrefix(desc, "http") && !strings.ContainsAny(desc, " \n") {
			if link == "" {
				link = desc
			}
			desc = ""
		}

		var cats []string
		for _, c := range strings.Split(v.get("CATEGORIES"), ",") {
			cats = append(cats, strings.TrimSpace(c))
		}
		title := strings.TrimSpace(v.get("SUMMARY"))
		ev := event.Event{
			Title:  title,
			Start:  start,
			Branch: b.ID,
			URL:    link,
			Where:  roomOf(loc),
			Desc:   collapse(desc),
			Tags:   dedupe(cats),
		}
		// iCal feeds carry no audience field; infer it from the title (descriptions mention "adults" and "kids" too loosely).
		ev.Aud = event.Audiences(title)
		if end, _, err := v.time("DTEND"); err == nil && end.After(start) && !allDay {
			ev.End = &end
		}
		if strings.EqualFold(v.get("STATUS"), "CANCELLED") || strings.HasPrefix(strings.ToLower(title), "cancel") {
			ev.Status = "cancelled"
		}
		ev.Cat = event.Categorize(title, append(cats, desc)...)
		out = append(out, ev)
	}
	event.Sort(out)
	return Result{Branches: sortedBranches(branches), Events: out}
}

// roomOf keeps the part of a CivicPlus LOCATION before the street address:
// "West Side Branch Library > Point Richmond Community Room - 139 Washington"
// becomes "West Side Branch Library > Point Richmond Community Room".
func roomOf(loc string) string {
	if i := strings.Index(loc, " - "); i > 0 {
		loc = loc[:i]
	}
	return strings.TrimSpace(loc)
}

// vevent holds one VEVENT's properties: name -> (params, value).
type vevent map[string]icalProp

type icalProp struct {
	Params map[string]string
	Value  string
}

func (v vevent) get(name string) string { return v[name].Value }

// time parses DTSTART/DTEND: UTC ("...Z"), TZID-qualified or floating local
// (both read as Pacific; every feed here is Bay Area), or VALUE=DATE.
func (v vevent) time(name string) (t time.Time, allDay bool, err error) {
	p := v[name]
	s := strings.TrimSpace(p.Value)
	if p.Params["VALUE"] == "DATE" || len(s) == 8 {
		t, err = time.ParseInLocation("20060102", s, event.TZ)
		return t, true, err
	}
	if strings.HasSuffix(s, "Z") {
		t, err = time.Parse("20060102T150405Z", s)
		return t.In(event.TZ), false, err
	}
	loc := event.TZ
	if tz := p.Params["TZID"]; tz != "" {
		if l, e := time.LoadLocation(strings.Trim(tz, `"`)); e == nil {
			loc = l
		}
	}
	t, err = time.ParseInLocation("20060102T150405", s, loc)
	return t.In(event.TZ), false, err
}

// parseICal is a minimal RFC 5545 reader: unfolds lines, splits params,
// unescapes text, and returns the VEVENTs (ignoring VTIMEZONE and RRULE;
// the feeds used here list every occurrence individually).
func parseICal(body []byte) []vevent {
	body = bytes.ReplaceAll(body, []byte("\r\n"), []byte("\n"))
	var lines []string
	sc := bufio.NewScanner(bytes.NewReader(body))
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		l := sc.Text()
		if (strings.HasPrefix(l, " ") || strings.HasPrefix(l, "\t")) && len(lines) > 0 {
			lines[len(lines)-1] += l[1:]
			continue
		}
		lines = append(lines, l)
	}

	var out []vevent
	var cur vevent
	for _, l := range lines {
		switch l {
		case "BEGIN:VEVENT":
			cur = vevent{}
			continue
		case "END:VEVENT":
			if cur != nil {
				out = append(out, cur)
			}
			cur = nil
			continue
		}
		if cur == nil {
			continue
		}
		head, val, ok := strings.Cut(l, ":")
		if !ok {
			continue
		}
		parts := strings.Split(head, ";")
		p := icalProp{Params: map[string]string{}, Value: unescapeICal(val)}
		for _, kv := range parts[1:] {
			if k, v, ok := strings.Cut(kv, "="); ok {
				p.Params[strings.ToUpper(k)] = v
			}
		}
		name := strings.ToUpper(parts[0])
		if _, dup := cur[name]; !dup {
			cur[name] = p
		}
	}
	return out
}

func unescapeICal(s string) string {
	r := strings.NewReplacer(`\n`, "\n", `\N`, "\n", `\,`, ",", `\;`, ";", `\\`, `\`)
	return r.Replace(s)
}
