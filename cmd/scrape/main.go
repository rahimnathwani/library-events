// Command scrape fetches every library system and writes the static data the
// frontend reads: public/data/index.json plus one public/data/<system>.json
// per system. A system that fails keeps its previous file (marked stale in
// the index) so one broken site never blanks the others.
//
//	go run ./cmd/scrape                 # all systems
//	go run ./cmd/scrape -only sfpl,smcl # a subset; the others keep their files
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"library-events/internal/event"
	"library-events/internal/source"
)

func main() {
	out := flag.String("out", "public/data", "output directory")
	prevBase := flag.String("prev", envOr("PREV_BASE", "https://library-events.ocaho.com/data/"),
		"URL of the published data dir, read when -out has no previous file (CI starts empty)")
	only := flag.String("only", "", "comma-separated system ids to scrape (default all)")
	days := flag.Int("days", 60, "how many days ahead to keep")
	timeout := flag.Duration("timeout", 8*time.Minute, "overall deadline")
	flag.Parse()

	if err := os.MkdirAll(*out, 0o755); err != nil {
		log.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()

	now := time.Now().In(event.TZ)
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, event.TZ)
	win := source.Window{From: today, To: today.AddDate(0, 0, *days+1)}

	want := map[string]bool{}
	for _, id := range strings.Split(*only, ",") {
		if id = strings.TrimSpace(id); id != "" {
			want[id] = true
		}
	}

	systems := source.All()
	summaries := make([]event.SystemSummary, len(systems))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 5)
	for i, sys := range systems {
		wg.Go(func() {
			sem <- struct{}{}
			defer func() { <-sem }()
			path := filepath.Join(*out, sys.ID+".json")
			prev := loadPrev(path, *prevBase+sys.ID+".json")
			if len(want) > 0 && !want[sys.ID] {
				summaries[i] = keep(sys, prev, path, "")
				return
			}
			summaries[i] = run(ctx, sys, win, prev, path)
		})
	}
	wg.Wait()

	var kept []event.SystemSummary
	failed := 0
	for _, s := range summaries {
		if s.ID == "" {
			continue // failed with nothing to fall back on
		}
		if s.Error != "" {
			failed++
		}
		kept = append(kept, s)
	}
	idx := event.Index{GeneratedAt: time.Now().UTC(), DaysAhead: *days, Categories: event.CategoryDefs(), Systems: kept}
	if err := writeJSON(filepath.Join(*out, "index.json"), idx); err != nil {
		log.Fatal(err)
	}
	log.Printf("wrote %d systems (%d failed)", len(kept), failed)
	// Fail the job only if nothing at all could be published.
	if len(kept) == 0 {
		os.Exit(1)
	}
}

func run(ctx context.Context, sys source.System, win source.Window, prev *event.SystemFile, path string) event.SystemSummary {
	t0 := time.Now()
	res, err := sys.Fetch(ctx, win, prev)
	if err == nil && prev != nil && len(prev.Events) >= 100 && len(res.Events) < len(prev.Events)/4 {
		// A sudden 75% drop is far likelier a half-broken scrape than a
		// library cancelling its programming.
		err = fmt.Errorf("only %d events, down from %d; keeping previous copy", len(res.Events), len(prev.Events))
	}
	if err == nil && len(res.Events) == 0 {
		err = fmt.Errorf("no events")
	}
	if err != nil {
		log.Printf("%-10s FAILED after %s: %v", sys.ID, time.Since(t0).Round(time.Millisecond), err)
		return keep(sys, prev, path, err.Error())
	}

	file := event.SystemFile{
		ID: sys.ID, Name: sys.Name, FetchedAt: time.Now().UTC(),
		Branches: res.Branches,
		Events:   res.Events,
	}
	internDescs(&file)
	if err := writeJSON(path, file); err != nil {
		log.Printf("%-10s write failed: %v", sys.ID, err)
		return keep(sys, prev, path, err.Error())
	}
	s := summarize(sys, &file, path)
	log.Printf("%-10s %5d events %3d branches %6d KB  %s", sys.ID, s.Count, len(s.Branches), s.Bytes>>10, time.Since(t0).Round(time.Millisecond))
	return s
}

// keep republishes the previous file unchanged (writing it locally if it came
// from the network), flagged with the error that stopped a fresh scrape.
func keep(sys source.System, prev *event.SystemFile, path, errMsg string) event.SystemSummary {
	if prev == nil {
		return event.SystemSummary{}
	}
	if _, err := os.Stat(path); err != nil {
		if err := writeJSON(path, prev); err != nil {
			return event.SystemSummary{}
		}
	}
	s := summarize(sys, prev, path)
	if errMsg != "" {
		s.Stale, s.Error = true, errMsg
	}
	return s
}

func summarize(sys source.System, f *event.SystemFile, path string) event.SystemSummary {
	counts := map[string]int{}
	for _, e := range f.Events {
		counts[e.Branch]++
	}
	s := event.SystemSummary{
		ID: sys.ID, Name: sys.Name, Short: sys.Short, Site: sys.Site,
		FetchedAt: f.FetchedAt, Count: len(f.Events),
	}
	if fi, err := os.Stat(path); err == nil {
		s.Bytes = int(fi.Size())
	}
	for _, b := range f.Branches {
		s.Branches = append(s.Branches, event.BranchStat{ID: b.ID, Name: b.Name, Count: counts[b.ID]})
	}
	return s
}

// internDescs moves descriptions into the shared Descs list. Recurring
// events repeat one text across dozens of dates; storing it once cuts the
// file several-fold before compression even starts.
func internDescs(f *event.SystemFile) {
	pos := map[string]int{}
	f.Descs = f.Descs[:0]
	for i := range f.Events {
		d := f.Events[i].Desc
		if d == "" {
			continue
		}
		j, ok := pos[d]
		if !ok {
			j = len(f.Descs)
			pos[d] = j
			f.Descs = append(f.Descs, d)
		}
		f.Events[i].DescIdx = &j
	}
	if f.Descs == nil {
		f.Descs = []string{}
	}
}

func loadPrev(path, url string) *event.SystemFile {
	var body []byte
	if b, err := os.ReadFile(path); err == nil {
		body = b
	} else if url != "" {
		resp, err := http.Get(url)
		if err != nil {
			return nil
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil
		}
		if body, err = io.ReadAll(io.LimitReader(resp.Body, 64<<20)); err != nil {
			return nil
		}
	}
	var f event.SystemFile
	if json.Unmarshal(body, &f) != nil || f.ID == "" {
		return nil
	}
	// Restore Desc so a source can reuse it, and drop events already over.
	cutoff := time.Now().Add(-24 * time.Hour)
	f.Events = slices.DeleteFunc(f.Events, func(e event.Event) bool { return e.Start.Before(cutoff) })
	for i, e := range f.Events {
		if e.DescIdx != nil && *e.DescIdx < len(f.Descs) {
			f.Events[i].Desc = f.Descs[*e.DescIdx]
		}
	}
	return &f
}

func writeJSON(path string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
