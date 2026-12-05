// Package source fetches events from each library system's own website or
// API and normalizes them to event.Event.
package source

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"library-events/internal/event"
)

// Window bounds which events a fetch keeps: those starting in [From, To).
type Window struct {
	From, To time.Time
}

func (w Window) Contains(t time.Time) bool {
	return !t.Before(w.From) && t.Before(w.To)
}

// Result is what one system's fetch returns.
type Result struct {
	Branches []event.Branch
	Events   []event.Event
}

// Prev gives a source access to the previously published copy of its own
// file, so expensive per-event lookups (SFPL descriptions) are done once per
// event instead of on every run. It may be nil.
type Prev = *event.SystemFile

// System is one library system the scraper knows how to fetch.
type System struct {
	ID    string // file name and storage key; never change it once published
	Name  string // "San José Public Library"
	Short string // "SJPL", shown on chips when several systems are selected
	Site  string // homepage, linked from the picker
	Fetch func(ctx context.Context, w Window, prev Prev) (Result, error)
}

// An honest, descriptive UA. Several library sites sit behind Akamai, which
// 403s a Chrome UA whose TLS fingerprint isn't Chrome's, while CivicPlus 404s
// and LibCal 429s Go's default "Go-http-client". This one passes everywhere.
const userAgent = "bayarea-library-events/0.1 (+https://library-events.ocaho.com)"

var httpClient = &http.Client{Timeout: 30 * time.Second}

const maxBody = 16 << 20

// get fetches a URL with retries on network errors and 5xx/429, returning the
// body of the first 200 response.
func get(ctx context.Context, url string, header map[string]string) ([]byte, error) {
	var lastErr error
	for attempt := range 3 {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt*attempt) * time.Second):
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", userAgent)
		req.Header.Set("Accept-Language", "en-US,en;q=0.9")
		for k, v := range header {
			req.Header.Set(k, v)
		}
		resp, err := httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxBody))
		resp.Body.Close()
		if err != nil {
			lastErr = err
			continue
		}
		if resp.StatusCode == http.StatusOK {
			return body, nil
		}
		lastErr = fmt.Errorf("GET %s: HTTP %d", url, resp.StatusCode)
		if resp.StatusCode < 500 && resp.StatusCode != http.StatusTooManyRequests {
			return nil, lastErr // a 4xx won't fix itself on retry
		}
	}
	return nil, lastErr
}

// parallel runs fn(i) for i in [0,n) with at most limit in flight.
func parallel(n, limit int, fn func(i int)) {
	sem := make(chan struct{}, limit)
	var wg sync.WaitGroup
	for i := range n {
		sem <- struct{}{}
		wg.Go(func() {
			defer func() { <-sem }()
			fn(i)
		})
	}
	wg.Wait()
}
