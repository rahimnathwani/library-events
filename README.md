# Bay Area Library Events

Upcoming public library events across the SF Bay Area in one searchable, mobile-friendly list. Successor to [sfpl-events-web](../sfpl-events-web) (SFPL only) and [smcl-events-web](../smcl-events-web) (San Mateo County only), with the same UX plus full-text search.

## Coverage

| System | Platform | Source |
|---|---|---|
| San Francisco Public Library | Drupal | `sfpl.org/views/ajax` event list, all branches at once; descriptions from each event page |
| San José, Oakland, Santa Clara County, Contra Costa County, Alameda County, San Mateo County, Marin County, Palo Alto | BiblioCommons | `gateway.bibliocommons.com/v2/libraries/<slug>/events`, with `startDate`/`endDate` filters |

Window: today plus 60 days. About 8,000 events, about 830 KB gzipped in total.

**Adding a BiblioCommons system** is one line in `internal/source/systems.go`. A system on another platform needs a fetcher in `internal/source/` that returns `[]event.Event`.

## Architecture

```mermaid
graph TB
  subgraph Actions[GitHub Actions every 3 hours]
    P[Previous data from live site] --> A[Scraper]
    A --> B[Index file]
    A --> C[One file per system]
  end
  subgraph Vercel[Vercel static hosting]
    B --> D[App]
    C --> D
  end
  subgraph Browser
    D --> E[Cached copy per system]
    D --> F[Full text search in memory]
  end
```

- **Static data, not live scraping.** `cmd/scrape` writes one JSON file per system plus `index.json` (systems, branches, counts, categories). The site is plain static files, so it fits any free tier, and the browser never waits on a slow library website.
- **Freshness.** `.github/workflows/refresh.yml` runs every 3 hours, on every push to `main`, and on demand (Actions → Refresh and deploy → Run workflow, optionally with `only: sfpl`). It deploys with `vercel deploy --prod`. The Vercel project is **not** connected to Git: a Git build would ship without data.
- **Resilience.** Each run starts from the live site's current data (`-prev`). A system whose scrape fails, or whose event count drops by more than 75%, keeps its previous file, and `index.json` flags it stale. The app shows "N out of date" with the error on hover.
- **SFPL descriptions** need one page fetch per event. They are reused from the previous run by URL and by (title, branch), so a run fetches only new events: about 1,000 pages on a cold start and a few dozen afterwards. Pages with an empty body fall back to their topic blurbs ("Storytime for Families: Books, songs…").
- **Descriptions are interned**: each file has one `descs` array, and events point into it (`"d": 12`). Recurring programs repeat the same text dozens of times.
- **Categories and audiences** are assigned at scrape time (`internal/event/categorize.go`). Titles are matched first, then the source's own type/topic names; SFPL's `Storytime:`-style prefixes map directly. Audiences are normalized to kids/teens/adults.

## Search

All client-side. On load each event gets a normalized haystack (title, branch, system, room, tags, description; lowercased and accent-stripped). Each keystroke runs a linear scan of about 8k strings in a few ms, so no index is needed.

| Query | Meaning |
|---|---|
| `chess kids` | both words, any order |
| `"book club"` | exact phrase |
| `storytime -virtual` | exclude a word |

Results show a highlighted excerpt when a description matched. Search covers your selected branches by default; "N more in other libraries" widens it to every system (downloading the rest on demand). `/?q=chess` deep-links a search. Press `/` to focus the search box.

## Frontend

`public/`: no framework, no build step, strict CSP (`vercel.json`; keep `index.html` free of inline script and style).

- `app.js`: state, data loading, rendering, gestures. Only systems with a selected branch are downloaded. Each system file is kept in the Cache API and refetched only when `index.json` shows a newer `fetchedAt`.
- `search.js`: query parsing, matching, snippets (unit-tested).
- `sw.js`: offline shell (network-first). It never touches `/data/`.

User state lives in `localStorage`: selected branches (`sys:branch` keys), archived titles, category filters, audience. The first visit selects all SFPL and SMCL branches.

## Develop

```sh
go run ./cmd/scrape                  # fill public/data (about 1.5 min cold)
go run ./cmd/scrape -only smcl       # just one system; the others keep their files
go run ./cmd/dev                     # http://localhost:3211, with vercel.json headers
go test ./... && node --test test/*.test.mjs
```

## Deploy setup (one-time)

1. `vercel link --scope rahim-nathwanis-projects --project library-events`
2. Repo variables `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` (from `.vercel/project.json`) and secret `VERCEL_TOKEN` (vercel.com/account/tokens).
3. Domain: `vercel domains add library-events.ocaho.com`, then a DNS-only CNAME at Cloudflare as Vercel instructs.

Self-hosted alternative: the output is static files, so `go run ./cmd/scrape` from cron plus any static server (Caddy, nginx) behind the `vercel.json` headers works the same.

## Costs

- **Vercel**: free tier; static files only.
- **GitHub Actions**: about 2–3 min per run, 8 runs a day, so about 700 of the private-repo free tier's 2,000 min a month. Making the repo public removes the limit.
