// Client-side full-text search over titles, descriptions, branches and tags.
// The whole Bay Area is ~11k events in the next 60 days, so a linear scan of
// precomputed lowercase "haystacks" takes a few milliseconds per keystroke;
// no index structure is needed.

// Lowercase and strip accents, so "cafe" finds "Café" and "nino" finds "niño".
export function normalize(s) {
  return (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

// Query syntax: words must all appear (any order, substring match);
// "quoted phrases" must appear as written; -word excludes.
//   storytime spanish -virtual
//   "book club" mystery
export function parseQuery(q) {
  const include = [];
  const exclude = [];
  const re = /(-?)"([^"]*)"?|(-?)(\S+)/g;
  for (let m; (m = re.exec(q)); ) {
    const neg = m[1] || m[3];
    const term = normalize((m[2] ?? m[4] ?? "").trim());
    if (!term || term === "-") continue;
    (neg ? exclude : include).push(term);
  }
  return { include, exclude, empty: include.length === 0 && exclude.length === 0 };
}

export function matches(hay, query) {
  for (const t of query.include) if (!hay.includes(t)) return false;
  for (const t of query.exclude) if (hay.includes(t)) return false;
  return true;
}

// A short excerpt of text around the first included term, with the ranges of
// every term occurrence inside it, for highlighting. Returns null when no
// term occurs in text (e.g. it matched the title or branch instead).
export function snippet(text, query, radius = 70) {
  if (!text || query.include.length === 0) return null;
  // normalize() can change string length (NFD splits accented letters), so
  // search a per-character mapping back to the original text.
  const { norm, map } = normalizeWithMap(text);
  let first = -1;
  for (const t of query.include) {
    const i = norm.indexOf(t);
    if (i !== -1 && (first === -1 || i < first)) first = i;
  }
  if (first === -1) return null;

  let start = Math.max(0, map[first] - radius);
  let end = Math.min(text.length, map[first] + radius * 2);
  // Snap to word boundaries so the excerpt doesn't start mid-word.
  if (start > 0) {
    const sp = text.indexOf(" ", start);
    if (sp !== -1 && sp < map[first]) start = sp + 1;
  }
  if (end < text.length) {
    const sp = text.lastIndexOf(" ", end);
    if (sp > map[first]) end = sp;
  }

  const ranges = [];
  for (const t of query.include) {
    for (let i = norm.indexOf(t); i !== -1; i = norm.indexOf(t, i + t.length)) {
      const a = map[i];
      const b = i + t.length < map.length ? map[i + t.length] : text.length;
      if (a >= start && b <= end) ranges.push([a - start, b - start]);
    }
  }
  const merged = mergeRanges(ranges);
  return {
    // One-for-one whitespace replacement keeps the ranges' offsets valid.
    text: text.slice(start, end).replace(/\s/g, " "),
    ranges: merged,
    pre: start > 0,
    post: end < text.length,
  };
}

// Ranges of every included term across the whole text, merged, for
// highlighting a full description.
export function highlightAll(text, query) {
  if (!text || query.include.length === 0) return [];
  const { norm, map } = normalizeWithMap(text);
  const ranges = [];
  for (const t of query.include) {
    for (let i = norm.indexOf(t); i !== -1; i = norm.indexOf(t, i + t.length)) {
      ranges.push([map[i], i + t.length < map.length ? map[i + t.length] : text.length]);
    }
  }
  return mergeRanges(ranges);
}

function mergeRanges(ranges) {
  ranges.sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}

// normalizeWithMap returns the normalized string and, for each of its
// characters, the index of the original character it came from.
function normalizeWithMap(text) {
  let norm = "";
  const map = [];
  for (let i = 0; i < text.length; i++) {
    const n = normalize(text[i]);
    for (let k = 0; k < n.length; k++) map.push(i);
    norm += n;
  }
  return { norm, map };
}

// Split text into [{ text, mark }] pieces from highlight ranges.
export function pieces(text, ranges) {
  const out = [];
  let at = 0;
  for (const [a, b] of ranges) {
    if (a > at) out.push({ text: text.slice(at, a), mark: false });
    out.push({ text: text.slice(a, b), mark: true });
    at = b;
  }
  if (at < text.length) out.push({ text: text.slice(at), mark: false });
  return out;
}
