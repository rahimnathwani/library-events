# Bay Area Library Events

Upcoming public library events across the SF Bay Area in one searchable, mobile-friendly list. Successor to sfpl-events (SFPL only) and smcl-events (San Mateo County only), with the same UX plus full-text search.

## Coverage

24 systems, about 10,700 events in the next 60 days, about 1.1 MB gzipped in total (each device downloads only the systems it selects).

| Platform | Systems | Source |
|---|---|---|
| Drupal | San Francisco | `sfpl.org/views/ajax` event list for all branches at once; descriptions from each event page |
| BiblioCommons | San José, Oakland, Santa Clara County, Contra Costa, Alameda County, San Mateo County, Marin County, Palo Alto, Pleasanton | `gateway.bibliocommons.com/v2/libraries/<slug>/events?startDate=&endDate=` |
| LibraryCalendar | Sonoma County, Hayward | `<host>/events/feed/json?start=&end=` |
| Communico | Solano County, Berkeley, Napa County | `<sub>.libnet.info/eeventcaldata?req={date,days}` |
| LibCal | Sunnyvale, San Mateo (city), Mountain View, Burlingame, Los Gatos, Mill Valley | `<sub>.libcal.com/ajax/calendar/list?c=<cid>`; the list stops at ~240 events, so busy calendars are filled day by day past that point |
| City iCal | Richmond, Daly City (CivicPlus), San Rafael (citywide feed, filtered to the Library category) | `.ics` feeds |

**Not covered:**

| System | Why |
|---|---|
| **Santa Clara City, Redwood City, Livermore** | Akamai 403s everything except a 7-day, 50-item RSS feed with dates only in titles |
| **Alameda (city)** | RSS covers ~30 days, no branch field; event pages sit behind a Cloudflare challenge |
| **South San Francisco, Menlo Park** | No feed; HTML with ASP.NET postback paging, and only the next date of each series |

**Adding a system** on a supported platform is one entry in `internal/source/systems.go`. A new platform needs a fetcher in `internal/source/` returning `[]event.Event`. All requests send an honest User-Agent (`bayarea-library-events/0.1 (+url)`): Akamai-fronted city sites reject a spoofed Chrome UA, and CivicPlus and LibCal reject Go's default one.

## Architecture

```mermaid
graph TB
  subgraph Actions[GitHub Actions every 2 hours]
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
- **Freshness.** `.github/workflows/refresh.yml` runs every 2 hours (GitHub's scheduler is best effort and sometimes skips runs), on every push to `main`, and on demand (Actions → Refresh and deploy → Run workflow, optionally with `only: sfpl`). It deploys with `vercel deploy --prod`. The Vercel project is **not** connected to Git: a Git build would ship without data.
- **Resilience.** Each run starts from the live site's current data (`-prev`). A system whose scrape fails, or whose event count drops by more than 75%, keeps its previous file, and `index.json` flags it stale. The app shows "N out of date" with the error on hover.
- **SFPL descriptions** need one page fetch per event. They are reused from the previous run by URL and by (title, branch), so a run fetches only new events: about 1,000 pages on a cold start and a few dozen afterwards. Pages with an empty body fall back to their topic blurbs ("Storytime for Families: Books, songs…").
- **Descriptions are interned**: each file has one `descs` array, and events point into it (`"d": 12`). Recurring programs repeat the same text dozens of times.
- **Categories and audiences** are assigned at scrape time (`internal/event/categorize.go`). Titles are matched first, then the source's own type/topic names; SFPL's `Storytime:`-style prefixes map directly. Audiences are normalized to kids/teens/adults.

## Search

All client-side. On load each event gets a normalized haystack (title, branch, system, room, tags, description; lowercased and accent-stripped). Each keystroke runs a linear scan of at most about 11k strings in a few ms, so no index is needed.

| Query | Meaning |
|---|---|
| `chess kids` | both words, any order |
| `"book club"` | exact phrase |
| `storytime -virtual` | exclude a word |

Results show a highlighted excerpt when a description matched. Search covers your selected branches by default; "N more in other libraries" widens it to every system (downloading the rest on demand). `/?q=chess` deep-links a search. Press `/` to focus the search box.

## Nearby

"My libraries" is the saved set of branches; **Nearby** shows libraries within a walk or drive of the current location or a typed ZIP code: 15 or 30 min walk, 10, 20 or 30 min drive. Cards show the time to the closest branch, and every date in the detail sheet links to a map.

| Piece | Source | How |
|---|---|---|
| **Branch coordinates** | OpenStreetMap libraries, matched by name; Census geocoder for the rest | `tools/geo/branches.csv`, hand-checked, 198 located branches |
| **Driving times** | [OpenTimes](https://opentimes.org) tract-to-tract car times, 2024 | `public/geo/near/<tract>.json`: branches within 30 min of each of 1,845 census tracts, about 0.5 KB gzipped each |
| **Walking times** | computed in the browser | straight line × 1.3 at 4.8 km/h, from exact coordinates (a tract centroid can be a 15-minute walk from the library) |
| **Typed ZIP codes** | Census ZCTA centroids | `public/geo/zips.json`, 275 ZIPs |

The browser finds the nearest tract centroid itself and downloads that one file, so the location never leaves the device; "current location" is stored rounded to about 100 m. Driving times assume free-flowing traffic.

**When branches change**: the refresh job's summary lists branches missing from `branches.csv`. Add a row (coordinates from any map; leave them blank for online or roaming branches), then rebuild:

```sh
uv run tools/geo/build.py --cache "/path/with/1GB/free"   # downloads OpenTimes once (330 MB)
```

## Frontend

`public/`: no framework, no build step, strict CSP (`vercel.json`; keep `index.html` free of inline script and style).

- `app.js`: state, data loading, rendering, gestures. Only systems with a selected branch are downloaded. Each system file is kept in the Cache API and refetched only when `index.json` shows a newer `fetchedAt`.
- `search.js`: query parsing, matching, snippets (unit-tested).
- `near.js`: distances, reach filters, nearest tract (unit-tested).
- `sw.js`: offline shell (network-first). It never touches `/data/`.

User state lives in `localStorage`: selected branches (`sys:branch` keys), archived titles, category filters, audience, and the Nearby mode, distance and starting point. The first visit selects all branches of SFPL, San Mateo County Libraries and San Mateo Public Library.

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
3. Domain: `vercel domains add events.ocaho.com`, then a DNS-only CNAME at Cloudflare as Vercel instructs.

Self-hosted alternative: the output is static files, so `go run ./cmd/scrape` from cron plus any static server (Caddy, nginx) behind the `vercel.json` headers works the same.

## Credits

Library locations © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL) and the US Census Bureau. Travel times from [OpenTimes](https://github.com/dfsnow/opentimes) (MIT), built on OpenStreetMap and Census data.

## Costs

- **Vercel**: free tier; static files only.
- **GitHub Actions**: free and unmetered on a public repo with standard runners (about 2–4 min per run, 8 runs a day). GitHub disables schedules in public repos after 60 days without activity, so the `keepalive` job re-enables the workflow through the API on every scheduled run.
