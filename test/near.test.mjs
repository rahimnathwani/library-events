import { test } from "node:test";
import assert from "node:assert/strict";
import { km, nearestTract, nearbyBranches, within, distanceText, reachDef, REACHES, DEFAULT_REACH } from "../public/near.js";

const MISSION = [37.759, -122.415];
const branches = {
  "sfpl:34": [37.75211, -122.41962], // Mission, ~0.9 km
  "sfpl:31": [37.77913, -122.41577], // Main, ~2.2 km
  "oakland:XXA": [37.80124, -122.26361], // Oakland Main, ~14 km across the bay
  "sonoma:99": [38.24234, -122.63163], // Petaluma, far
};

test("km is a great-circle distance", () => {
  assert.ok(Math.abs(km(MISSION, branches["sfpl:31"]) - 2.25) < 0.1);
  assert.equal(km(MISSION, MISSION), 0);
});

test("nearestTract picks the closest centroid", () => {
  const t = nearestTract([["a", 37.7, -122.4], ["b", 37.76, -122.41], ["c", 38, -122]], MISSION);
  assert.equal(t.id, "b");
  assert.ok(t.km < 1);
  assert.equal(nearestTract([], MISSION), null);
});

test("nearbyBranches: walk from coordinates, drive from the tract file", () => {
  const times = { "sfpl:34": 0, "sfpl:31": 6, "oakland:XXA": 22 };
  const n = nearbyBranches(MISSION, branches, times);
  assert.deepEqual([...n.keys()].sort(), ["oakland:XXA", "sfpl:31", "sfpl:34"]);
  // Same tract reads 0 min in the file; never less than a straight-line floor.
  assert.ok(n.get("sfpl:34").drive >= 1);
  assert.equal(n.get("sfpl:31").drive, 6);
  // 2.2 km straight at 4.8 km/h with a 1.3 detour factor: ~37 min.
  assert.ok(n.get("sfpl:31").walk > 30);
  assert.ok(n.get("sfpl:34").walk <= 15);
  // Oakland is reachable by car only, and only up to 30 min.
  assert.equal(within(n.get("oakland:XXA"), reachDef("drive20")), false);
  assert.equal(within(n.get("oakland:XXA"), reachDef("drive30")), true);
  assert.equal(within(n.get("oakland:XXA"), reachDef("walk30")), false);
});

test("a branch missing from the times file is walk-only", () => {
  const n = nearbyBranches(MISSION, { "sfpl:34": branches["sfpl:34"] }, {});
  assert.equal(n.get("sfpl:34").drive, null);
  assert.equal(within(n.get("sfpl:34"), reachDef("drive10")), false);
  assert.equal(within(n.get("sfpl:34"), reachDef("walk15")), true);
});

test("reach helpers", () => {
  assert.equal(reachDef("nonsense").key, DEFAULT_REACH);
  assert.equal(distanceText({ walk: 12, drive: 4 }, reachDef("walk15")), "12 min walk");
  assert.equal(distanceText({ walk: 12, drive: 4 }, reachDef("drive10")), "4 min drive");
  assert.deepEqual(REACHES.map((r) => r.min), [15, 30, 10, 20, 30]);
});
