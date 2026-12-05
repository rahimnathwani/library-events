package source

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"library-events/internal/event"
)

// A two-page gateway feed: page 1 has a regular and a cancelled event, page
// 2 a virtual event with no branch and one outside the window.
func fakeGateway(t *testing.T) *httptest.Server {
	pages := map[string]string{
		"1": `{"events":{"pagination":{"count":4,"pages":2,"page":1,"limit":100}},
		  "entities":{
		    "events":{
		      "a":{"id":"a","isFull":true,"definition":{"start":"2026-12-10T10:30","end":"2026-12-10T11:00","title":" Toddler Storytime ","description":"<p>Songs &amp; rhymes.</p><p>Ages 1-3.</p>","branchLocationId":"12","locationDetails":"Story Room","audienceIds":["aud1"],"typeIds":["t1"]}},
		      "b":{"id":"b","definition":{"start":"2026-12-11T18:00","end":"2026-12-11T19:30","title":"Lego Club","description":"","branchLocationId":"12","isCancelled":true,"audienceIds":["aud2"],"typeIds":[]}}
		    },
		    "locations":{"12":{"id":"12","name":"Edenvale"}},
		    "eventAudiences":{"aud1":{"name":"Children, ages 0-5"},"aud2":{"name":"Teens"}},
		    "eventTypes":{"t1":{"name":"Storytime"}}
		  }}`,
		"2": `{"events":{"pagination":{"count":4,"pages":2,"page":2,"limit":100}},
		  "entities":{
		    "events":{
		      "c":{"id":"c","definition":{"start":"2026-12-12T12:00","end":"","title":"Resume Review","description":"x","branchLocationId":"","isVirtual":true,"audienceIds":["aud3"],"typeIds":[]}},
		      "d":{"id":"d","definition":{"start":"2027-06-01T12:00","end":"","title":"Far Future","description":"","branchLocationId":"12"}}
		    },
		    "eventAudiences":{"aud3":{"name":"Adults, ages 18+"}}
		  }}`,
	}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/demo/events" || r.URL.Query().Get("startDate") != "2026-12-05" {
			http.Error(w, "bad request "+r.URL.String(), http.StatusBadRequest)
			return
		}
		fmt.Fprint(w, pages[r.URL.Query().Get("page")])
	}))
}

func TestFetchBiblio(t *testing.T) {
	srv := fakeGateway(t)
	defer srv.Close()
	old := biblioGateway
	biblioGateway = srv.URL + "/"
	defer func() { biblioGateway = old }()

	from := time.Date(2026, 12, 5, 0, 0, 0, 0, event.TZ)
	res, err := fetchBiblio(context.Background(), "demo", Window{From: from, To: from.AddDate(0, 0, 61)})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Events) != 3 {
		t.Fatalf("got %d events, want 3 (far-future one dropped)", len(res.Events))
	}
	a, b, c := res.Events[0], res.Events[1], res.Events[2]

	if a.Title != "Toddler Storytime" || a.Branch != "12" || a.Where != "Story Room" || a.Status != "full" {
		t.Errorf("a = %+v", a)
	}
	if a.Desc != "Songs & rhymes.\n\nAges 1-3." && a.Desc != "Songs & rhymes.\nAges 1-3." {
		t.Errorf("a.Desc = %q", a.Desc)
	}
	if a.Start.Format(time.RFC3339) != "2026-12-10T10:30:00-08:00" || a.End == nil {
		t.Errorf("a times = %v %v", a.Start, a.End)
	}
	if a.Cat != "storytime" || len(a.Aud) != 1 || a.Aud[0] != "kids" {
		t.Errorf("a cat/aud = %q %v", a.Cat, a.Aud)
	}
	if a.URL != "https://demo.bibliocommons.com/events/a" {
		t.Errorf("a.URL = %q", a.URL)
	}
	if b.Status != "cancelled" || b.Cat != "stem" {
		t.Errorf("b = %q %q", b.Status, b.Cat)
	}
	if c.Branch != "online" || c.End != nil || c.Cat != "career" {
		t.Errorf("c = %+v", c)
	}

	want := []event.Branch{{ID: "12", Name: "Edenvale"}, {ID: "online", Name: "Online"}}
	if fmt.Sprint(res.Branches) != fmt.Sprint(want) {
		t.Errorf("branches = %v, want %v", res.Branches, want)
	}
}

func TestFetchBiblioFailsOnMissingPage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("page") == "1" {
			fmt.Fprint(w, `{"events":{"pagination":{"pages":2}},"entities":{"events":{}}}`)
			return
		}
		http.Error(w, "nope", http.StatusNotFound)
	}))
	defer srv.Close()
	old := biblioGateway
	biblioGateway = srv.URL + "/"
	defer func() { biblioGateway = old }()

	from := time.Date(2026, 12, 5, 0, 0, 0, 0, event.TZ)
	if _, err := fetchBiblio(context.Background(), "demo", Window{From: from, To: from.AddDate(0, 0, 61)}); err == nil {
		t.Fatal("want an error when a page fails, not a silently short list")
	}
}
