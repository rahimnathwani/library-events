import { normalize, parseQuery, matches, snippet, highlightAll, pieces } from "./search.js";

// ---------- storage ----------

const LS_SEL = "le.selected"; // ["sfpl:31", ...] branch keys
const LS_ARCHIVED = "le.archived"; // { [title]: true }
const LS_CATS_OFF = "le.catsOff"; // [categoryKey]
const LS_AUD = "le.aud"; // "", "kids", "teens", "adults"
const LS_HINT = "le.hintSeen";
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
  catsOff: new Set(loadJSON(LS_CATS_OFF, [])),
  aud: loadJSON(LS_AUD, ""),
  tab: "upcoming",
  query: "",
  everywhere: false, // search all systems, not just the selected branches
  loading: new Set(), // system ids being fetched
  failed: new Set(), // system ids whose fetch failed this session
  limit: PAGE,
};

function persistPrefs() {
  saveJSON(LS_SEL, [...state.selected]);
  saveJSON(LS_ARCHIVED, state.archived);
  saveJSON(LS_CATS_OFF, [...state.catsOff]);
  saveJSON(LS_AUD, state.aud);
}

const branchKey = (sys, branch) => `${sys}:${branch}`;
const systemOf = (key) => key.slice(0, key.indexOf(":"));

function selectedSystems() {
  return new Set([...state.selected].map(systemOf));
}

