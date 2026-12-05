# /// script
# requires-python = ">=3.12"
# dependencies = ["duckdb"]
# ///
"""Build the static files behind "Nearby" mode, under public/geo/.

Inputs:
  tools/geo/branches.csv   hand-checked branch coordinates (key,name,lat,lng,source)
  OpenTimes                tract-to-tract driving times, California, 2024 (MIT;
                           routing on OpenStreetMap data). Downloaded once to --cache.
  Census Gazetteer         ZIP code area (ZCTA) centroids, for typed ZIP codes.

Outputs (all small, all static):
  branches.json   {"sfpl:31": [lat, lng], ...}
  tracts.json     [[tract, lat, lng], ...] origin tracts with any branch within MAX_MIN
  near/<tract>.json  {"sfpl:31": minutes, ...} driving minutes to each branch within MAX_MIN
  zips.json       {"94110": [lat, lng], ...} ZIPs whose centroid is near an origin tract

Driving time from a tract is to the population-weighted centroid of the
tract nearest each branch: good to a couple of minutes, which is the
resolution the UI shows. Walking times are computed in the browser from
exact coordinates instead, because a tract centroid can be a 15-minute
walk from the library.

Run (yearly, or when branches.csv changes):
  uv run tools/geo/build.py --cache "/path/to/big/disk/opentimes"
"""

import argparse
import csv
import json
import math
import shutil
import urllib.request
import zipfile
from pathlib import Path

import duckdb

MAX_MIN = 30  # longest drive the UI offers
OT = "https://data.opentimes.org"
TIMES_URL = f"{OT}/times/version=0.0.1/mode=car/year=2024/geography=tract/state=06/times-0.0.1-car-2024-tract-06-0.parquet"
POINTS_URL = f"{OT}/points/version=0.0.1/mode=car/year=2024/geography=tract/state=06/points-0.0.1-car-2024-tract-06-0.parquet"
ZCTA_URL = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_zcta_national.zip"
UA = "bayarea-library-events/0.1 (+https://library-events.ocaho.com)"


def fetch(url: str, dest: Path) -> Path:
    if dest.exists():
        return dest
    print(f"downloading {url}")
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req) as r, open(tmp, "wb") as f:
        shutil.copyfileobj(r, f, 1 << 20)
    tmp.rename(dest)
    return dest


def km(lat1, lng1, lat2, lng2):
    p = math.pi / 180
    a = math.sin((lat2 - lat1) * p / 2) ** 2 + math.cos(lat1 * p) * math.cos(lat2 * p) * math.sin((lng2 - lng1) * p / 2) ** 2
    return 12742 * math.asin(math.sqrt(a))


def main():
    root = Path(__file__).resolve().parents[2]
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", type=Path, default=root / ".geo-cache")
    ap.add_argument("--branches", type=Path, default=root / "tools/geo/branches.csv")
    ap.add_argument("--out", type=Path, default=root / "public/geo")
    args = ap.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)

    times = fetch(TIMES_URL, args.cache / "times-car-06.parquet")
    points = fetch(POINTS_URL, args.cache / "points-car-06.parquet")
    zcta_zip = fetch(ZCTA_URL, args.cache / "zcta.zip")

    branches = []
    with open(args.branches, newline="") as f:
        for row in csv.DictReader(f):
            if row["lat"] and row["lng"]:
                branches.append((row["key"], float(row["lat"]), float(row["lng"])))
    print(f"{len(branches)} branches with coordinates")

    db = duckdb.connect()
    dests = db.execute(
        f"select id, lat, lon from '{points}' where point_type = 'destination' and id like '06%'"
    ).fetchall()
    origins = {
        i: (la, lo)
        for i, la, lo in db.execute(f"select id, lat, lon from '{points}' where point_type = 'origin'").fetchall()
    }

    # Each branch routes to the nearest tract centroid (not necessarily the
    # tract it sits in: a big tract's centroid can be farther than a neighbor's).
    branch_tract = {}
    for key, la, lo in branches:
        tid, _, _ = min(dests, key=lambda d: km(la, lo, d[1], d[2]))
        branch_tract[key] = tid
    db.execute("create table bt (key varchar, tract varchar)")
    db.executemany("insert into bt values (?, ?)", list(branch_tract.items()))

    rows = db.execute(
        f"""
        select t.origin_id, bt.key, round(t.duration_sec / 60)::int as m
        from '{times}' t join bt on t.destination_id = bt.tract
        where t.duration_sec <= {MAX_MIN * 60 + 29}
        order by 1, 3, 2
        """
    ).fetchall()

    near: dict[str, dict[str, int]] = {}
    for origin, key, m in rows:
        near.setdefault(origin, {})[key] = m

    out = args.out
    if out.exists():
        shutil.rmtree(out)
    (out / "near").mkdir(parents=True)
    for origin, d in near.items():
        (out / "near" / f"{origin}.json").write_text(json.dumps(d, separators=(",", ":")))

    tracts = sorted([o, round(origins[o][0], 5), round(origins[o][1], 5)] for o in near if o in origins)
    (out / "tracts.json").write_text(json.dumps(tracts, separators=(",", ":")))
    (out / "branches.json").write_text(
        json.dumps({k: [round(la, 5), round(lo, 5)] for k, la, lo in sorted(branches)}, separators=(",", ":"))
    )

    # ZIPs: keep those whose centroid is within 4 km of an origin tract we cover.
    zips = {}
    with zipfile.ZipFile(zcta_zip) as z:
        name = next(n for n in z.namelist() if n.endswith(".txt"))
        lines = z.read(name).decode().splitlines()
    head = [h.strip() for h in lines[0].split("\t")]
    gi, la_i, lo_i = head.index("GEOID"), head.index("INTPTLAT"), head.index("INTPTLONG")
    covered = [(t[1], t[2]) for t in tracts]
    lat_min, lat_max = min(c[0] for c in covered) - 0.1, max(c[0] for c in covered) + 0.1
    lng_min, lng_max = min(c[1] for c in covered) - 0.1, max(c[1] for c in covered) + 0.1
    for line in lines[1:]:
        f = [x.strip() for x in line.split("\t")]
        la, lo = float(f[la_i]), float(f[lo_i])
        if not (lat_min <= la <= lat_max and lng_min <= lo <= lng_max):
            continue
        if any(km(la, lo, c[0], c[1]) < 4 for c in covered):
            zips[f[gi]] = [round(la, 4), round(lo, 4)]
    (out / "zips.json").write_text(json.dumps(dict(sorted(zips.items())), separators=(",", ":")))

    sizes = sum(p.stat().st_size for p in (out / "near").iterdir())
    print(f"{len(near)} origin tracts, {len(rows)} pairs, near/ {sizes // 1024} KB; {len(zips)} ZIPs")
    unreached = sorted({k for k, _, _ in branches} - {k for d in near.values() for k in d})
    if unreached:
        print("branches no tract reaches within the limit:", ", ".join(unreached))


if __name__ == "__main__":
    main()
