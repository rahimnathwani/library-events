// "Nearby" mode: which branches are within a walk or a drive of a point.
//
// Driving minutes come from /geo/near/<tract>.json (OpenTimes tract-to-tract
// car times, free-flowing traffic). Walking minutes are computed here from
// exact coordinates, because a tract centroid can be a 15-minute walk from
// the library itself.

export const REACHES = [
  { key: "walk15", mode: "walk", min: 15, label: "15 min walk" },
  { key: "walk30", mode: "walk", min: 30, label: "30 min walk" },
  { key: "drive10", mode: "drive", min: 10, label: "10 min drive" },
  { key: "drive20", mode: "drive", min: 20, label: "20 min drive" },
  { key: "drive30", mode: "drive", min: 30, label: "30 min drive" },
];
export const DEFAULT_REACH = "drive10";

// 4.8 km/h on foot, and streets run about 30% longer than a straight line.
const WALK_MIN_PER_KM = (60 / 4.8) * 1.3;

// Farther than this from every tract we have times for: outside the area.
export const OUTSIDE_KM = 8;

export const reachDef = (key) => REACHES.find((r) => r.key === key) ?? REACHES.find((r) => r.key === DEFAULT_REACH);

// Great-circle distance in km between [lat, lng] pairs.
export function km(a, b) {
  const p = Math.PI / 180;
  const x = Math.sin(((b[0] - a[0]) * p) / 2) ** 2 + Math.cos(a[0] * p) * Math.cos(b[0] * p) * Math.sin(((b[1] - a[1]) * p) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}

// tracts: [[id, lat, lng], ...] -> { id, km } of the closest, or null.
export function nearestTract(tracts, point) {
  let best = null;
  for (const [id, lat, lng] of tracts) {
    const d = km(point, [lat, lng]);
    if (!best || d < best.km) best = { id, km: d };
  }
  return best;
}

// branches: { key: [lat, lng] }; times: { key: driving minutes } for the
// origin's tract. Returns Map key -> { walk, drive, km } for every branch
// reachable within the largest reach (30 min either way).
export function nearbyBranches(point, branches, times) {
  const max = Math.max(...REACHES.map((r) => r.min));
  const out = new Map();
  for (const [key, ll] of Object.entries(branches)) {
    const d = km(point, ll);
    const walk = Math.max(1, Math.round(d * WALK_MIN_PER_KM));
    // Tract-to-tract times read 0 inside one tract; never claim less than
    // about 40 km/h in a straight line would take.
    const drive = times[key] == null ? null : Math.max(1, times[key], Math.round(d * 1.5));
    if (walk <= max || (drive != null && drive <= max)) out.set(key, { walk, drive, km: d });
  }
  return out;
}

export function minutesFor(info, reach) {
  return reach.mode === "walk" ? info.walk : info.drive;
}

export function within(info, reach) {
  const m = minutesFor(info, reach);
  return m != null && m <= reach.min;
}

export function distanceText(info, reach) {
  const m = minutesFor(info, reach);
  return m == null ? "" : `${m} min ${reach.mode}`;
}
