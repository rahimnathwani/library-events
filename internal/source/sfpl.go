package source

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/html"

	"library-events/internal/event"
)

// SFPL runs Drupal. Its events list view answers a Drupal AJAX request with
// HTML event cards (50 per page, sorted by date) for every branch at once
// when the location filter is "All". Cards carry title, times with offsets,
// branch, audience and topics, but not the description: that needs the
// event's own page, which is why SFPL reuses descriptions from the previous
// run instead of refetching ~1000 pages every time.
var sfplBase = "https://sfpl.org"

const (
	sfplPageSize = 50 // the view caps items_per_page at 50
	sfplMaxPages = 120
	sfplWave     = 6 // concurrent requests; keeps bursts on sfpl.org modest
)

func SFPL() System {
	return System{
		ID: "sfpl", Name: "San Francisco Public Library", Short: "SFPL", Site: "https://sfpl.org/events",
		Fetch: fetchSFPL,
	}
}

func fetchSFPL(ctx context.Context, w Window, prev Prev) (Result, error) {
	cards, err := sfplCards(ctx, w)
	if err != nil {
		return Result{}, err
	}

	branches := map[string]string{}
	seen := map[string]bool{}
	var out []event.Event
	for _, c := range cards {
		if seen[c.URL] || !w.Contains(c.Start) {
			continue
		}
		seen[c.URL] = true
		branches[c.Branch] = c.BranchName
		out = append(out, c.Event)
	}
	if err := sfplDescriptions(ctx, out, prev); err != nil {
		return Result{}, err
	}
	event.Sort(out)
	return Result{Branches: sortedBranches(branches), Events: out}, nil
}

type sfplCard struct {
	event.Event
	BranchName string
}

// sfplCards pages through the list until a whole page starts past the window
// end (pages are date-ordered) or the list runs out.
func sfplCards(ctx context.Context, w Window) ([]sfplCard, error) {
	date := fmt.Sprintf("%02d%%2F%02d%%2F%d", int(w.From.Month()), w.From.Day(), w.From.Year())
	pageURL := func(page int) string {
		return sfplBase + "/views/ajax?_wrapper_format=drupal_ajax&items_per_page=50" +
			"&view_name=events&view_display_id=page_events_list" +
			"&view_dom_id=enhanced-basic--events-page_events_list" +
			"&date-end-after=" + date + "&field_event_location_target_id=All" +
			fmt.Sprintf("&page=%d", page) +
			"&_drupal_ajax=1&ajax_page_state%5Btheme%5D=sfpl_2019" +
			"&ajax_page_state%5Btheme_token%5D=&ajax_page_state%5Blibraries%5D="
	}

	var all []sfplCard
	for next := 0; next < sfplMaxPages; next += sfplWave {
		pages := make([][]sfplCard, sfplWave)
		errs := make([]error, sfplWave)
		parallel(sfplWave, sfplWave, func(i int) {
			body, err := get(ctx, pageURL(next+i), nil)
			if err != nil {
				errs[i] = err
				return
			}
			pages[i], errs[i] = parseSFPLList(body)
		})
		for i := range sfplWave {
			if errs[i] != nil {
				return nil, fmt.Errorf("list page %d: %w", next+i, errs[i])
			}
			all = append(all, pages[i]...)
			if len(pages[i]) < sfplPageSize || pastWindow(pages[i], w) {
				return all, nil
			}
		}
	}
	return nil, fmt.Errorf("list still going after %d pages", sfplMaxPages)
}

func pastWindow(cards []sfplCard, w Window) bool {
	for _, c := range cards {
		if c.Start.Before(w.To) {
			return false
		}
	}
	return true
}

type drupalCommand struct {
	Command string          `json:"command"`
	Data    json.RawMessage `json:"data"`
}

// parseSFPLList extracts event cards from a Drupal AJAX response.
func parseSFPLList(body []byte) ([]sfplCard, error) {
	var cmds []drupalCommand
	if err := json.Unmarshal(body, &cmds); err != nil {
		return nil, err
	}
	var out []sfplCard
	total := 0
	for _, c := range cmds {
		var frag string
		if c.Command != "insert" || json.Unmarshal(c.Data, &frag) != nil {
			continue
		}
		doc, err := html.Parse(strings.NewReader(frag))
		if err != nil {
			return nil, err
		}
		walk(doc, func(n *html.Node) bool {
			if isElem(n, "article") && hasClass(n, "event--teaser") {
				total++
				if card, ok := sfplCardFrom(n); ok {
					out = append(out, card)
				}
				return false
			}
			return true
		})
	}
	// Cards that all fail to parse mean the markup changed: fail loudly
	// rather than publish an empty SFPL.
	if total > 0 && len(out) == 0 {
		return nil, fmt.Errorf("parsed none of %d event cards; sfpl.org markup may have changed", total)
	}
	return out, nil
}

