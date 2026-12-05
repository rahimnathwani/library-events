package source

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestParseSFPLList(t *testing.T) {
	body, err := os.ReadFile("testdata/sfpl_list.json")
	if err != nil {
		t.Fatal(err)
	}
	cards, err := parseSFPLList(body)
	if err != nil {
		t.Fatal(err)
	}
	if len(cards) != 3 {
		t.Fatalf("got %d cards, want 3", len(cards))
	}
	c := cards[0]
	if c.Title != "Activity: Wild Goose Qigong with Chunfu Cai" {
		t.Errorf("title = %q", c.Title)
	}
	if c.Branch != "35" || c.BranchName != "Marina" {
		t.Errorf("branch = %q %q, want 35 Marina", c.Branch, c.BranchName)
	}
	if got := c.Start.Format(time.RFC3339); got != "2026-12-05T08:30:00-08:00" {
		t.Errorf("start = %s", got)
	}
	if c.End == nil || c.End.Format("15:04") != "09:15" {
		t.Errorf("end = %v", c.End)
	}
	if c.URL != "https://sfpl.org/events/2026/12/05/activity-wild-goose-qigong-chunfu-cai" {
		t.Errorf("url = %q", c.URL)
	}
	if c.Cat != "wellness" {
		t.Errorf("cat = %q, want wellness (qigong)", c.Cat)
	}
	if strings.Join(c.Aud, ",") != "adults" {
		t.Errorf("aud = %v", c.Aud)
	}
	if cards[1].Cat != "storytime" {
		t.Errorf("storytime card cat = %q", cards[1].Cat)
	}
}

func TestParseSFPLListMarkupChange(t *testing.T) {
	body := []byte(`[{"command":"insert","data":"<article class=\"event--teaser\"><p>new markup</p></article>"}]`)
	if _, err := parseSFPLList(body); err == nil {
		t.Fatal("want an error when no card parses")
	}
}

func TestParseSFPLDescriptionFallsBackToTopics(t *testing.T) {
	page, err := os.ReadFile("testdata/sfpl_event_topics_only.html")
	if err != nil {
		t.Fatal(err)
	}
	d := parseSFPLDescription(page)
	if !strings.HasPrefix(d, "Storytime for Families") || !strings.Contains(d, "rhymes") {
		t.Errorf("description = %.120q", d)
	}
}

func TestSplitSFPLTitle(t *testing.T) {
	for _, tc := range []struct{ in, status, prefix, rest string }{
		{"Storytime: For Toddlers", "", "Storytime", "For Toddlers"},
		{"FULL: Storytime: Baby Time", "full", "Storytime", "Baby Time"},
		{"Full:Workshop: Mandarin for Beginners", "full", "Workshop", "Mandarin for Beginners"},
		{"FULL Workshop: Sewing", "full", "Workshop", "Sewing"},
		{"CANCELED: FULL: Film: Casablanca", "cancelled", "Film", "Casablanca"},
		{"Full Moon Walk: Night Hike", "", "", "Full Moon Walk: Night Hike"},
		{"Shut Up and Write", "", "", "Shut Up and Write"},
		{"Ask Me: Anything", "", "", "Ask Me: Anything"},
	} {
		s, p, r := splitSFPLTitle(tc.in)
		if s != tc.status || p != tc.prefix || r != tc.rest {
			t.Errorf("%q -> (%q, %q, %q), want (%q, %q, %q)", tc.in, s, p, r, tc.status, tc.prefix, tc.rest)
		}
	}
}