// Systems whose events are needed for the current view.
function wantedSystems() {
  if (state.everywhere && state.query.trim()) return new Set(state.index?.systems.map((s) => s.id) ?? []);
  return selectedSystems();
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
  const everywhere = searching && state.everywhere;
  const byTitle = new Map();
  let matchedOutside = 0;

  for (const [id, sys] of state.systems) {
    const inScope = everywhere || selectedSystems().has(id);
    if (!inScope) continue;
    for (const e of sys.events) {
      if (e.endMs < now) continue;
      if (!everywhere && !state.selected.has(e.key)) continue;
      if (searching && !matches(e.hay, q)) continue;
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
    g.systems = new Set(g.instances.map((i) => i.sys));
    groups.push(g);
  }
  groups.sort((a, b) => a.next - b.next || a.title.localeCompare(b.title));

  const archived = groups.filter((g) => state.archived[g.title]);
  const upcoming = groups.filter((g) => !state.archived[g.title]);
  const inTab = state.tab === "archived" ? archived : upcoming;

  const counts = {};
  for (const g of inTab) counts[g.cat] = (counts[g.cat] || 0) + 1;
  const shown = (list) => list.filter((g) => !state.catsOff.has(g.cat));
  const visible = shown(inTab);

  if (searching && !everywhere) matchedOutside = countOutside(q, now);

  return {
    q,
    visible,
    hidden: inTab.length - visible.length,
    archivedCount: shown(archived).length,
    counts,
    matchedOutside,
    multiSystem: new Set(visible.flatMap((g) => [...g.systems])).size > 1 || selectedSystems().size > 1,
  };
}

// How many events outside the selected branches match, among systems already
// loaded. Used for the "also in other libraries" prompt; -1 means some
// systems aren't loaded yet, so the count is unknown.
function countOutside(q, now) {
  if (!state.index) return 0;
  let n = 0;
  for (const sys of state.systems.values()) {
    for (const e of sys.events) {
      if (state.selected.has(e.key) || e.endMs < now) continue;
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
  return { hm: `${get("hour")}:${get("minute")}`, period: get("dayPeriod").toUpperCase() };
}

// "10:30–11:15 AM", "11:30 AM–12:30 PM", or "10:30 AM".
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
  renderTabs(model);
  renderFilters(model);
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
  if (state.selected.size === 0 && !state.everywhere) {
    textEl.textContent = "No libraries selected";
    return;
  }
  const parts = [];
  if (!navigator.onLine) parts.push("Offline");
  const shown = [...wantedSystems()].map((id) => state.systems.get(id)).filter(Boolean);
  const oldest = Math.min(...shown.map((s) => Date.parse(s.file.fetchedAt)));
  if (Number.isFinite(oldest)) parts.push(`Updated ${agoText(oldest)}`);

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

function renderTabs(model) {
  $("archCount").textContent = model.archivedCount > 0 ? `(${model.archivedCount})` : "";
  for (const [id, name] of [["tabUpcoming", "upcoming"], ["tabArchived", "archived"]]) {
    const on = state.tab === name;
    const tab = $(id);
    tab.classList.toggle("is-active", on);
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  listEl.setAttribute("aria-labelledby", state.tab === "upcoming" ? "tabUpcoming" : "tabArchived");
}

function setTab(name, focus) {
  if (state.tab === name) return;
  state.tab = name;
  state.limit = PAGE;
  render();
  if (focus) $(name === "upcoming" ? "tabUpcoming" : "tabArchived").focus();
}

const AUDIENCES = [
  ["", "All ages"],
  ["kids", "Kids"],
  ["teens", "Teens"],
  ["adults", "Adults"],
];

function renderFilters(model) {
  const audEl = $("audience");
  if (!audEl.childElementCount) {
    for (const [key, label] of AUDIENCES) {
      const b = el("button", "seg__btn", label);
      b.type = "button";
      b.dataset.key = key;
      b.addEventListener("click", () => {
        state.aud = key;
        state.limit = PAGE;
        persistPrefs();
        render();
      });
      audEl.appendChild(b);
    }
  }
  for (const b of audEl.children) {
    const on = b.dataset.key === state.aud;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-pressed", String(on));
  }

  const pillsEl = $("pills");
  const focusedKey = document.activeElement?.closest?.("#pills") ? document.activeElement.dataset.key : null;
  pillsEl.replaceChildren();
  for (const def of state.index?.categories ?? []) {
    const off = state.catsOff.has(def.key);
    const n = model.counts[def.key] || 0;
    // Hide empty categories unless switched off (it must stay reachable to turn back on).
    if (n === 0 && !off) continue;
    const btn = el("button", "pill " + (off ? "is-off" : "is-active"));
    btn.type = "button";
    btn.dataset.key = def.key;
    btn.setAttribute("aria-pressed", String(!off));
    btn.append(def.label);
    if (n > 0) btn.append(" ", el("span", "pill__n", String(n)));
    btn.addEventListener("click", (e) => toggleCategory(def.key, e));
    pillsEl.appendChild(btn);
  }
  if (state.catsOff.size > 0) {
    const reset = el("button", "pill pill--reset", "Show all");
    reset.type = "button";
    reset.dataset.key = "__reset";
    reset.addEventListener("click", resetCategories);
    pillsEl.appendChild(reset);
  }
  if (focusedKey) pillsEl.querySelector(`[data-key="${CSS.escape(focusedKey)}"]`)?.focus({ preventScroll: true });
}

// Click toggles one category. Alt/Option-click (or long-press) shows only it.
function toggleCategory(key, e) {
  if (e?.altKey) {
    soloCategory(key);
    return;
  }
  if (state.catsOff.has(key)) state.catsOff.delete(key);
  else state.catsOff.add(key);
  state.limit = PAGE;
  persistPrefs();
  render();
}

function soloCategory(key) {
  state.catsOff = new Set((state.index?.categories ?? []).map((c) => c.key).filter((k) => k !== key));
  state.limit = PAGE;
  persistPrefs();
  render();
}

function resetCategories() {
  state.catsOff.clear();
  state.limit = PAGE;
  persistPrefs();
  render();
  $("pills").querySelector(".pill")?.focus({ preventScroll: true });
}

let moreObserver = null;

function renderList(model) {
  moreObserver?.disconnect();
  listEl.replaceChildren();

  if (state.selected.size === 0 && !(state.everywhere && state.query.trim())) {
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
  const where = state.everywhere ? "across all Bay Area libraries" : "in your libraries";
  box.append(el("span", "", `${n} ${n === 1 ? "event" : "events"} ${where}`));
  if (state.everywhere) {
    const b = el("button", "linkbtn", "Only my libraries");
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
    const extra = model.hidden > 0 ? ` ${model.hidden} more hidden by category filters.` : "";
    if (!state.everywhere && model.matchedOutside !== 0) {
      const more = model.matchedOutside > 0 ? `${model.matchedOutside} ${model.matchedOutside === 1 ? "match" : "matches"} at other Bay Area libraries.` : "Other Bay Area libraries may have some.";
      return emptyState({ icon: "🔎", title: `Nothing for “${q}” at your libraries`, text: more + extra, action: ["Search all libraries", () => setEverywhere(true)] });
    }
    return emptyState({ icon: "🔎", title: `No matches for “${q}”`, text: `Try fewer or different words.${extra}`, action: ["Clear search", clearSearch] });
  }
  if (model.hidden > 0) {
    return emptyState({ icon: "🗂️", title: "Everything is filtered out", text: `${model.hidden} ${model.hidden === 1 ? "event is" : "events are"} hidden by category filters.`, action: ["Show all categories", resetCategories] });
  }
  if (state.tab === "archived") {
    return emptyState({ icon: "📥", title: "Nothing archived", text: "Archive events you’re not interested in and they’ll wait here." });
  }
  if (state.aud) {
    return emptyState({ icon: "📚", title: "Nothing for this age group", text: "No upcoming events at your libraries match this audience." });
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
  box.append(el("span", "", (touch ? "Swipe a card left to archive events you’re not interested in." : "Use a card’s archive button — or swipe it — to hide events you’re not interested in.") + " Tap 🏛 to choose libraries across the Bay Area."));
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
  for (const p of group.places.slice(0, 2)) meta.append(el("span", "chip", placeLabel(p, model.multiSystem)));
  if (group.places.length > 2) meta.append(el("span", "chip chip--more", `+${group.places.length - 2}`));
  if (group.instances.length > 1) meta.append(el("span", "card__dates", `${group.instances.length} dates`));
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
  history.pushState({ overlay: true }, "");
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
  actions.append(cal, open);

  li.append(text, actions);
  return li;
}

function attachSheetDrag() {
  const grip = $("sheetGrip");
  const panel = $("sheetPanel");
  const backdrop = $("sheetBackdrop");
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
    persistPrefs();
    state.limit = PAGE;
    render();
    if (changed) refresh(); // fetches only systems not already loaded
  }, $("settingsBtn"));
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
$("settingsBtn").addEventListener("click", openSettings);
$("settingsDone").addEventListener("click", dismissOverlay);
$("settingsSearch").addEventListener("input", renderSettings);
$("selectAll").addEventListener("click", () => setAllVisible(true));
$("selectNone").addEventListener("click", () => setAllVisible(false));

$("tabUpcoming").addEventListener("click", () => setTab("upcoming"));
$("tabArchived").addEventListener("click", () => setTab("archived"));
$("tabs").addEventListener("keydown", (e) => {
  if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) {
    e.preventDefault();
    setTab(e.key === "ArrowLeft" || e.key === "Home" ? "upcoming" : "archived", true);
  }
});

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
attachSheetDrag();

new ResizeObserver(() => {
  document.documentElement.style.setProperty("--topbar-h", $("topbar").offsetHeight + "px");
}).observe($("topbar"));

// New data lands every few hours; look for it on focus, when the network
// returns, and every few minutes while open.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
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

// Deep link: /?q=chess searches on load.
const initialQ = new URLSearchParams(location.search).get("q");
if (initialQ) {
  $("search").value = initialQ;
  state.query = initialQ;
}

await loadFromCache();
render();
refresh();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}

