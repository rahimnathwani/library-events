import { normalize, parseQuery, matches, snippet, highlightAll, pieces } from "./search.js";
import { REACHES, DEFAULT_REACH, OUTSIDE_KM, reachDef, km, nearestTract, nearbyBranches, minutesFor, within, distanceText } from "./near.js";

// ---------- storage ----------

const LS_SEL = "le.selected"; // ["sfpl:31", ...] branch keys
const LS_ARCHIVED = "le.archived"; // { [title]: true }
const LS_CATS = "le.cats"; // [categoryKey] shown; empty means every type
const LS_AUD = "le.aud"; // "", "kids", "teens", "adults"
const LS_HINT = "le.hintSeen";
const LS_SCOPE = "le.scope"; // "mine" | "near"
const LS_REACH = "le.reach"; // a REACHES key
const LS_ORIGIN = "le.origin"; // { kind: "here" | "zip", zip?, lat, lng, at } (stays on the device)
const DATA_CACHE = "le-data-v1"; // Cache API: last copy of each system file

// First visit: San Francisco and San Mateo (county and city).
const DEFAULT_SYSTEMS = ["sfpl", "smcl", "smpl"];

const CHECK_MS = 10 * 60 * 1000; // how often an open tab looks for new data
const FETCH_TIMEOUT_MS = 30 * 1000;
const PAGE = 150; // cards rendered per batch; more load on scroll

function loadJSON(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the app still works, it just won't persist */
  }
}

// ---------- state ----------

const savedSel = loadJSON(LS_SEL, null);

const state = {
  index: null, // index.json
  systems: new Map(), // id -> { file, branchName: Map, short, name }
  selected: new Set(Array.isArray(savedSel) ? savedSel : []),
  firstRun: !Array.isArray(savedSel),
  archived: loadJSON(LS_ARCHIVED, {}),
  cats: new Set(loadJSON(LS_CATS, [])),
  aud: loadJSON(LS_AUD, ""),
  tab: "upcoming",
  query: "",
  everywhere: false, // search all systems, not just the selected branches
  loading: new Set(), // system ids being fetched
  failed: new Set(), // system ids whose fetch failed this session
  limit: PAGE,
  scope: loadJSON(LS_SCOPE, "mine") === "near" ? "near" : "mine",
  reach: reachDef(loadJSON(LS_REACH, DEFAULT_REACH)).key,
  origin: loadJSON(LS_ORIGIN, null),
  originOpen: false, // the "where are you" panel
  nearby: null, // Map branch key -> { walk, drive, km }, for the current origin
  nearStatus: "idle", // idle | locating | loading | ready | outside | denied | error
  nearMsg: "",
  nearestKm: null, // when outside the area: distance to the closest library
};

function persistPrefs() {
  saveJSON(LS_SEL, [...state.selected]);
  saveJSON(LS_ARCHIVED, state.archived);
  saveJSON(LS_CATS, [...state.cats]);
  saveJSON(LS_AUD, state.aud);
  saveJSON(LS_SCOPE, state.scope);
  saveJSON(LS_REACH, state.reach);
  saveJSON(LS_ORIGIN, state.origin);
}

const branchKey = (sys, branch) => `${sys}:${branch}`;
const systemOf = (key) => key.slice(0, key.indexOf(":"));

function selectedSystems() {
  return new Set([...state.selected].map(systemOf));
}

// Branch keys in view: the saved selection, or what's within reach in Nearby.
function scopeKeys() {
  if (state.scope !== "near") return state.selected;
  if (!state.nearby) return new Set();
  const r = reachDef(state.reach);
  const keys = new Set();
  for (const [k, info] of state.nearby) if (within(info, r)) keys.add(k);
  return keys;
}

const systemsOf = (keys) => new Set([...keys].map(systemOf));

// Nearby with no usable starting point: a search can't be limited to "nearby",
// so it reaches every library instead of showing "Where are you?".
function nearUnset() {
  return state.scope === "near" && (!state.origin || ["outside", "denied", "error"].includes(state.nearStatus));
}

// A search that covers every library: asked for, or forced by nearUnset().
function searchingAll() {
  return !!state.query.trim() && (state.everywhere || nearUnset());
}

// Systems whose events are needed for the current view.
function wantedSystems() {
  if (searchingAll()) return new Set(state.index?.systems.map((s) => s.id) ?? []);
  return systemsOf(scopeKeys());
}

// ---------- data ----------