func sfplCardFrom(a *html.Node) (sfplCard, bool) {
	about := attr(a, "about")
	title := find(a, func(n *html.Node) bool { return isElem(n, "h2") && hasClass(n, "event__title") })
	tm := find(a, func(n *html.Node) bool { return isElem(n, "time") && attr(n, "datetime") != "" })
	if !strings.HasPrefix(about, "/") || title == nil || tm == nil {
		return sfplCard{}, false
	}
	start, end, err := parseDatetimeRange(attr(tm, "datetime"))
	if err != nil {
		return sfplCard{}, false
	}

	branch, branchName := "online", "Online"
	if loc := find(a, func(n *html.Node) bool { return hasClass(n, "event__location") }); loc != nil {
		if term := find(loc, func(n *html.Node) bool { return strings.HasPrefix(attr(n, "id"), "taxonomy-term-") }); term != nil {
			branch = strings.TrimPrefix(attr(term, "id"), "taxonomy-term-")
			branchName = clean(text(term))
		}
	}
	if branchName == "" {
		branchName = "Branch " + branch
	}

	var audiences, topics []string
	if aud := find(a, func(n *html.Node) bool { return hasClass(n, "event__audience") }); aud != nil {
		audiences = itemTexts(aud)
	}
	if top := find(a, func(n *html.Node) bool { return hasClass(n, "event__topics") }); top != nil {
		topics = itemTexts(top)
	}

	status, prefix, rest := splitSFPLTitle(clean(text(title)))
	// Keep the category prefix: "Storytime: For Toddlers" means something,
	// "For Toddlers" alone doesn't.
	full := rest
	if prefix != "" {
		full = prefix + ": " + rest
	}
	ev := event.Event{
		Title:  full,
		Start:  start,
		End:    end,
		Branch: branch,
		URL:    sfplBase + about,
		Status: status,
		Aud:    event.Audiences(audiences...),
		Tags:   dedupe(append([]string{prefix}, topics...)),
	}
	if cat, ok := sfplPrefixCategory[strings.ToLower(prefix)]; ok {
		ev.Cat = cat
	} else {
		ev.Cat = event.Categorize(rest, append([]string{prefix}, topics...)...)
	}
	return sfplCard{Event: ev, BranchName: branchName}, true
}

// SFPL titles read "[STATUS:] Category: Title", e.g. "FULL: Storytime: Baby
// Time" or "Full:Workshop: Mandarin for Beginners". Prefixes that pin down a
// category outright are mapped here; the rest ("Workshop", "Activity")
// only say how, not what, so the title decides.
var sfplPrefixCategory = map[string]string{
	"storytime":           "storytime",
	"early learning":      "storytime",
	"book club":           "bookclub",
	"círculo de lectores": "bookclub",
	"film":                "film",
	"performance":         "music",
	"author":              "talks",
	"presentation":        "talks",
	"panel":               "talks",
	"dialogue":            "talks",
	"celebration":         "social",
	"commemoration":       "social",
	"services":            "services",
	"bookmobile":          "services",
}

var sfplKnownPrefixes = map[string]bool{
	"activity": true, "workshop": true, "workshops": true, "tutorial": true, "教程": true, "social": true,
}

var (
	statusSegment = regexp.MustCompile(`(?i)^(FULL|CANCELL?ED|HOLD|POSTPONED)\s*:\s*`)
	statusGlued   = regexp.MustCompile(`(?i)^(FULL|CANCELL?ED|HOLD|POSTPONED)\s+`)
)

// splitSFPLTitle returns the status ("", "full", "cancelled"), the category
// prefix if it is one SFPL uses, and the remaining title.
func splitSFPLTitle(t string) (status, prefix, rest string) {
	rest = strings.TrimSpace(t)
	for m := statusSegment.FindStringSubmatch(rest); m != nil; m = statusSegment.FindStringSubmatch(rest) {
		status = strongerStatus(status, m[1])
		rest = rest[len(m[0]):]
	}
	p, r, ok := strings.Cut(rest, ":")
	if !ok || strings.TrimSpace(r) == "" {
		return status, "", rest
	}
	p = strings.TrimSpace(p)
	glued := ""
	if m := statusGlued.FindStringSubmatch(p); m != nil {
		glued, p = m[1], strings.TrimSpace(p[len(m[0]):])
	}
	lp := strings.ToLower(p)
	if _, ok := sfplPrefixCategory[lp]; ok || sfplKnownPrefixes[lp] {
		// A glued status counts only before a real category, so "Full Moon
		// Walk: ..." is not taken for a full event.
		return strongerStatus(status, glued), p, strings.TrimSpace(r)
	}
	return status, "", rest
}

func strongerStatus(cur, word string) string {
	w := strings.ToLower(word)
	switch {
	case strings.HasPrefix(w, "cancel"), w == "postponed":
		return "cancelled"
	case w == "full" && cur == "":
		return "full"
	}
	return cur
}

