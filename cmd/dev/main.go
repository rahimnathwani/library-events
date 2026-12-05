// Local static server mirroring the Vercel deployment: files from public/
// plus the response headers from vercel.json, so the CSP is exercised
// locally. Run `go run ./cmd/scrape` first to fill public/data.
//
//	go run ./cmd/dev   # http://localhost:3211
package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"regexp"
	"strings"
)

type headerRule struct {
	Source  string `json:"source"`
	Headers []struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	} `json:"headers"`
}

// vercelHeaders applies vercel.json "headers" rules. Sources are Vercel path
// patterns; "(.*)" groups are the only wildcard this config uses.
func vercelHeaders(next http.Handler) http.Handler {
	var cfg struct {
		Headers []headerRule `json:"headers"`
	}
	b, err := os.ReadFile("vercel.json")
	if err != nil {
		log.Fatalf("run from the repo root: %v", err)
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		log.Fatalf("vercel.json: %v", err)
	}
	type compiled struct {
		re   *regexp.Regexp
		rule headerRule
	}
	var rules []compiled
	for _, r := range cfg.Headers {
		pat := "^" + strings.ReplaceAll(regexp.QuoteMeta(r.Source), `\(\.\*\)`, "(.*)") + "$"
		rules = append(rules, compiled{regexp.MustCompile(pat), r})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, c := range rules {
			if c.re.MatchString(r.URL.Path) {
				for _, h := range c.rule.Headers {
					w.Header().Set(h.Key, h.Value)
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

func main() {
	addr := "localhost:3211"
	if p := os.Getenv("PORT"); p != "" {
		addr = "localhost:" + p
	}
	log.Printf("dev server on http://%s", addr)
	log.Fatal(http.ListenAndServe(addr, vercelHeaders(http.FileServer(http.Dir("public")))))
}