async function fetchJSON(url) {
  const res = await fetch(url, { cache: "no-cache", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

async function openCache() {
  try {
    return await caches.open(DATA_CACHE);
  } catch {
    return null; // Cache API needs a secure context; plain http dev still works
  }
}

// Turn a system file into the in-memory shape: events carry their system,
// branch name and a normalized haystack for search.
function ingest(file) {
  const summary = state.index?.systems.find((s) => s.id === file.id);
  const branchName = new Map(file.branches.map((b) => [b.id, b.name]));
  const short = summary?.short ?? file.id.toUpperCase();
  const events = file.events.map((e) => {
    const desc = e.d != null ? file.descs[e.d] : "";
    const branch = branchName.get(e.branch) ?? e.branch;
    return {
      ...e,
      sys: file.id,
      key: branchKey(file.id, e.branch),
      desc,
      branchName: branch,
      startMs: Date.parse(e.start),
      endMs: e.end ? Date.parse(e.end) : Date.parse(e.start) + 60 * 60 * 1000,
      hay: normalize([e.title, branch, short, file.name, e.where, (e.tags || []).join(" "), desc].join("\n")),
    };
  });
  state.systems.set(file.id, { file, events, short, name: file.name, branchName });
}

// Paint from the last cached copy of each wanted system, before any network.
async function loadFromCache() {
  const cache = await openCache();
  if (!cache) return;
  const idxRes = await cache.match("/data/index.json");
  if (idxRes) state.index = await idxRes.json().catch(() => null);
  if (!state.index) return;
  applyFirstRunDefaults();
  await Promise.all(
    [...wantedSystems()].map(async (id) => {
      const res = await cache.match(`/data/${id}.json`);
      if (!res) return;
      try {
        ingest(await res.json());
      } catch {
        /* corrupt entry: the network load replaces it */
      }
    })
  );
}

let refreshing = null;

// Fetch index.json, then every wanted system file that is missing or older
// than the index says. Cheap when nothing changed: one small request.
function refresh() {
  if (!refreshing) refreshing = doRefresh().finally(() => (refreshing = null));
  return refreshing;
}

async function doRefresh() {
  const cache = await openCache();
  try {
    const res = await fetchJSON("/data/index.json");
    const copy = res.clone();
    state.index = await res.json();
    cache?.put("/data/index.json", copy);
    state.indexFailed = false;
  } catch {
    state.indexFailed = true;
    if (!state.index) {
      render();
      return;
    }
  }
  applyFirstRunDefaults();

  const stale = [...wantedSystems()].filter((id) => {
    const summary = state.index.systems.find((s) => s.id === id);
    if (!summary) return false;
    const have = state.systems.get(id);
    return !have || have.file.fetchedAt !== summary.fetchedAt;
  });
  if (stale.length === 0) {
    render();
    return;
  }

  for (const id of stale) state.loading.add(id);
  render();
  await Promise.all(
    stale.map(async (id) => {
      try {
        const res = await fetchJSON(`/data/${id}.json`);
        const copy = res.clone();
        ingest(await res.json());
        cache?.put(`/data/${id}.json`, copy);
        state.failed.delete(id);
      } catch {
        state.failed.add(id);
      } finally {
        state.loading.delete(id);
        scheduleRender();
      }
    })
  );
  render();
  announce(state.failed.size ? `${state.failed.size} library systems failed to load` : "Events updated");
}

function applyFirstRunDefaults() {
  if (!state.firstRun || !state.index) return;
  state.firstRun = false;
  for (const sys of state.index.systems) {
    if (!DEFAULT_SYSTEMS.includes(sys.id)) continue;
    for (const b of sys.branches) state.selected.add(branchKey(sys.id, b.id));
  }
  persistPrefs();
}

// ---------- model ----------

// Group occurrences by title across the branches in view (so "Toddler
// Storytime" at five branches is one card with five dates), drop those
// already over, then apply search, audience and category filters.
function buildModel() {
  const now = Date.now();
  const q = parseQuery(state.query);
  const searching = !q.empty;
  const everywhere = searchingAll();
  const byTitle = new Map();
  let matchedOutside = 0;
  const keys = scopeKeys();
  const scopeSys = systemsOf(keys);
  const near = state.scope === "near" && state.nearby;
  const reach = reachDef(state.reach);
  const audTitles = Object.fromEntries(AUDIENCES.map(([k]) => [k, new Set()]));
  const audCat = new Map();

  for (const [id, sys] of state.systems) {
    const inScope = everywhere || scopeSys.has(id);
    if (!inScope) continue;
    for (const e of sys.events) {
      if (e.endMs < now) continue;
      if (!everywhere && !keys.has(e.key)) continue;
      if (searching && !matches(e.hay, q)) continue;
      // Titles per age group, for the counts in the Ages picker. An event
      // with no audience listed counts for every group, as in the filter.
      if (!audCat.has(e.title)) audCat.set(e.title, e.cat);
      for (const [k] of AUDIENCES) if (!k || !e.aud || e.aud.includes(k)) audTitles[k].add(e.title);
      if (state.aud && e.aud && !e.aud.includes(state.aud)) continue;
      let g = byTitle.get(e.title);
      if (!g) byTitle.set(e.title, (g = { title: e.title, instances: [] }));
      g.instances.push(e);
    }
  }

  const groups = [];
  for (const g of byTitle.values()) {
    g.instances.sort((a, b) => a.startMs - b.startMs);
    const first = g.instances[0];
    g.next = first.startMs;
    g.cat = first.cat;
    // A series is only "cancelled"/"full" if every remaining date is.
    g.status = g.instances.every((i) => i.status === "cancelled") ? "cancelled" : g.instances.every((i) => i.status) ? "full" : "";
    g.live = g.next <= now;
    g.places = [...new Map(g.instances.map((i) => [i.key, i])).values()];
    if (near) {
      // Closest place first, and the group's distance is its closest place's.
      const mins = (p) => {
        const info = state.nearby.get(p.key);
        return info ? minutesFor(info, reach) ?? Infinity : Infinity;
      };
      g.places.sort((a, b) => mins(a) - mins(b));
      const info = state.nearby.get(g.places[0].key);
      g.dist = info && mins(g.places[0]) !== Infinity ? distanceText(info, reach) : "";
    }
    g.systems = new Set(g.instances.map((i) => i.sys));
    groups.push(g);
  }
  groups.sort((a, b) => a.next - b.next || a.title.localeCompare(b.title));

  const archived = groups.filter((g) => state.archived[g.title]);
  const upcoming = groups.filter((g) => !state.archived[g.title]);
  const inTab = state.tab === "archived" ? archived : upcoming;

  const counts = {};
  for (const g of inTab) counts[g.cat] = (counts[g.cat] || 0) + 1;
  const shown = (list) => (state.cats.size ? list.filter((g) => state.cats.has(g.cat)) : list);
  const visible = shown(inTab);

  if (searching && !everywhere) matchedOutside = countOutside(q, now, keys);

  const inView = (t) => (state.tab === "archived") === !!state.archived[t] && (!state.cats.size || state.cats.has(audCat.get(t)));
  const audCounts = {};
  for (const [k, titles] of Object.entries(audTitles)) audCounts[k] = [...titles].filter(inView).length;

  return {
    q,
    visible,
    hidden: inTab.length - visible.length,
    archivedCount: shown(archived).length,
    counts,
    audCounts,
    matchedOutside,
    multiSystem: new Set(visible.flatMap((g) => [...g.systems])).size > 1 || scopeSys.size > 1,
  };
}

// How many events outside the selected branches match, among systems already
// loaded. Used for the "also in other libraries" prompt; -1 means some
// systems aren't loaded yet, so the count is unknown.
function countOutside(q, now, keys) {
  if (!state.index) return 0;
  let n = 0;
  for (const sys of state.systems.values()) {
    for (const e of sys.events) {
      if (keys.has(e.key) || e.endMs < now) continue;
      if (matches(e.hay, q)) n++;
    }
  }
  const allLoaded = state.index.systems.every((s) => state.systems.has(s.id));
  return allLoaded ? n : n > 0 ? n : -1;
}

function signature(model) {
  return [state.tab, model.archivedCount, ...model.visible.slice(0, state.limit).map((g) => g.title + g.next + g.live)].join("|");
}

// ---------- formatting ----------

// Bay Area events: always show Pacific wall-clock time, whatever the device zone.
const TZ = "America/Los_Angeles";
const fmtClock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: TZ });
const fmtDay = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: TZ });
const fmtDayShort = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: TZ });
const fmtDayKey = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }); // YYYY-MM-DD

const dayKey = (ms) => fmtDayKey.format(ms);

function addDaysToKey(key, n) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function dayLabel(ms) {
  const today = dayKey(Date.now());
  const key = dayKey(ms);
  const rel = key === today ? "Today" : key === addDaysToKey(today, 1) ? "Tomorrow" : "";
  return { rel, text: fmtDay.format(ms) };
}

function clockParts(ms) {
  const parts = fmtClock.formatToParts(ms);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? "";
  const min = get("minute");
  return { hm: min === "00" ? get("hour") : `${get("hour")}:${min}`, period: get("dayPeriod").toUpperCase() };
}

// "10:30–11:15 AM", "11:30 AM–12:30 PM", "10 AM–12 PM", or "10:30 AM".
function timeRange(e) {
  const s = clockParts(e.startMs);
  if (!e.end) return `${s.hm} ${s.period}`;
  const t = clockParts(e.endMs);
  return s.period === t.period ? `${s.hm}–${t.hm} ${t.period}` : `${s.hm} ${s.period}–${t.hm} ${t.period}`;
}

function agoText(ms) {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min <= 0) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

function placeLabel(e, multiSystem) {
  return multiSystem ? `${e.branchName} · ${state.systems.get(e.sys)?.short ?? e.sys}` : e.branchName;
}

function catLabel(key) {
  return state.index?.categories.find((c) => c.key === key)?.label ?? "";
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "the library site";
  }
}

// ---------- DOM helpers ----------

const $ = (id) => document.getElementById(id);
const listEl = $("list");
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
  archive: [["rect", { x: 3, y: 4, width: 18, height: 4, rx: 1 }], ["path", { d: "M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" }], ["line", { x1: 10, y1: 13, x2: 14, y2: 13 }]],
  restore: [["polyline", { points: "1 4 1 10 7 10" }], ["path", { d: "M3.5 15a9 9 0 1 0 2.1-9.4L1 10" }]],
  calendar: [["rect", { x: 3, y: 4, width: 18, height: 18, rx: 2 }], ["line", { x1: 16, y1: 2, x2: 16, y2: 6 }], ["line", { x1: 8, y1: 2, x2: 8, y2: 6 }], ["line", { x1: 3, y1: 10, x2: 21, y2: 10 }], ["line", { x1: 12, y1: 14, x2: 12, y2: 18 }], ["line", { x1: 10, y1: 16, x2: 14, y2: 16 }]],
  external: [["path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }], ["polyline", { points: "15 3 21 3 21 9" }], ["line", { x1: 10, y1: 14, x2: 21, y2: 3 }]],
  chevron: [["polyline", { points: "6 9 12 15 18 9" }]],
  home: [["path", { d: "M3 21h18" }], ["path", { d: "M5 21V8l7-5 7 5v13" }], ["path", { d: "M9 21v-6h6v6" }]],
  pin: [["path", { d: "M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z" }], ["circle", { cx: 12, cy: 10, r: 2.5 }]],
};

// Built with createElementNS rather than innerHTML, so the strict CSP and
// any future untrusted text can never inject markup.
function svgIcon(name, size = 20) {
  const svg = document.createElementNS(SVG_NS, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", width: size, height: size, fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  for (const [tag, attrs] of ICONS[name]) {
    const c = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) c.setAttribute(k, v);
    svg.appendChild(c);
  }
  return svg;
}

let announceTimer = null;
function announce(text) {
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => ($("srStatus").textContent = text), 50);
}

// ---------- rendering ----------

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    render();
  }, 250);
}

let lastSignature = "";
function render() {
  const model = buildModel();
  lastSignature = signature(model);
  renderStatus();
  renderScope();
  renderChips(model);
  if (pickerKind) renderPicker(model);
  renderList(model);
}