// parseDatetimeRange reads a <time datetime> value: an RFC 3339 start and an
// optional "/end", e.g. "2026-12-05T08:30:00-08:00/2026-12-05T09:15:00-08:00".
func parseDatetimeRange(s string) (time.Time, *time.Time, error) {
	a, b, hasEnd := strings.Cut(strings.TrimSpace(s), "/")
	start, err := time.Parse(time.RFC3339, a)
	if err != nil {
		return time.Time{}, nil, err
	}
	start = start.In(event.TZ)
	if hasEnd {
		if e, err := time.Parse(time.RFC3339, b); err == nil && !e.Before(start) {
			e = e.In(event.TZ)
			return start, &e, nil
		}
	}
	return start, nil, nil
}

// sfplDescriptions fills Desc on every event. Recurring events have one page
// per occurrence with the same text, so pages are fetched once per
// (title, branch), and not at all when the previous run already had it.
func sfplDescriptions(ctx context.Context, evs []event.Event, prev Prev) error {
	known := map[string]string{} // url or title|branch -> description
	if prev != nil {
		for _, e := range prev.Events {
			if e.DescIdx == nil || *e.DescIdx >= len(prev.Descs) {
				continue
			}
			d := prev.Descs[*e.DescIdx]
			known[e.URL] = d
			known[e.Title+"|"+e.Branch] = d
		}
	}

	need := map[string]string{} // title|branch -> one URL to fetch it from
	for _, e := range evs {
		k := e.Title + "|" + e.Branch
		if _, ok := known[e.URL]; ok {
			continue
		}
		if _, ok := known[k]; ok {
			continue
		}
		if _, ok := need[k]; !ok {
			need[k] = e.URL
		}
	}

	keys := make([]string, 0, len(need))
	for k := range need {
		keys = append(keys, k)
	}
	var mu sync.Mutex
	failed := 0
	parallel(len(keys), sfplWave, func(i int) {
		body, err := get(ctx, need[keys[i]], nil)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			failed++
			if failed <= 3 {
				log.Printf("sfpl description: %v", err)
			}
			return
		}
		known[keys[i]] = parseSFPLDescription(body)
	})
	log.Printf("sfpl descriptions: %d reused, %d fetched, %d failed", len(evs)-len(keys), len(keys)-failed, failed)
	// A few missing descriptions are fine (they get fetched next run); most
	// failing means sfpl.org is blocking or down.
	if len(keys) > 20 && failed > len(keys)/2 {
		return fmt.Errorf("%d of %d description pages failed", failed, len(keys))
	}

	for i := range evs {
		if d, ok := known[evs[i].URL]; ok {
			evs[i].Desc = d
		} else {
			evs[i].Desc = known[evs[i].Title+"|"+evs[i].Branch]
		}
	}
	return nil
}

func parseSFPLDescription(page []byte) string {
	doc, err := html.Parse(strings.NewReader(string(page)))
	if err != nil {
		return ""
	}
	// Some recurring programs (storytimes) leave the body empty and rely on
	// the topic blurbs ("Storytime for Families: Books, songs, rhymes...").
	// Those still make the event findable, so fall back to them.
	for _, class := range []string{"event__content", "event__topics"} {
		n := find(doc, func(n *html.Node) bool { return isElem(n, "div") && hasClass(n, class) })
		if n == nil {
			continue
		}
		var sb strings.Builder
		renderText(n, &sb)
		if d := collapse(sb.String()); d != "" {
			return d
		}
	}
	return ""
}

// --- HTML helpers shared by the HTML-scraping sources ---

func isElem(n *html.Node, tag string) bool { return n.Type == html.ElementNode && n.Data == tag }

func attr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Key == key {
			return a.Val
		}
	}
	return ""
}

func hasClass(n *html.Node, class string) bool {
	if n.Type != html.ElementNode {
		return false
	}
	for _, c := range strings.Fields(attr(n, "class")) {
		if c == class {
			return true
		}
	}
	return false
}

func text(n *html.Node) string {
	var sb strings.Builder
	walk(n, func(n *html.Node) bool {
		if n.Type == html.TextNode {
			sb.WriteString(n.Data)
		}
		return true
	})
	return sb.String()
}

func clean(s string) string { return strings.Join(strings.Fields(s), " ") }

// itemTexts returns the text of each Drupal "field__item" under n.
func itemTexts(n *html.Node) []string {
	var out []string
	walk(n, func(c *html.Node) bool {
		if hasClass(c, "field__item") {
			if t := clean(text(c)); t != "" {
				out = append(out, t)
			}
			return false
		}
		return true
	})
	return out
}

func find(n *html.Node, match func(*html.Node) bool) *html.Node {
	if match(n) {
		return n
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if f := find(c, match); f != nil {
			return f
		}
	}
	return nil
}

func walk(n *html.Node, fn func(*html.Node) bool) {
	if !fn(n) {
		return
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		walk(c, fn)
	}
}
