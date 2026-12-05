package source

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"library-events/internal/event"
)

var testWin = func() Window {
	from := time.Date(2026, 12, 5, 0, 0, 0, 0, event.TZ)
	return Window{From: from, To: from.AddDate(0, 0, 61)}
}()

func serve(t *testing.T, routes map[string]string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Longest matching prefix wins, so specific routes beat catch-alls.
		best := ""
		for prefix := range routes {
			if strings.HasPrefix(r.URL.Path+"?"+r.URL.RawQuery, prefix) && len(prefix) > len(best) {
				best = prefix
			}
		}
		if best == "" {
			http.Error(w, "unexpected "+r.URL.String(), http.StatusNotFound)
			return
		}
		fmt.Fprint(w, routes[best])
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestCommunico(t *testing.T) {
	srv := serve(t, map[string]string{"/eeventcaldata?event_type=0&req=": `[
	  {"id":"1","title":"Teen Anime Club ","sub_title":"","description":"plain","long_description":"<p>Watch &amp; draw.</p>",
	   "raw_start_time":"2026-12-07 16:00:00","raw_end_time":"2026-12-07 17:00:00","library":"Dixon Library","location_id":"3497",
	   "venue_room":"Teen Room","url":"https://x.libnet.info/event/1","changed":null,"private_event":"0","event_type":"INPERSON",
	   "time_string":"4:00pm - 5:00pm","tagsArray":["Teens"],"agesArray":["Teens"],"max_attendee":"0","total_registrants":"0"},
	  {"id":"2","title":"Exhibit","raw_start_time":"2026-12-08 00:00:00","raw_end_time":"2026-12-08 23:59:00","library":"Dixon Library",
	   "location_id":"3497","changed":"1","private_event":"0","time_string":"All day","agesArray":["All Ages"],"tagsArray":[]},
	  {"id":"3","title":"Private","raw_start_time":"2026-12-08 10:00:00","library":"Dixon Library","private_event":"1"},
	  {"id":"4","title":"Moved","raw_start_time":"2026-12-08 10:00:00","library":"Dixon Library","private_event":"0","changed":"3"}
	]`})
	res, err := fetchCommunico(context.Background(), srv.URL, testWin)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Events) != 2 {
		t.Fatalf("got %d events, want 2 (private and rescheduled dropped)", len(res.Events))
	}
	a, b := res.Events[0], res.Events[1]
	if a.Title != "Teen Anime Club" || a.Desc != "Watch & draw." || a.Where != "Teen Room" || a.Branch != "3497" || a.End == nil {
		t.Errorf("a = %+v", a)
	}
	if b.Status != "cancelled" || b.End != nil || len(b.Aud) != 3 {
		t.Errorf("b = %+v (all-day: no end; All Ages: all audiences)", b)
	}
}

func TestLibraryCalendar(t *testing.T) {
	srv := serve(t, map[string]string{"/events/feed/json?end=2027-02-04&start=2026-12-05": `[
	  {"id":"1","title":"Baby Storytime","type":"lc_event","url":"https://lc/event/1","start_date":"2026-12-06 10:30:00",
	   "end_date":"2026-12-06 11:00:00","description":"<p>Songs</p>","moderation_state":"published",
	   "branch":{"100":"Rincon Valley Regional Library"},"room":{"7":"Story Room"},"program_type":{"9":"Storytime"},"age_group":{"2":"Babies"}},
	  {"id":"2","title":"Room booking","type":"lc_reservation","start_date":"2026-12-06 12:00:00","branch":{"100":"Rincon"}},
	  {"id":"3","title":"StoryWalk","type":"lc_event","url":"https://lc/event/3","start_date":"2026-12-07 00:00:00",
	   "end_date":"2026-12-31 00:00:00","moderation_state":"cancelled","branch":[],"room":[],"program_type":[],"age_group":[]}
	]`})
	res, err := fetchLibraryCalendar(context.Background(), srv.URL, testWin)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Events) != 2 {
		t.Fatalf("got %d events, want 2", len(res.Events))
	}
	a, b := res.Events[0], res.Events[1]
	if a.Branch != "100" || a.Where != "Story Room" || a.Cat != "storytime" || a.Aud[0] != "kids" || a.End == nil {
		t.Errorf("a = %+v", a)
	}
	if b.Branch != "online" || b.Status != "cancelled" || b.End != nil {
		t.Errorf("b = %+v (multi-day end dropped)", b)
	}
}