function renderStatus() {
  const box = $("status");
  const textEl = $("statusText");
  const retry = $("statusRetry");
  box.classList.remove("is-error");
  retry.hidden = true;
  box.removeAttribute("title");

  if (state.loading.size > 0) {
    textEl.textContent = `Loading ${[...state.loading].map((id) => state.index?.systems.find((s) => s.id === id)?.short ?? id).join(", ")}…`;
    return;
  }
  if (state.scope === "near" && state.nearStatus !== "ready") {
    const busy = { locating: "Finding your location…", loading: "Loading travel times…" }[state.nearStatus];
    if (busy) {
      textEl.textContent = busy;
      return;
    }
  }
  if (state.scope === "mine" && state.selected.size === 0 && !state.everywhere) {
    textEl.textContent = "No libraries selected";
    return;
  }
  const parts = [];
  if (!navigator.onLine) parts.push("Offline");
  let shown = [...wantedSystems()].map((id) => state.systems.get(id)).filter(Boolean);
  if (!shown.length) shown = [...state.systems.values()]; // e.g. Nearby before a location is set
  // The latest refresh, not the oldest library: one library that failed to
  // update is reported separately as "N out of date", so it shouldn't make
  // the whole page look stale.
  const latest = Math.max(...shown.map((s) => Date.parse(s.file.fetchedAt)));
  if (Number.isFinite(latest)) parts.push(`Updated ${agoText(latest)}`);

  const stale = [...wantedSystems()].map((id) => state.index?.systems.find((s) => s.id === id)).filter((s) => s?.stale);
  const bad = [...state.failed].filter((id) => wantedSystems().has(id));
  if (stale.length || bad.length || state.indexFailed) {
    box.classList.add("is-error");
    const names = [...stale.map((s) => `${s.short}: ${s.error}`), ...bad.map((id) => `${id}: couldn’t load`)];
    if (names.length) {
      parts.push(`${names.length} out of date`);
      box.title = names.join("\n");
    }
    if (bad.length || state.indexFailed) retry.hidden = false;
  }
  textEl.textContent = parts.join(" · ");
}

// ---------- filter chips ----------
// One row of chips under search. A chip names its filter in a lighter style
// when it isn't narrowing anything, or shows the choice ("Glen Park +1") when
// it is. Tapping one opens the picker sheet with every option.

const AUDIENCES = [
  ["", "All ages"],
  ["kids", "Kids"],
  ["teens", "Teens"],
  ["adults", "Adults"],
];

const firstPlus = (labels) => (labels.length ? labels[0] + (labels.length > 1 ? ` +${labels.length - 1}` : "") : "");

// Whole systems by short name, otherwise branch names, in index order.
function selectionLabels() {
  if (!state.index) return [...state.selected];
  const out = [];
  for (const sys of state.index.systems) {
    const keys = sys.branches.map((b) => branchKey(sys.id, b.id));
    const on = sys.branches.filter((b, i) => state.selected.has(keys[i]));
    if (on.length === 0) continue;
    if (on.length === sys.branches.length) out.push(sys.short);
    else out.push(...on.map((b) => b.name));
  }
  return out;
}

function catLabels() {
  return (state.index?.categories ?? []).filter((c) => state.cats.has(c.key)).map((c) => c.label);
}

function setChip(btn, { label, set, icon, pressed }) {
  btn.replaceChildren();
  btn.classList.toggle("is-set", !!set);
  if (icon) btn.append(svgIcon(icon, 15));
  btn.append(el("span", "fchip__label", label));
  if (pressed == null) btn.append(svgIcon("chevron", 15));
  else btn.setAttribute("aria-pressed", String(pressed));
}

function renderChips(model) {
  const where = $("chipWhere");
  if (searchingAll()) {
    setChip(where, { label: "All libraries", set: true, icon: "pin" });
  } else if (state.scope === "near") {
    setChip(where, { label: state.origin ? `Within ${reachDef(state.reach).label}` : "Nearby", set: !!state.origin, icon: "pin" });
  } else {
    const labels = selectionLabels();
    setChip(where, { label: labels.length ? firstPlus(labels) : "Libraries", set: labels.length > 0, icon: "home" });
  }
  where.setAttribute("aria-label", `Libraries: ${where.textContent}`);

  const aud = AUDIENCES.find(([k]) => k === state.aud) ?? AUDIENCES[0];
  setChip($("chipAges"), { label: state.aud ? aud[1] : "Ages", set: !!state.aud });
  $("chipAges").setAttribute("aria-label", `Ages: ${aud[1]}`);

  const cats = catLabels();
  setChip($("chipType"), { label: cats.length ? firstPlus(cats) : "Type", set: cats.length > 0 });
  $("chipType").setAttribute("aria-label", `Type: ${cats.length ? cats.join(", ") : "all types"}`);

  const arch = $("chipArchived");
  const inArch = state.tab === "archived";
  arch.hidden = !inArch && model.archivedCount === 0;
  setChip(arch, { label: `Archived${model.archivedCount ? ` ${model.archivedCount}` : ""}`, set: inArch, icon: "archive", pressed: inArch });
}

function setTab(name) {
  if (state.tab === name) return;
  state.tab = name;
  state.limit = PAGE;
  render();
  window.scrollTo({ top: 0 });
}

function setAud(key) {
  state.aud = key;
  state.limit = PAGE;
  persistPrefs();
  render();
}

function toggleCategory(key, on) {
  on ? state.cats.add(key) : state.cats.delete(key);
  state.limit = PAGE;
  persistPrefs();
  render();
}

function resetCategories() {
  state.cats.clear();
  state.limit = PAGE;
  persistPrefs();
  render();
}

// ---------- filter picker ----------

let pickerKind = null; // "where" | "ages" | "type" while the sheet is open
let pickerHideTimer = null;
const PICKERS = {
  where: { title: "Libraries", section: "pickWhere" },
  ages: { title: "Ages", section: "pickAges" },
  type: { title: "Type of event", section: "pickType" },
};

function openPicker(kind, opener) {
  pickerKind = kind;
  const box = $("picker");
  clearTimeout(pickerHideTimer);
  box.hidden = false;
  $("pickerPanel").style.transform = "";
  render();
  $("pickerPanel").querySelector(".sheet__body").scrollTop = 0;
  openOverlay(() => {
    box.classList.remove("is-open");
    pickerKind = null;
    state.originOpen = false;
    state.nearMsg = "";
    pickerHideTimer = setTimeout(() => (box.hidden = true), reduceMotion() ? 0 : 260);
    render();
  }, opener);
  requestAnimationFrame(() => {
    box.classList.add("is-open");
    $("pickerPanel").focus({ preventScroll: true });
  });
}

function renderPicker(model) {
  const def = PICKERS[pickerKind];
  $("pickerTitle").textContent = def.title;
  for (const d of Object.values(PICKERS)) $(d.section).hidden = d !== def;

  if (pickerKind === "where") {
    const labels = selectionLabels();
    $("mineBox").hidden = state.scope !== "mine";
    $("mineSummary").textContent = labels.length
      ? labels.length > 8 ? `${labels.slice(0, 8).join(", ")} and ${labels.length - 8} more` : labels.join(", ")
      : "No libraries chosen yet.";
    $("chooseLibs").textContent = labels.length ? "Change libraries" : "Choose libraries";
  } else if (pickerKind === "ages") {
    renderOptions($("pickAges"), "radio", AUDIENCES.map(([key, label]) => ({ key, label, n: model.audCounts[key] ?? 0, on: key === state.aud })), (key) => {
      setAud(key);
      dismissOverlay(); // one choice: done
    });
  } else {
    // "All types" first (ticked when nothing narrows), then A–Z with Other last.
    // The index lists types in the scraper's match order, which means nothing here.
    const opts = [];
    for (const c of state.index?.categories ?? []) {
      const n = model.counts[c.key] || 0;
      if (n === 0 && !state.cats.has(c.key)) continue;
      opts.push({ key: c.key, label: c.label, n, on: state.cats.has(c.key) });
    }
    opts.sort((a, b) => (a.key === "other") - (b.key === "other") || a.label.localeCompare(b.label));
    const total = Object.values(model.counts).reduce((a, b) => a + b, 0);
    opts.unshift({ key: "", label: "All types", n: total, on: state.cats.size === 0 });
    renderOptions($("pickType"), "checkbox", opts, (key, on) => (key === "" ? resetCategories() : toggleCategory(key, on)));
  }

  const n = model.visible.length;
  const ready = pickerKind !== "where" || state.scope === "mine" || state.nearStatus === "ready";
  $("pickerDone").textContent = ready && (state.systems.size > 0) ? `Show ${n.toLocaleString()} ${n === 1 ? "event" : "events"}` : "Done";
}

