package event

import (
	"strings"
	"testing"
)

func TestCategorize(t *testing.T) {
	for _, tc := range []struct {
		title string
		hints []string
		want  string
	}{
		{"Toddler Storytime", nil, "storytime"},
		{"Lego Club", nil, "stem"},          // title beats the generic "club"
		{"Teen Book Club", nil, "bookclub"}, // specific club type wins
		{"ELL Conversation Club", nil, "language"},
		{"Drop-In Tech Support for Older Adults", nil, "tech"},
		{"Using Your Library Card", nil, "services"}, // "using" must not hit music's " sing"
		{"Ecosystem Walking Group", nil, "wellness"}, // "system" must not hit " stem"
		{"Drop-In!", []string{"Arts & Crafts"}, "arts"},
		{"Something Unusual", nil, "other"},
	} {
		if got := Categorize(tc.title, tc.hints...); got != tc.want {
			t.Errorf("Categorize(%q, %v) = %q, want %q", tc.title, tc.hints, got, tc.want)
		}
	}
}

func TestAudiences(t *testing.T) {
	for _, tc := range []struct {
		in   []string
		want string
	}{
		{[]string{"Children, ages 0-5"}, "kids"},
		{[]string{"Teens"}, "teens"},
		{[]string{"Adults, ages 18+", "Seniors"}, "adults"},
		{[]string{"All ages"}, "kids,teens,adults"},
		{[]string{"Families"}, "kids,adults"},
		{[]string{"Tweens"}, "kids,teens"},
		{nil, ""},
	} {
		if got := strings.Join(Audiences(tc.in...), ","); got != tc.want {
			t.Errorf("Audiences(%v) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
