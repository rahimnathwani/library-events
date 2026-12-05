import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize, parseQuery, matches, snippet, highlightAll, pieces } from "../public/search.js";

test("normalize strips case and accents", () => {
  assert.equal(normalize("Café NIÑOS"), "cafe ninos");
});

test("parseQuery: words, phrases, exclusions", () => {
  assert.deepEqual(parseQuery('Book Club "story time" -virtual'), {
    include: ["book", "club", "story time"],
    exclude: ["virtual"],
    empty: false,
  });
  assert.equal(parseQuery("   ").empty, true);
  assert.deepEqual(parseQuery('"unclosed phrase').include, ["unclosed phrase"]);
  assert.deepEqual(parseQuery("- -").include, []);
});

test("matches requires every term and no excluded term", () => {
  const hay = normalize("Toddler Storytime\nGlen Park\nSongs and rhymes en español");
  assert.ok(matches(hay, parseQuery("storytime espanol")));
  assert.ok(!matches(hay, parseQuery("storytime chess")));
  assert.ok(!matches(hay, parseQuery("storytime -rhymes")));
  assert.ok(matches(hay, parseQuery('"glen park"')));
});

test("snippet centers on the first match and marks all terms", () => {
  const text = "Intro words here. ".repeat(10) + "Bring your chess set; chess boards provided. " + "Outro. ".repeat(20);
  const sn = snippet(text, parseQuery("chess"));
  assert.ok(sn.pre && sn.post);
  const marked = pieces(sn.text, sn.ranges).filter((p) => p.mark).map((p) => p.text);
  assert.deepEqual(marked, ["chess", "chess"]);
});

test("snippet maps accented matches back to the original text", () => {
  const sn = snippet("Hora de cuentos en Español para niños", parseQuery("espanol ninos"));
  const marked = pieces(sn.text, sn.ranges).filter((p) => p.mark).map((p) => p.text);
  assert.deepEqual(marked, ["Español", "niños"]);
});

test("snippet is null when the description doesn't contain a term", () => {
  assert.equal(snippet("Nothing relevant", parseQuery("chess")), null);
  assert.equal(snippet("", parseQuery("chess")), null);
});

test("highlightAll merges overlapping ranges", () => {
  assert.deepEqual(highlightAll("storytime story", parseQuery("story storytime")), [[0, 9], [10, 15]]);
});