// Rebuilt on every render; keeps focus on the option that was just changed.
function renderOptions(box, type, opts, onChange) {
  const focusedKey = box.contains(document.activeElement) ? document.activeElement.value : null;
  for (const n of [...box.children]) if (n.tagName !== "LEGEND") n.remove();
  for (const o of opts) {
    const lab = el("label", "opt");
    const input = el("input");
    input.type = type;
    input.name = box.id;
    input.value = o.key;
    input.checked = o.on;
    input.addEventListener("change", () => onChange(o.key, input.checked));
    lab.append(input, el("span", "opt__label", o.label));
    if (o.n != null) lab.append(el("span", "opt__n", String(o.n)));
    box.appendChild(lab);
  }
  if (focusedKey != null) [...box.querySelectorAll("input")].find((i) => i.value === focusedKey)?.focus({ preventScroll: true });
}

let moreObserver = null;

function renderList(model) {
  moreObserver?.disconnect();
  listEl.replaceChildren();

  const all = searchingAll();
  if (state.scope === "near" && !all) {
    const e = nearEmptyState();
    if (e) {
      listEl.appendChild(e);
      return;
    }
  }
  if (state.scope === "mine" && state.selected.size === 0 && !all) {
    listEl.appendChild(emptyState({ icon: "🏛️", title: "No libraries selected", text: "Pick the branches you care about to see their events.", action: ["Choose libraries", openSettings] }));
    return;
  }
  const loadedAny = [...wantedSystems()].some((id) => state.systems.has(id));
  if (!loadedAny) {
    if (state.loading.size > 0 || !state.index) {
      if (!state.index && state.indexFailed) {
        listEl.appendChild(emptyState({ icon: "📡", title: "Couldn’t load events", text: navigator.onLine ? "The server didn’t respond." : "You’re offline.", action: ["Try again", refresh] }));
        return;
      }
      for (let i = 0; i < 6; i++) listEl.appendChild(el("div", "skel"));
      return;
    }
  }

  const banner = searchBanner(model);
  if (banner) listEl.appendChild(banner);

  const groups = model.visible;
  if (groups.length === 0) {
    listEl.appendChild(emptyListState(model));
    return;
  }

  if (state.tab === "upcoming" && !state.query.trim()) {
    const hint = hintBanner();
    if (hint) listEl.appendChild(hint);
  }

  const shown = groups.slice(0, state.limit);
  let lastDay = "";
  for (const g of shown) {
    if (state.tab === "upcoming") {
      const key = dayKey(g.next);
      if (key !== lastDay) {
        lastDay = key;
        listEl.appendChild(dayHeading(g.next));
      }
    }
    listEl.appendChild(card(g, model));
  }

  if (groups.length > shown.length) {
    const more = el("button", "btn btn--ghost more", `Show more (${groups.length - shown.length} left)`);
    more.type = "button";
    const grow = () => {
      state.limit += PAGE;
      const y = window.scrollY;
      render();
      window.scrollTo(0, y);
    };
    more.addEventListener("click", grow);
    listEl.appendChild(more);
    // Load the next batch as the reader nears the end, before they reach the button.
    moreObserver = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !activeOverlay && !swiping) grow();
    }, { rootMargin: "800px 0px" });
    moreObserver.observe(more);
  }
}

// While searching: how many matched, and an offer to widen to every library.
function searchBanner(model) {
  if (model.q.empty) return null;
  const box = el("div", "searchinfo");
  const n = model.visible.length;
  const all = searchingAll();
  const where = all ? "across all Bay Area libraries" : state.scope === "near" ? `within ${reachDef(state.reach).label}` : "in your libraries";
  box.append(el("span", "", `${n} ${n === 1 ? "event" : "events"} ${where}`));
  if (all && !state.everywhere) {
    // Forced by a missing location: offer to set one instead.
    const b = el("button", "linkbtn", "Set your location");
    b.type = "button";
    b.addEventListener("click", (ev) => {
      state.originOpen = true;
      openPicker("where", ev.currentTarget);
    });
    box.append(" · ", b);
  } else if (all) {
    const b = el("button", "linkbtn", state.scope === "near" ? "Only nearby" : "Only my libraries");
    b.type = "button";
    b.addEventListener("click", () => setEverywhere(false));
    box.append(" · ", b);
  } else if (model.matchedOutside !== 0) {
    const label = model.matchedOutside > 0 ? `${model.matchedOutside} more in other libraries` : "Search all libraries";
    const b = el("button", "linkbtn", label);
    b.type = "button";
    b.addEventListener("click", () => setEverywhere(true));
    box.append(" · ", b);
  }
  return box;
}

function setEverywhere(on) {
  state.everywhere = on;
  state.limit = PAGE;
  render();
  if (on) refresh(); // loads any systems not fetched yet
}

function emptyListState(model) {
  const q = state.query.trim();
  if (q) {
    const extra = model.hidden > 0 ? ` ${model.hidden} more hidden by the Type filter.` : "";
    if (!searchingAll() && model.matchedOutside !== 0) {
      const more = model.matchedOutside > 0 ? `${model.matchedOutside} ${model.matchedOutside === 1 ? "match" : "matches"} at other Bay Area libraries.` : "Other Bay Area libraries may have some.";
      return emptyState({ icon: "🔎", title: `Nothing for “${q}” ${state.scope === "near" ? "nearby" : "at your libraries"}`, text: more + extra, action: ["Search all libraries", () => setEverywhere(true)] });
    }
    return emptyState({ icon: "🔎", title: `No matches for “${q}”`, text: `Try fewer or different words.${extra}`, action: ["Clear search", clearSearch] });
  }
  if (model.hidden > 0) {
    return emptyState({ icon: "🗂️", title: "Nothing of this type", text: `${model.hidden} other ${model.hidden === 1 ? "event is" : "events are"} hidden by the Type filter.`, action: ["Show all types", resetCategories] });
  }
  if (state.tab === "archived") {
    return emptyState({ icon: "📥", title: "Nothing archived", text: "Archive events you’re not interested in and they’ll wait here." });
  }
  if (state.aud) {
    return emptyState({ icon: "📚", title: "Nothing for this age group", text: "No upcoming events at your libraries match this audience." });
  }
  if (state.scope === "near") {
    const wider = widerReach();
    return emptyState({ icon: "📚", title: "No upcoming events nearby", text: `Nothing is listed within ${reachDef(state.reach).label} right now.`, action: wider ? [`Try ${wider.label}`, () => setReach(wider.key)] : null });
  }
  return emptyState({ icon: "📚", title: "No upcoming events", text: "Nothing is listed for your libraries right now. Check back soon, or add more branches.", action: ["Choose libraries", openSettings] });
}

function emptyState({ icon, title, text, action }) {
  const div = el("div", "empty");
  div.append(el("div", "empty__icon", icon), el("div", "empty__title", title), el("div", "", text));
  if (action) {
    const b = el("button", "btn btn--primary", action[0]);
    b.type = "button";
    b.addEventListener("click", action[1]);
    div.appendChild(b);
  }
  return div;
}

function dayHeading(ms) {
  const h = el("h2", "daylabel");
  const { rel, text } = dayLabel(ms);
  if (rel) h.append(el("em", "", rel), " · ");
  h.append(text);
  return h;
}

function hintBanner() {
  if (loadJSON(LS_HINT, false)) return null;
  const touch = matchMedia("(hover: none)").matches;
  const box = el("div", "hint");
  const chip = $("chipWhere").textContent.trim() || "Libraries";
  const text = el("span", "", `${touch ? "Swipe a card left to hide it." : "Use a card’s archive button, or swipe it, to hide it."} Tap `);
  text.append(el("span", "nowrap", `“${chip}”`), " to change libraries.");
  box.append(text);
  const ok = el("button", "btn btn--ghost btn--sm", "Got it");
  ok.type = "button";
  ok.addEventListener("click", () => {
    saveJSON(LS_HINT, true);
    box.remove();
  });
  box.appendChild(ok);
  return box;
}