func TestLibCalFillsPastCap(t *testing.T) {
	// The upcoming list reports a capped total and reaches only Dec 6, so the
	// fetcher must ask day by day from Dec 6 on; Dec 20 has one more event.
	var page1 strings.Builder
	page1.WriteString(`{"total_results":240,"results":[`)
	for i := range 100 {
		if i > 0 {
			page1.WriteString(",")
		}
		fmt.Fprintf(&page1, `{"id":%d,"title":"Drop-In %d","startdt":"2026-12-06 10:00:00","enddt":"2026-12-06 11:00:00","location":"Easton Branch","campus":""}`, i, i)
	}
	page1.WriteString(`]}`)
	srv := serve(t, map[string]string{
		"/ajax/calendar/list?c=1&date=0000-00-00&perpage=100&page=1": page1.String(),
		"/ajax/calendar/list?c=1&date=0000-00-00&perpage=100&page=2": `{"total_results":240,"results":[]}`,
		"/ajax/calendar/list?c=1&date=2026-12-20":                    `{"total_results":1,"results":[{"id":999,"title":"Zoom Book Club","startdt":"2026-12-20 18:00:00","enddt":"2026-12-20 19:00:00","location":"Zoom (Online)","audiences":[{"name":"Adults"}],"categories_arr":[{"name":"Books"}]}]}`,
		"/ajax/calendar/list?c=1&date=":                              `{"total_results":0,"results":[]}`,
	})
	cfg := LibCalConfig{Calendars: []int{1}, Branches: []Branch{{ID: "main", Name: "Main"}, {ID: "easton", Name: "Easton", Keywords: []string{"easton"}}}}
	res, err := fetchLibCal(context.Background(), srv.URL, cfg, testWin)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Events) != 101 {
		t.Fatalf("got %d events, want 101", len(res.Events))
	}
	last := res.Events[100]
	if last.Title != "Zoom Book Club" || last.Branch != "online" || last.Cat != "bookclub" || last.Aud[0] != "adults" {
		t.Errorf("last = %+v", last)
	}
	if res.Events[0].Branch != "easton" {
		t.Errorf("branch = %q, want easton from the room name", res.Events[0].Branch)
	}
}

func TestICal(t *testing.T) {
	feed := "BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nDTSTART:20241103T020000\r\nEND:VTIMEZONE\r\n" +
		"BEGIN:VEVENT\r\nDTSTART;TZID=America/Los_Angeles:20261210T153000\r\nDTEND;TZID=America/Los_Angeles:20261210T170000\r\n" +
		"SUMMARY:Teen Homework Help\r\nDESCRIPTION:Drop-in help\\, grades 6-12.\\nBring\r\n  your laptop.\r\n" +
		"LOCATION:Bayview Branch Library - 5100 Hartnett Avenue  Richmond CA 94804\r\nUID:21648\r\n" +
		"URL:/common/modules/iCalendar/iCalendar.aspx?feed=calendar&catID=17\r\nEND:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nDTSTART:20261211T180000Z\r\nSUMMARY:Council Meeting\r\nCATEGORIES:Government\r\nUID:2\r\nEND:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20261224\r\nSUMMARY:Library Closed\r\nCATEGORIES:Northgate Library,Library\r\nUID:3\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	vs := parseICal([]byte(feed))
	if len(vs) != 3 {
		t.Fatalf("parsed %d events, want 3 (VTIMEZONE ignored)", len(vs))
	}
	cfg := ICalConfig{
		EventURL: func(uid string) string { return "https://city/Calendar.aspx?EID=" + uid },
		Keep:     func(v vevent) bool { return v.get("CATEGORIES") != "Government" },
		Branches: []Branch{{ID: "main", Name: "Main"}, {ID: "bayview", Name: "Bayview", Keywords: []string{"bayview"}}, {ID: "northgate", Name: "Northgate", Keywords: []string{"northgate"}}},
	}
	res := icalEvents(vs, cfg, testWin)
	if len(res.Events) != 2 {
		t.Fatalf("got %d events, want 2", len(res.Events))
	}
	a, b := res.Events[0], res.Events[1]
	if a.Start.Format(time.RFC3339) != "2026-12-10T15:30:00-08:00" || a.End == nil || a.Branch != "bayview" {
		t.Errorf("a times/branch = %v %v %q", a.Start, a.End, a.Branch)
	}
	if a.Desc != "Drop-in help, grades 6-12.\nBring your laptop." {
		t.Errorf("a.Desc = %q (unescape + unfold)", a.Desc)
	}
	if a.URL != "https://city/Calendar.aspx?EID=21648" || a.Where != "Bayview Branch Library" || a.Aud[0] != "teens" {
		t.Errorf("a = %+v", a)
	}
	if b.Branch != "northgate" || b.End != nil || b.Cat != "services" {
		t.Errorf("b = %+v", b)
	}
}