const STATUS_TEXT = { full: "Full", cancelled: "Cancelled" };

function eyebrow(group, className) {
  const row = el("div", className || "eyebrow");
  let any = false;
  if (group.cat && group.cat !== "other") {
    row.append(el("span", "", catLabel(group.cat)));
    any = true;
  }
  if (group.status) {
    row.append(el("span", `badge badge--${group.status}`, STATUS_TEXT[group.status] ?? group.status));
    any = true;
  }
  return any ? row : null;
}

// Highlighted excerpt of the description when a search matched inside it.
function snippetEl(group, q) {
  if (q.empty) return null;
  for (const inst of group.instances) {
    const sn = snippet(inst.desc, q);
    if (!sn) continue;
    const p = el("p", "card__snippet");
    if (sn.pre) p.append("…");
    for (const part of pieces(sn.text, sn.ranges)) p.append(part.mark ? el("mark", "", part.text) : part.text);
    if (sn.post) p.append("…");
    return p;
  }
  return null;
}

function card(group, model) {
  const restoring = state.tab === "archived";
  const wrap = el("div", "cardwrap" + (restoring ? " cardwrap--restore" : ""));
  const action = el("div", "cardwrap__action", restoring ? "Restore" : "Archive");
  action.setAttribute("aria-hidden", "true");

  const art = el("article", "card" + (group.status === "cancelled" ? " card--cancelled" : ""));
  const main = el("button", "card__main");
  main.type = "button";

  const top = el("div", "card__top");
  const heading = el("div", "card__heading");
  const eb = eyebrow(group);
  if (eb) heading.appendChild(eb);
  heading.appendChild(el("h3", "card__title", group.title));
  top.append(heading, el("span", "card__time", timeRange(group.instances[0])));

  const meta = el("div", "card__meta");
  if (group.live && group.status !== "cancelled") meta.append(el("span", "badge badge--live", "Happening now"));
  if (group.dist) meta.append(el("span", "chip chip--dist", group.dist));
  // One muted line: "Ingleside, Merced +20 · 199 dates". The text ellipsizes;
  // the "+N" and date count never wrap away from it.
  // All in one system: name it once ("Merced, Sunset +1 · SFPL"), not per place.
  const oneSys = group.systems.size === 1 ? [...group.systems][0] : null;
  const names = group.places.slice(0, 2).map((p) => (oneSys ? p.branchName : placeLabel(p, model.multiSystem))).join(", ");
  const where = el("span", "card__where");
  where.append(el("span", "card__places", names));
  let tail = group.places.length > 2 ? ` +${group.places.length - 2}` : "";
  if (oneSys && model.multiSystem) tail += ` · ${state.systems.get(oneSys)?.short ?? oneSys}`;
  if (group.instances.length > 1) tail += ` · ${group.instances.length} dates`;
  if (tail) where.append(el("span", "card__count", tail));
  meta.append(where);
  main.append(top);
  const sn = snippetEl(group, model.q);
  if (sn) main.append(sn);
  main.append(meta);

  const label = `${restoring ? "Restore" : "Archive"} ${group.title}`;
  const btn = el("button", "iconbtn card__archive");
  btn.type = "button";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.appendChild(svgIcon(restoring ? "restore" : "archive"));
  btn.addEventListener("click", () => collapseThen(wrap, () => toggleArchive(group.title)));

  art.append(main, btn);
  wrap.append(action, art);

  attachSwipe(wrap, art, action, restoring, () => toggleArchive(group.title));
  main.addEventListener("click", () => {
    if (wrap.dataset.swiped === "1") {
      wrap.dataset.swiped = "";
      return;
    }
    openSheet(group, main, model);
  });
  return wrap;
}

// Animate a card out (height → 0) before the re-render, so cards below slide up.
function collapseThen(wrap, done) {
  if (reduceMotion()) return done();
  wrap.style.height = wrap.offsetHeight + "px";
  wrap.style.overflow = "hidden";
  requestAnimationFrame(() => {
    wrap.style.transition = "height .2s ease, margin-bottom .2s ease, opacity .2s ease";
    wrap.style.height = "0";
    wrap.style.marginBottom = "0";
    wrap.style.opacity = "0";
  });
  setTimeout(done, 210);
}

// ---------- swipe gesture ----------
// Archive = swipe left; restore (archived tab) = swipe right. Vertical
// scrolling stays native (touch-action: pan-y); the pointer is captured only
// once the gesture is clearly horizontal.

let swiping = false;

function attachSwipe(wrap, node, action, rightward, onCommit) {
  let startX = 0, startY = 0, dx = 0, active = false, captured = false, pid = null;
  const dir = rightward ? 1 : -1;

  node.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest(".card__archive")) return;
    startX = e.clientX;
    startY = e.clientY;
    dx = 0;
    active = true;
    captured = false;
    pid = e.pointerId;
    wrap.dataset.swiped = "";
  });

  node.addEventListener("pointermove", (e) => {
    if (!active || e.pointerId !== pid) return;
    const rawDx = e.clientX - startX;
    const rawDy = e.clientY - startY;
    if (!captured) {
      if (Math.abs(rawDx) < 12 || Math.abs(rawDx) < Math.abs(rawDy) * 1.4) return;
      captured = true;
      swiping = true;
      node.setPointerCapture(pid);
      node.classList.add("is-swiping");
    }
    dx = rawDx * dir > 0 ? rawDx : rawDx / 8;
    node.style.transform = `translateX(${dx}px)`;
    action.style.opacity = Math.min(1, (Math.abs(dx) / node.offsetWidth) * 3);
  });

  const finish = (e) => {
    if (!active || e.pointerId !== pid) return;
    active = false;
    node.classList.remove("is-swiping");
    if (!captured) return;
    swiping = false;
    wrap.dataset.swiped = "1";
    node.classList.add("is-settling");
    if (dx * dir > node.offsetWidth * 0.35) {
      node.style.transform = `translateX(${dir * node.offsetWidth}px)`;
      setTimeout(() => collapseThen(wrap, onCommit), 160);
    } else {
      node.style.transform = "";
      action.style.opacity = "0";
      setTimeout(() => node.classList.remove("is-settling"), 240);
    }
  };
  node.addEventListener("pointerup", finish);
  node.addEventListener("pointercancel", (e) => {
    if (!active || e.pointerId !== pid) return;
    active = false;
    captured = false;
    swiping = false;
    node.classList.remove("is-swiping");
    node.style.transform = "";
    action.style.opacity = "0";
  });
}

function toggleArchive(title) {
  const was = !!state.archived[title];
  if (was) delete state.archived[title];
  else state.archived[title] = true;
  persistPrefs();
  render();
  showSnackbar(was ? `Restored “${title}”` : `Archived “${title}”`, "Undo", () => {
    if (was) state.archived[title] = true;
    else delete state.archived[title];
    persistPrefs();
    render();
  });
}

// ---------- snackbar ----------

let snackTimer = null;
function showSnackbar(text, actionLabel, actionFn) {
  const bar = $("snackbar");
  $("snackbarText").textContent = text;
  const btn = $("snackbarAction");
  btn.textContent = actionLabel;
  btn.onclick = () => {
    bar.hidden = true;
    clearTimeout(snackTimer);
    actionFn();
  };
  bar.hidden = false;
  clearTimeout(snackTimer);
  snackTimer = setTimeout(() => (bar.hidden = true), 6000);
}

// ---------- overlays (sheet + libraries) ----------
// One at a time. Opening pushes a history entry so the phone's back gesture
// closes the overlay instead of leaving the app; the page behind goes inert.

let activeOverlay = null;

function openOverlay(teardown, opener) {
  activeOverlay = { teardown, opener };
  // A replacing overlay (see swapOverlay) reuses the entry already pushed.
  if (!history.state?.overlay) history.pushState({ overlay: true }, "");
  $("app").inert = true;
  document.documentElement.classList.add("is-locked");
}

function popOverlay() {
  if (!activeOverlay) return;
  const { teardown, opener } = activeOverlay;
  activeOverlay = null;
  $("app").inert = false;
  document.documentElement.classList.remove("is-locked");
  teardown();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
}

// Close the open overlay and open another in its place, without a history
// step in between: back then closes the new one.
function swapOverlay(openNext) {
  if (activeOverlay) {
    const { teardown } = activeOverlay;
    activeOverlay = null;
    teardown();
  }
  openNext();
}

function dismissOverlay() {
  if (!activeOverlay) return;
  if (history.state?.overlay) {
    const o = activeOverlay;
    history.back();
    // In case popstate never fires; but never close an overlay opened since.
    setTimeout(() => activeOverlay === o && popOverlay(), 300);
  } else {
    popOverlay();
  }
}

window.addEventListener("popstate", popOverlay);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && activeOverlay) {
    e.preventDefault();
    dismissOverlay();
  }
  // "/" focuses search, like most sites.
  if (e.key === "/" && !activeOverlay && !e.target.closest?.("input, textarea")) {
    e.preventDefault();
    $("search").focus();
  }
});

// ---------- detail sheet ----------

let sheetGroup = null;
let sheetHideTimer = null;

function openSheet(group, opener, model) {
  sheetGroup = group;
  $("sheetTitle").textContent = group.title;
  const eb = eyebrow(group, "sheet__eyebrow");
  const slot = $("sheetEyebrow");
  slot.hidden = !eb;
  slot.replaceChildren(...(eb ? [...eb.childNodes] : []));
  slot.className = "sheet__eyebrow eyebrow";

  renderDescription(group, model.q);

  const ul = $("sheetInstances");
  ul.replaceChildren(...group.instances.map((inst) => instanceRow(inst, model.multiSystem)));
  $("sheetDatesLabel").textContent = group.instances.length > 1 ? `${group.instances.length} dates` : "Date";
  $("sheetArchive").textContent = state.archived[group.title] ? "Restore to Upcoming" : "Archive this event";

  const sheet = $("sheet");
  clearTimeout(sheetHideTimer);
  sheet.hidden = false;
  $("sheetPanel").style.transform = "";
  openOverlay(() => {
    sheet.classList.remove("is-open");
    sheetGroup = null;
    sheetHideTimer = setTimeout(() => (sheet.hidden = true), reduceMotion() ? 0 : 260);
  }, opener);
  requestAnimationFrame(() => {
    sheet.classList.add("is-open");
    $("sheetPanel").focus({ preventScroll: true });
  });
  document.querySelector(".sheet__body").scrollTop = 0;
}

// Show each distinct description once (branches sometimes word the same
// program differently), with search terms highlighted.
function renderDescription(group, q) {
  const box = $("sheetDesc");
  box.replaceChildren();
  const seen = new Set();
  for (const inst of group.instances) {
    const d = (inst.desc || "").trim();
    if (!d || seen.has(d)) continue;
    seen.add(d);
    if (seen.size > 3) break;
    const p = el("div", "sheet__descblock");
    if (q.empty) p.textContent = d;
    else {
      const ranges = highlightAll(d, q);
      for (const part of pieces(d, ranges)) p.append(part.mark ? el("mark", "", part.text) : part.text);
    }
    box.appendChild(p);
  }
  if (seen.size === 0) box.textContent = "No description available.";
}

function instanceRow(inst, multiSystem) {
  const li = el("li", "inst" + (inst.status === "cancelled" ? " inst--cancelled" : ""));
  const when = el("div", "inst__when");
  const { rel } = dayLabel(inst.startMs);
  if (rel) when.append(el("em", "", rel), " · ");
  when.append(`${fmtDayShort.format(inst.startMs)} · ${timeRange(inst)}`);
  if (inst.status) when.append(" ", el("span", `badge badge--${inst.status}`, STATUS_TEXT[inst.status]));
  const where = el("div", "inst__where", [placeLabel(inst, multiSystem), inst.where].filter(Boolean).join(" — "));
  const info = state.scope === "near" && state.nearby?.get(inst.key);
  if (info) {
    const t = distanceText(info, reachDef(state.reach)) || distanceText(info, reachDef("walk30"));
    if (t) where.append(" · ", el("span", "inst__dist", t));
  }
  const text = el("div");
  text.append(when, where);

  const actions = el("div", "inst__actions");
  const cal = el("a", "iconbtn");
  cal.href = gcalURL(inst);
  cal.target = "_blank";
  cal.rel = "noopener";
  cal.title = "Add to Google Calendar";
  cal.setAttribute("aria-label", cal.title);
  cal.appendChild(svgIcon("calendar"));
  const open = el("a", "iconbtn");
  open.href = inst.url;
  open.target = "_blank";
  open.rel = "noopener";
  open.title = `Open on ${hostOf(inst.url)}`;
  open.setAttribute("aria-label", `Open event page on ${hostOf(inst.url)}`);
  open.appendChild(svgIcon("external"));
  const ll = geoBranches?.[inst.key];
  if (ll) {
    const map = el("a", "iconbtn");
    map.href = `https://www.google.com/maps/search/?api=1&query=${ll[0]},${ll[1]}`;
    map.target = "_blank";
    map.rel = "noopener";
    map.title = "Directions";
    map.setAttribute("aria-label", `Map of ${inst.branchName}`);
    map.appendChild(svgIcon("pin"));
    actions.append(map);
  }
  actions.append(cal, open);

  li.append(text, actions);
  return li;
}

function attachSheetDrag(prefix) {
  const grip = $(prefix + "Grip");
  const panel = $(prefix + "Panel");
  const backdrop = $(prefix + "Backdrop");
  let y0 = 0, dy = 0, t0 = 0, pid = null, dragging = false;

  grip.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, a")) return;
    dragging = true;
    pid = e.pointerId;
    y0 = e.clientY;
    dy = 0;
    t0 = performance.now();
    grip.setPointerCapture(pid);
    panel.style.transition = "none";
  });
  grip.addEventListener("pointermove", (e) => {
    if (!dragging || e.pointerId !== pid) return;
    dy = Math.max(0, e.clientY - y0);
    panel.style.transform = `translateY(${dy}px)`;
    backdrop.style.opacity = String(Math.max(0, 1 - dy / panel.offsetHeight));
  });
  const end = (e) => {
    if (!dragging || e.pointerId !== pid) return;
    dragging = false;
    const velocity = dy / Math.max(1, performance.now() - t0);
    panel.style.transition = "";
    backdrop.style.opacity = "";
    panel.style.transform = "";
    if (dy > 110 || velocity > 0.6) dismissOverlay();
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
}

// Google Calendar link with Pacific wall-clock times and an explicit ctz.
function gcalURL(inst) {
  const fmt = (iso) => iso.slice(0, 19).replace(/[-:]/g, "");
  const start = fmt(inst.start);
  const end = inst.end ? fmt(inst.end) : wallClockPlusHour(inst.start);
  const sys = state.systems.get(inst.sys);
  const p = new URLSearchParams({ action: "TEMPLATE", text: inst.title, dates: `${start}/${end}`, ctz: TZ });
  p.set("location", [inst.where, inst.branchName, sys?.name].filter(Boolean).join(", "));
  p.set("details", (inst.desc ? inst.desc.slice(0, 1500) + "\n\n" : "") + inst.url);
  return "https://calendar.google.com/calendar/render?" + p.toString();
}

function wallClockPlusHour(iso) {
  const d = new Date(iso.slice(0, 19));
  d.setHours(d.getHours() + 1);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}00`;
}

// ---------- libraries picker ----------
// Grouped by system; each system header has a switch for all its branches
// and expands to per-branch switches.

let settingsSnapshot = null;
const expanded = new Set();

function openSettings() {
  if (!state.index) return;
  settingsSnapshot = new Set(state.selected);
  $("settingsSearch").value = "";
  renderSettings();

  const panel = $("settings");
  panel.hidden = false;
  panel.scrollTop = 0;
  openOverlay(() => {
    panel.hidden = true;
    const changed = settingsSnapshot.size !== state.selected.size || [...state.selected].some((k) => !settingsSnapshot.has(k));
    settingsSnapshot = null;
    // Editing the list means "show me my libraries".
    if (changed) state.scope = "mine";
    persistPrefs();
    state.limit = PAGE;
    render();
    if (changed) refresh(); // fetches only systems not already loaded
  }, $("chipWhere"));
  panel.focus({ preventScroll: true });
}

function renderSettings() {
  const q = normalize($("settingsSearch").value.trim());
  const ul = $("settingsList");
  ul.replaceChildren();
  let shownAny = false;

  for (const sys of state.index.systems) {
    const sysMatch = !q || normalize(`${sys.name} ${sys.short}`).includes(q);
    const branches = sys.branches.filter((b) => sysMatch || normalize(b.name).includes(q));
    if (branches.length === 0) continue;
    shownAny = true;

    const keys = sys.branches.map((b) => branchKey(sys.id, b.id));
    const on = keys.filter((k) => state.selected.has(k)).length;
    const open = expanded.has(sys.id) || (q && !sysMatch);

    const li = el("li", "sys");
    const head = el("div", "sys__head");
    const toggle = el("button", "sys__toggle" + (open ? " is-open" : ""));
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(open));
    const title = el("span", "sys__name", sys.name);
    const sub = el("span", "sys__sub", `${on ? `${on} of ${keys.length} branches` : `${keys.length} branches`} · ${sys.count.toLocaleString()} events${sys.stale ? " · out of date" : ""}`);
    const label = el("span", "sys__label");
    label.append(title, sub);
    toggle.append(svgIcon("chevron", 18), label);
    toggle.addEventListener("click", () => {
      if (expanded.has(sys.id)) expanded.delete(sys.id);
      else expanded.add(sys.id);
      renderSettings();
    });

    const sw = switchEl(on === keys.length, `All ${sys.name} branches`, (checked) => {
      for (const k of keys) checked ? state.selected.add(k) : state.selected.delete(k);
      renderSettings();
    });
    if (on > 0 && on < keys.length) sw.querySelector("input").indeterminate = true;
    head.append(toggle, sw);
    li.appendChild(head);

    if (open) {
      const sub = el("ul", "sys__branches");
      for (const b of branches) {
        const k = branchKey(sys.id, b.id);
        const row = el("li");
        const lab = el("label", "setrow");
        const name = el("span", "setrow__name", b.name);
        const n = el("span", "setrow__n", b.count ? String(b.count) : "");
        lab.append(name, n, switchEl(state.selected.has(k), null, (checked) => {
          checked ? state.selected.add(k) : state.selected.delete(k);
          renderSettings();
        }, true));
        row.appendChild(lab);
        sub.appendChild(row);
      }
      li.appendChild(sub);
    }
    ul.appendChild(li);
  }
  $("settingsEmpty").hidden = shownAny;
  const nSys = selectedSystems().size;
  $("settingsCount").textContent = `${state.selected.size} branches · ${nSys} ${nSys === 1 ? "system" : "systems"}`;

  // Keep focus on the control the user just toggled after the re-render.
  if (focusAfter) {
    ul.querySelectorAll("input")[focusAfter.idx]?.focus({ preventScroll: true });
    focusAfter = null;
  }
}

let focusAfter = null;

function switchEl(checked, ariaLabel, onChange, bare) {
  const wrap = el(bare ? "span" : "label", "switch");
  const input = el("input");
  input.type = "checkbox";
  input.checked = checked;
  if (ariaLabel) input.setAttribute("aria-label", ariaLabel);
  input.addEventListener("change", () => {
    focusAfter = { idx: [...$("settingsList").querySelectorAll("input")].indexOf(input) };
    onChange(input.checked);
  });
  wrap.append(input, el("span", "switch__track"));
  return wrap;
}

function setAllVisible(on) {
  const q = normalize($("settingsSearch").value.trim());
  for (const sys of state.index.systems) {
    const sysMatch = !q || normalize(`${sys.name} ${sys.short}`).includes(q);
    for (const b of sys.branches) {
      if (!sysMatch && !normalize(b.name).includes(q)) continue;
      const k = branchKey(sys.id, b.id);
      on ? state.selected.add(k) : state.selected.delete(k);
    }
  }
  renderSettings();
}

// ---------- nearby ----------
// Location never leaves the device: the page downloads the travel times for
// the nearest census tract (one of ~1,800 static files) and filters locally.

let geoBranches = null; // { "sfpl:31": [lat, lng] }, also used for map links
const geoCache = new Map();

function fetchGeo(path) {
  if (!geoCache.has(path)) {
    const p = fetch(path, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).then((r) => {
      if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
      return r.json();
    });
    p.catch(() => geoCache.delete(path)); // let a later attempt retry
    geoCache.set(path, p);
  }
  return geoCache.get(path);
}

async function loadGeoBranches() {
  geoBranches ??= await fetchGeo("/geo/branches.json");
  return geoBranches;
}

const roundTo = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

function originLabel() {
  if (!state.origin) return "";
  return state.origin.kind === "zip" ? `ZIP ${state.origin.zip}` : "Current location";
}

// Work out which branches are within reach of state.origin. No rendering.
async function computeNearby() {
  if (!state.origin) return;
  const origin = state.origin;
  state.nearStatus = "loading";
  try {
    const [tracts, branches] = await Promise.all([fetchGeo("/geo/tracts.json"), loadGeoBranches()]);
    const point = [origin.lat, origin.lng];
    const t = nearestTract(tracts, point);
    if (!t || t.km > OUTSIDE_KM) {
      if (state.origin !== origin) return;
      state.nearby = new Map();
      state.nearestKm = Math.min(...Object.values(branches).map((ll) => km(point, ll)));
      state.nearStatus = "outside";
      return;
    }
    const times = await fetchGeo(`/geo/near/${t.id}.json`);
    if (state.origin !== origin) return; // superseded by a newer origin
    state.nearby = nearbyBranches(point, branches, times);
    state.nearStatus = "ready";
  } catch {
    if (state.origin !== origin) return;
    state.nearStatus = "error";
    state.nearMsg = navigator.onLine ? "Couldn’t load travel times. Try again." : "You’re offline, and travel times for this spot aren’t saved yet.";
  }
}

async function resolveNearby() {
  state.limit = PAGE;
  render();
  await computeNearby();
  render();
  if (state.nearStatus === "ready") refresh(); // fetch systems not loaded yet
}

function setOrigin(origin) {
  state.origin = origin;
  state.originOpen = false;
  state.nearMsg = "";
  persistPrefs();
  resolveNearby();
}

function locate() {
  if (!("geolocation" in navigator)) {
    state.nearStatus = "denied";
    state.nearMsg = "This browser can’t share its location. Type a ZIP code instead.";
    state.originOpen = true;
    render();
    return;
  }
  state.nearStatus = "locating";
  state.nearMsg = "";
  render();
  navigator.geolocation.getCurrentPosition(
    // ~100 m is plenty for minutes-away, and that's all that gets stored.
    (pos) => setOrigin({ kind: "here", lat: roundTo(pos.coords.latitude, 3), lng: roundTo(pos.coords.longitude, 3), at: Date.now() }),
    (err) => {
      state.nearStatus = err.code === err.PERMISSION_DENIED ? "denied" : "error";
      state.nearMsg = err.code === err.PERMISSION_DENIED ? "Location is turned off for this site. Type a ZIP code instead." : "Couldn’t get your location. Try again, or type a ZIP code.";
      state.originOpen = true;
      render();
    },
    { enableHighAccuracy: false, timeout: 15000, maximumAge: 5 * 60 * 1000 }
  );
}

// On the road the phone moves: refresh a stale "current location" when the
// page comes back, but only if permission is already granted (never prompt).
async function maybeRelocate() {
  if (state.scope !== "near" || state.origin?.kind !== "here" || state.nearStatus === "locating") return;
  if (Date.now() - (state.origin.at || 0) < 10 * 60 * 1000) return;
  try {
    const perm = await navigator.permissions?.query({ name: "geolocation" });
    if (perm?.state === "granted") locate();
  } catch {
    /* Permissions API missing: wait for the user to ask */
  }
}

async function submitZip() {
  const zip = $("zipInput").value.trim();
  if (!/^\d{5}$/.test(zip)) {
    state.nearMsg = "Type a 5-digit ZIP code.";
    renderScope(true);
    return;
  }
  try {
    const zips = await fetchGeo("/geo/zips.json");
    const ll = zips[zip];
    if (!ll) {
      state.nearMsg = `${zip} isn’t in the Bay Area libraries’ range.`;
      renderScope(true);
      return;
    }
    setOrigin({ kind: "zip", zip, lat: ll[0], lng: ll[1], at: Date.now() });
  } catch {
    state.nearMsg = "Couldn’t load ZIP codes. Try again.";
    renderScope(true);
  }
}

function setScope(scope) {
  if (state.scope === scope) return;
  state.scope = scope;
  state.limit = PAGE;
  persistPrefs();
  if (scope === "near") {
    if (!state.origin) state.originOpen = true;
    else if (!state.nearby || state.nearStatus !== "ready") {
      resolveNearby();
      maybeRelocate();
      return;
    } else maybeRelocate();
  }
  render();
  refresh();
}

function setReach(key) {
  state.reach = key;
  state.limit = PAGE;
  persistPrefs();
  render();
  refresh();
}

function widerReach() {
  const r = reachDef(state.reach);
  const next = REACHES.indexOf(r) + 1;
  return REACHES[next] ?? null;
}

function nearEmptyState() {
  const zipAction = ["Type a ZIP code", () => {
    state.originOpen = true;
    openPicker("where");
    $("zipInput").focus();
  }];
  if (!state.origin && state.nearStatus !== "locating") {
    return emptyState({ icon: "📍", title: "Where are you?", text: "See events at libraries within a walk or a short drive. Your location stays on this device.", action: ["Use my location", locate] });
  }
  if (state.nearStatus === "locating" || state.nearStatus === "loading" || (state.nearStatus === "idle" && state.origin)) {
    const box = el("div");
    for (let i = 0; i < 4; i++) box.appendChild(el("div", "skel"));
    return box;
  }
  if (state.nearStatus === "outside") {
    const mi = Math.round((state.nearestKm ?? 0) * 0.621);
    return emptyState({ icon: "🧭", title: "Outside the Bay Area", text: `Nearby covers libraries from Sonoma County to Gilroy. The closest one is about ${mi} miles away.`, action: zipAction });
  }
  if (state.nearStatus === "denied" || state.nearStatus === "error") {
    return emptyState({ icon: "📍", title: "No starting point", text: state.nearMsg, action: state.nearStatus === "error" && state.origin ? ["Try again", resolveNearby] : zipAction });
  }
  if (scopeKeys().size === 0) {
    const wider = widerReach();
    return emptyState({ icon: "🚶", title: `No libraries within ${reachDef(state.reach).label}`, text: "Try a longer distance.", action: wider ? [`Show ${wider.label}`, () => setReach(wider.key)] : null });
  }
  return null;
}

function renderScope(keepFocus) {
  for (const b of $("scopeSeg").children) {
    const on = b.dataset.scope === state.scope;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-pressed", String(on));
  }
  const near = state.scope === "near";
  $("nearBar").hidden = !near;

  const ob = $("originBtn");
  ob.hidden = !near || !state.origin;
  ob.textContent = state.origin ? `📍 ${originLabel()} · change` : "";
  ob.setAttribute("aria-expanded", String(state.originOpen));

  const panelOpen = near && (state.originOpen || (!state.origin && state.nearStatus !== "locating"));
  $("originPanel").hidden = !panelOpen;
  const msg = $("originMsg");
  msg.textContent = state.nearMsg;
  msg.classList.toggle("is-error", !!state.nearMsg);
  $("useLocation").disabled = state.nearStatus === "locating";
  $("useLocation").textContent = state.nearStatus === "locating" ? "Locating…" : "Use my location";
  if (keepFocus) $("zipInput").focus();

  const pills = $("reachPills");
  pills.replaceChildren();
  for (const r of REACHES) {
    const on = r.key === state.reach;
    const btn = el("button", "pill " + (on ? "is-active" : ""));
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(on));
    btn.append(r.label);
    if (state.nearStatus === "ready" && state.nearby) {
      let n = 0;
      for (const info of state.nearby.values()) if (within(info, r)) n++;
      btn.append(" ", el("span", "pill__n", String(n)));
      btn.title = `${n} ${n === 1 ? "library" : "libraries"} within ${r.label}`;
    }
    btn.addEventListener("click", () => {
      setReach(r.key);
      if (pickerKind === "where") dismissOverlay(); // one choice: done
    });
    pills.appendChild(btn);
  }
}

// ---------- search ----------

let searchTimer = null;
function onSearchInput(value) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = value;
    state.limit = PAGE;
    if (!value.trim()) state.everywhere = false;
    render();
    window.scrollTo({ top: 0 });
    if ([...wantedSystems()].some((id) => !state.systems.has(id))) refresh();
  }, 120);
}

function clearSearch() {
  state.query = "";
  state.everywhere = false;
  $("search").value = "";
  render();
}

// ---------- wiring ----------

$("refreshBtn").addEventListener("click", async () => {
  $("refreshBtn").classList.add("is-spinning");
  await refresh();
  $("refreshBtn").classList.remove("is-spinning");
});
$("statusRetry").addEventListener("click", () => {
  state.failed.clear();
  refresh();
});
$("settingsDone").addEventListener("click", dismissOverlay);
$("settingsSearch").addEventListener("input", renderSettings);
$("selectAll").addEventListener("click", () => setAllVisible(true));
$("selectNone").addEventListener("click", () => setAllVisible(false));

for (const b of $("scopeSeg").children) b.addEventListener("click", () => setScope(b.dataset.scope));
$("originBtn").addEventListener("click", () => {
  state.originOpen = !state.originOpen;
  state.nearMsg = "";
  renderScope();
});
$("useLocation").addEventListener("click", locate);
$("zipGo").addEventListener("click", submitZip);
$("zipInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    submitZip();
  }
});

$("chipWhere").addEventListener("click", (e) => openPicker("where", e.currentTarget));
$("chipAges").addEventListener("click", (e) => openPicker("ages", e.currentTarget));
$("chipType").addEventListener("click", (e) => openPicker("type", e.currentTarget));
$("chipArchived").addEventListener("click", () => setTab(state.tab === "archived" ? "upcoming" : "archived"));
$("pickerBackdrop").addEventListener("click", dismissOverlay);
$("pickerDone").addEventListener("click", dismissOverlay);
$("chooseLibs").addEventListener("click", () => swapOverlay(openSettings));

$("search").addEventListener("input", (e) => onSearchInput(e.target.value));
$("search").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("search").value) {
    e.preventDefault();
    clearSearch();
  }
});

$("sheetBackdrop").addEventListener("click", dismissOverlay);
$("sheetClose").addEventListener("click", dismissOverlay);
$("sheetArchive").addEventListener("click", () => {
  const title = sheetGroup.title;
  dismissOverlay();
  setTimeout(() => toggleArchive(title), 120);
});
attachSheetDrag("sheet");
attachSheetDrag("picker");

new ResizeObserver(() => {
  document.documentElement.style.setProperty("--topbar-h", $("topbar").offsetHeight + "px");
}).observe($("topbar"));

// New data lands every few hours; look for it on focus, when the network
// returns, and every few minutes while open.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    refresh();
    maybeRelocate();
  }
});
window.addEventListener("online", () => refresh());
window.addEventListener("offline", renderStatus);
setInterval(() => {
  if (document.visibilityState !== "visible") return;
  renderStatus();
  if (!activeOverlay && !swiping && state.loading.size === 0) {
    if (signature(buildModel()) !== lastSignature) render();
  }
}, 60 * 1000);
setInterval(() => document.visibilityState === "visible" && refresh(), CHECK_MS);

// A reload keeps history.state; an overlay entry left from before would make
// the next overlay skip its push, and closing it would leave the page.
if (history.state?.overlay) history.replaceState(null, "");
localStorage.removeItem("le.catsOff"); // replaced by le.cats

// Deep link: /?q=chess searches on load.
const initialQ = new URLSearchParams(location.search).get("q");
if (initialQ) {
  $("search").value = initialQ;
  state.query = initialQ;
}

// Nearby needs its branch list before the cached systems can be picked.
// Wait briefly for it (it's usually cached), then let it finish in the background.
if (state.scope === "near" && state.origin) {
  const pending = computeNearby();
  const done = await Promise.race([pending.then(() => true), new Promise((r) => setTimeout(() => r(false), 2500))]);
  if (!done) pending.then(() => (render(), refresh()));
}
await loadFromCache();
render();
refresh();
maybeRelocate();
// Branch coordinates are small; with them every event gets a map link.
loadGeoBranches().catch(() => {});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}

