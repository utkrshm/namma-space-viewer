// Search over the POIs and rooms of a scene, for the F search and the "Walk to" card.
//
// Two matchers, whose hits are merged by id, the better score winning:
//
// - The backend kit's `search` (src/nav/kit/navkit.js, vendored unchanged): tokens of the label,
//   aliases, category, hints and room; plurals, prefixes of 3+ letters, one or two typos; and
//   "bed in bedroom" style place phrases.
// - The viewer's own scorer, below, over the same documents and with the same field weights. It
//   adds synonyms (src/poi/synonyms.ts: "couch" finds the sofa, "loo" the restroom, "way out" the
//   exit), finer typo scores and half-typed words (src/poi/fuzzy.ts), and missing or extra spaces
//   ("tablelamp", "spot light"). It reads "X in Y" phrases the same way the kit does.
//
// The own scorer finds whatever the kit finds, at least as well, so the kit is only asked about
// "X in Y" phrases, where it may settle on another room Y (see `searchPlaces`).
//
// Ranking: a word of the place's name scores 1, an alias 0.95, a synonym of a name word 0.85, a
// typo of a name word at most 0.75, and category, hint and room words less (the kit's weights).
// A place's score is the mean over the query words plus a little for its confidence, as in the
// kit. On top of that, a place whose name is what was typed comes before places that only have
// it as an alias or hint, so "bed" finds the POI called "bed" before the "single bed" that lists
// "bed" as an alias. Ties go by id, so the order never changes from one keystroke to the next.
// When some place has every number typed, places that miss one are left out: "room 2" is room
// 2, never room 3.
//
// The documents' expanded words (synonyms, joined words) are worked out once per index array and
// kept in a WeakMap; a keystroke then scores each distinct word of the scene once per query word.

import { distanceToPolygon, normalise, search as kitSearch } from "../nav/kit/navkit.js";
import type { NavKit, SceneSearchHit, SearchDoc } from "../nav/kit/navkit.js";
import { wordScore } from "./fuzzy.ts";
import { SYNONYM_GROUPS } from "./synonyms.ts";

/** The kit's field weights. */
const FIELD_WEIGHT: Record<string, number> = { label: 1, alias: 0.95, category: 0.7, hint: 0.5, room: 0.5 };
/** A synonym of a place's word scores this share of the word itself. */
const SYNONYM_WEIGHT = 0.85;
/** A query word below this matched nothing; a place needs one word and a mean above it (the kit's rule). */
const MIN_SCORE = 0.5;
/** Score added for a label that is exactly the query, and for one that contains all its words. */
const EXACT_BONUS = 0.2;
const CONTAINS_BONUS = 0.1;
/** And for a label that is the typed text itself, letter for letter ("speakers", not "speaker"). */
const SAME_NAME_BONUS = 0.06;
/** And up to this for the share of the label's words that were typed, typos and prefixes too: "tabel" finds the table before the table lamp. */
const NAME_SHARE_BONUS = 0.02;
/** Neighbouring words of a name joined into one ("table lamp" -> "tablelamp"), at most this many. */
const MAX_JOINED = 3;
/** The kit's place words: "X in Y", "X near Y", ... */
const PLACE = /\b(in|inside|at|near|by|next to)\b/g;
const NEAR_WORDS = new Set(["near", "by", "next to"]);
const DIGIT = /\d/;

/** A hit of the place search. */
export interface PlaceHit extends SceneSearchHit {
  /**
   * Words of the place that are not in its name and that a query word was taken to mean, through
   * a typo, a half word or a synonym: ["couch"] when "couhc" finds the sofa. At most two.
   */
  matched: string[];
}

// ── Synonyms ──────────────────────────────────────────────────────────

/** Each synonym phrase (normalised words joined by spaces) -> the other phrases of its groups, joined without spaces. */
const SYNONYMS = new Map<string, Set<string>>();
let longestPhrase = 1;
for (const group of SYNONYM_GROUPS) {
  const phrases = group.map((phrase) => normalise(phrase)).filter((words) => words.length);
  for (const words of phrases) {
    const key = words.join(" ");
    const others = SYNONYMS.get(key) ?? new Set<string>();
    for (const other of phrases) if (other.join(" ") !== key) others.add(other.join(""));
    SYNONYMS.set(key, others);
    longestPhrase = Math.max(longestPhrase, words.length);
  }
}
/** Longest run of neighbouring words looked at as one, in a place and in a query. */
const LONGEST_RUN = Math.max(longestPhrase, MAX_JOINED);

// ── Documents, expanded once per index ────────────────────────────────

interface Term {
  /** Index of the term's text in the scene's vocabulary. */
  at: number;
  weight: number;
  /** The place's own words to show when a query word reaches this term other than exactly; null for name and room words. */
  shown: string | null;
  synonym: boolean;
}

interface Doc {
  doc: SearchDoc;
  terms: Term[];
  /** The label's words, for the exact and contains bonuses. */
  label: string[];
}

interface Prepared {
  docs: Doc[];
  /** Every distinct term text of the scene. */
  vocabulary: string[];
  /** Scores of recent query words against the vocabulary: the words before the one being typed come back on every keystroke. */
  recent: Map<string, Float32Array>;
}

/** How many query words' scores `Prepared.recent` keeps. */
const RECENT_WORDS = 64;

const prepared = new WeakMap<SearchDoc[], Prepared>();

function prepare(index: SearchDoc[]): Prepared {
  const cached = prepared.get(index);
  if (cached) return cached;
  const vocabulary: string[] = [];
  const at = new Map<string, number>();
  const intern = (text: string) => {
    let i = at.get(text);
    if (i === undefined) at.set(text, (i = vocabulary.push(text) - 1));
    return i;
  };

  const docs = index.map((doc) => {
    const best = new Map<string, Term>();
    const add = (text: string, weight: number, shown: string | null, synonym: boolean) => {
      // A synonym never hides the place's own word of the same text (see the skip in `rank`).
      const key = synonym ? `~${text}` : text;
      const had = best.get(key);
      if (!had || weight > had.weight) best.set(key, { at: intern(text), weight, shown, synonym });
    };
    for (const [field, weight] of Object.entries(FIELD_WEIGHT)) {
      // The name and the room are on the result row already: nothing to show for those.
      const plain = field === "label" || field === "room";
      // Normalised again: the bundles' own documents are not always stemmed ("speakers"). The
      // tokens as they are stay terms too, so that whatever the kit matches, this matches.
      const tokens = doc.tokens[field] ?? [];
      for (const token of tokens) add(token, weight, plain ? null : token, false);
      const words = tokens.flatMap((token) => normalise(token));
      // Names are joined up to MAX_JOINED words; aliases, whose words run on from one alias to
      // the next in the document, only in pairs.
      const joined = field === "label" ? MAX_JOINED : field === "alias" ? 2 : 1;
      for (let i = 0; i < words.length; i++) {
        for (let n = 1; n <= Math.min(LONGEST_RUN, words.length - i); n++) {
          const phrase = words.slice(i, i + n);
          const shown = plain ? null : phrase.join(" ");
          if (n <= joined) add(phrase.join(""), weight, shown, false);
          for (const other of SYNONYMS.get(phrase.join(" ")) ?? []) add(other, weight * SYNONYM_WEIGHT, shown, true);
        }
      }
    }
    return { doc, terms: [...best.values()], label: normalise(doc.label) };
  });
  const result = { docs, vocabulary, recent: new Map<string, Float32Array>() };
  prepared.set(index, result);
  return result;
}

// ── Queries ───────────────────────────────────────────────────────────

interface QueryWord {
  /** Normalised (stemmed) word. */
  text: string;
  /** The word as typed, when it is the last one and still being typed. */
  typed: string | null;
}

/**
 * The words of a query, normalised like the kit's. When `typing` is set and the text does not
 * end in a space, the last word is the one being typed. A lone stop word being typed is kept
 * ("a" on the way to "aisle").
 */
function queryWords(text: string, typing: boolean): QueryWord[] {
  const words: QueryWord[] = normalise(text).map((word) => ({ text: word, typed: null }));
  const raw = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  if (!typing || !/[a-z0-9]$/i.test(text) || !raw.length) return words;
  const last = raw[raw.length - 1];
  if (!words.length) return raw.length === 1 ? [{ text: last, typed: last }] : [];
  if (normalise(last)[0] === words[words.length - 1].text) words[words.length - 1].typed = last;
  return words;
}

/** One word of the query, or neighbouring words joined, to be scored against the scene's words. */
interface Unit {
  forms: string[];
  typing: boolean;
  /** Length of the shortest form. */
  length: number;
  from: number;
  to: number;
}

/** The query's words one by one, then runs of 2, 3, ... neighbouring words joined. */
function unitsOf(words: QueryWord[]): Unit[] {
  const units: Unit[] = [];
  for (let n = 1; n <= Math.min(LONGEST_RUN, words.length); n++) {
    for (let from = 0; from + n <= words.length; from++) {
      const last = words[from + n - 1];
      const head = words.slice(from, from + n - 1).map((w) => w.text).join("");
      const forms = [head + last.text];
      if (last.typed && last.typed !== last.text) forms.push(head + last.typed);
      units.push({ forms, typing: last.typed !== null, length: Math.min(...forms.map((f) => f.length)), from, to: from + n });
    }
  }
  return units;
}

interface OwnHit {
  doc: SearchDoc;
  label: string[];
  score: number;
  unmatched: string[];
  matched: string[];
}

interface WordHit {
  score: number;
  term: Term;
  /** Score of the term's text before its weight: 1 for the exact word. */
  raw: number;
}

/** Scores of a query unit against every word of the scene (each form, the best). */
function unitScores(scene: Prepared, unit: Unit, typos: boolean): Float32Array {
  const key = `${unit.typing ? 1 : 0}${typos ? 1 : 0}${unit.forms.join(" ")}`;
  let out = scene.recent.get(key);
  if (out) return out;
  out = new Float32Array(scene.vocabulary.length);
  for (const form of unit.forms) {
    for (let i = 0; i < out.length; i++) {
      const score = wordScore(form, scene.vocabulary[i], unit.typing, typos);
      if (score > out[i]) out[i] = score;
    }
  }
  if (scene.recent.size >= RECENT_WORDS) scene.recent.delete(scene.recent.keys().next().value!);
  scene.recent.set(key, out);
  return out;
}

/** Score every place of `docs` against the query words; hits best first. */
function rank(scene: Prepared, docs: Doc[], words: QueryWord[]): OwnHit[] {
  if (!words.length) return [];
  const units = unitsOf(words);
  // Joined words must be exact or a prefix: a typo is looked for in the words one by one.
  const scores = units.map((unit, u) => unitScores(scene, unit, u < words.length));
  const bestTerm = (entry: Doc, u: number): WordHit | null => {
    let best: WordHit | null = null;
    for (const term of entry.terms) {
      const raw = scores[u][term.at];
      // A synonym is not reached by a prefix under 4 letters: "loo" is not "looking glass".
      if (term.synonym && raw < 1 && units[u].length < 4) continue;
      if (raw > 0 && (!best || raw * term.weight > best.score)) best = { score: raw * term.weight, term, raw };
    }
    return best;
  };

  const n = words.length;
  const hits: OwnHit[] = [];
  for (const entry of docs) {
    // Each word on its own, then runs of joined words (longest first), which take their words
    // when they score better than those words together: "table lamp" for "tablelamp".
    const byWord: (WordHit | null)[] = units.slice(0, n).map((_, u) => bestTerm(entry, u));
    const claimed = new Array<boolean>(n).fill(false);
    for (let u = units.length - 1; u >= n; u--) {
      const { from, to } = units[u];
      if (claimed.slice(from, to).some(Boolean)) continue;
      const run = bestTerm(entry, u);
      const apart = byWord.slice(from, to).reduce((sum, hit) => sum + (hit?.score ?? 0), 0);
      if (run && run.score * (to - from) > apart) for (let i = from; i < to; i++) (byWord[i] = run), (claimed[i] = true);
    }

    let total = 0;
    let bestAny = 0;
    const unmatched: string[] = [];
    const matched: string[] = [];
    byWord.forEach((hit, i) => {
      const score = hit?.score ?? 0;
      total += score;
      bestAny = Math.max(bestAny, score);
      if (score < MIN_SCORE) unmatched.push(words[i].typed ?? words[i].text);
      else if (hit?.term.shown && (hit.term.synonym || hit.raw < 1) && !matched.includes(hit.term.shown)) matched.push(hit.term.shown);
    });
    const coverage = total / n;
    if (bestAny < MIN_SCORE || coverage < MIN_SCORE) continue;
    hits.push({
      doc: entry.doc,
      label: entry.label,
      score: Math.round((coverage + 0.05 * entry.doc.confidence) * 1e4) / 1e4,
      unmatched,
      matched: matched.slice(0, 2),
    });
  }
  hits.sort((a, b) => b.score - a.score || compareIds(a.doc.id, b.doc.id));
  return hits;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface OwnSearch {
  hits: OwnHit[];
  /** The query words a name is compared with for the bonuses: the "what" of an "X in Y" phrase. */
  words: QueryWord[];
  /**
   * For an "X in Y" phrase, every place the kit could return: its hits for X, for Y and for both.
   * Null for a plain query, where the kit has nothing to add (see `searchPlaces`).
   */
  candidates: SearchDoc[] | null;
}

/** The viewer's own search. A query is an "X in Y" phrase exactly when it is one for the kit. */
function ownSearch(scene: Prepared, query: string): OwnSearch {
  const lowered = query.toLowerCase();
  for (const m of lowered.matchAll(PLACE)) {
    const what = queryWords(lowered.slice(0, m.index), false);
    const after = lowered.slice(m.index + m[0].length);
    if (what.length && normalise(after).length) return placeSearch(scene, what, after, NEAR_WORDS.has(m[1]));
  }
  const words = queryWords(query, true);
  const hits = rank(scene, scene.docs, words);
  return { hits, words, candidates: null };
}

/** "X in Y": the X among the POIs of room Y, or else within a few metres of the POI Y (the kit's rule). */
function placeSearch(scene: Prepared, what: QueryWord[], whereText: string, near: boolean): OwnSearch {
  const pois = scene.docs.filter((d) => d.doc.type === "poi");
  const rooms = scene.docs.filter((d) => d.doc.type === "room");
  const where = queryWords(whereText, true);
  const roomHits = rank(scene, rooms, where);
  const anchorHits = rank(scene, pois, where);
  // A POI's score for X does not depend on the others, so X among some POIs is X among all, kept.
  const whatHits = rank(scene, pois, what);
  const bothHits = rank(scene, scene.docs, [...what, ...where]);
  // What the kit could return: the same, without the word being typed taken as a short prefix.
  const kitWhere = queryWords(whereText, false);
  const kitHits = where.some((w) => w.typed)
    ? [...rank(scene, rooms, kitWhere), ...rank(scene, pois, kitWhere), ...rank(scene, scene.docs, [...what, ...kitWhere])]
    : [...roomHits, ...anchorHits, ...bothHits];
  const candidates = [...new Set([...kitHits, ...whatHits].map((hit) => hit.doc))];

  const room = roomHits[0]?.doc;
  const anchor = anchorHits[0]?.doc;
  let keep: (doc: SearchDoc) => boolean;
  if (room) keep = (doc) => doc.room === room.id || (near && !!room.polygon && distanceToPolygon(doc.xy, room.polygon) <= 2.0);
  else if (anchor) {
    const reach = near ? 3.0 : 1.5;
    keep = (doc) => doc.id !== anchor.id && Math.hypot(doc.xy[0] - anchor.xy[0], doc.xy[1] - anchor.xy[1]) <= reach;
  } else return { hits: bothHits, words: what, candidates };
  return { hits: whatHits.filter((hit) => keep(hit.doc)), words: what, candidates };
}

// ── Both, merged ──────────────────────────────────────────────────────

/** POIs and rooms matching `query`, best first, at most k. */
export function searchPlaces(kit: NavKit, query: string, k = 6): PlaceHit[] {
  const { hits: own, words, candidates } = ownSearch(prepare(kit.index), query);
  // Every query word scores here at least as well as in the kit (src/poi/fuzzy.ts), against the
  // same words with the same weights, so for a plain query the kit's hits are among these hits
  // and score no higher: asking it would change nothing (tests/search-fuzzy.test.mjs checks this
  // on every scene). For "X in Y" it may pick another room Y, so its hits are merged in. It is
  // asked among the places it could return, which gives the same hits in a fraction of the time,
  // and for more than k so that a boosted hit lower in its order can still come up.
  const kitHits = candidates ? kitSearch(candidates, query, k * 3) : [];
  const texts = words.map((w) => w.text);
  const sameName = query.trim().toLowerCase();

  const merged = new Map<string, PlaceHit>();
  for (const hit of kitHits) {
    const item = kit.get(hit.id);
    if (item) merged.set(hit.id, { ...hit, item, matched: [] });
  }
  const labels = new Map(own.map((hit) => [hit.doc.id, hit.label]));
  for (const hit of own) {
    const item = kit.get(hit.doc.id);
    if (!item) continue;
    const kitScore = merged.get(hit.doc.id)?.score ?? 0;
    merged.set(hit.doc.id, {
      id: hit.doc.id,
      type: hit.doc.type,
      label: hit.doc.label,
      score: Math.max(hit.score, kitScore),
      unmatched: hit.unmatched,
      matched: hit.matched,
      item,
    });
  }

  const hits = [...merged.values()].map((hit) => {
    const label = labels.get(hit.id) ?? normalise(hit.label);
    const contains = texts.length > 0 && texts.every((w) => label.includes(w));
    const exact = (contains && label.length === texts.length) || (texts.length > 0 && label.join("") === texts.join(""));
    const typedWord = (l: string) => words.some((w) => [w.text, w.typed ?? w.text].some((form) => wordScore(form, l, w.typed !== null) >= MIN_SCORE));
    const typedShare = label.length ? label.filter(typedWord).length / label.length : 0;
    const bonus =
      (exact ? EXACT_BONUS : contains ? CONTAINS_BONUS : 0) +
      (hit.label.trim().toLowerCase() === sameName ? SAME_NAME_BONUS : 0) +
      NAME_SHARE_BONUS * typedShare;
    return { ...hit, score: Math.round((hit.score + bonus) * 1e4) / 1e4 };
  });
  hits.sort((a, b) => b.score - a.score || compareIds(a.id, b.id));
  // A number names one place: when some place has every number typed, the places that only
  // share the other words go ("room 2" lists room 2, not room 3).
  const hasNumbers = (hit: PlaceHit) => !hit.unmatched.some((word) => DIGIT.test(word));
  return (hits.some(hasNumbers) ? hits.filter(hasNumbers) : hits).slice(0, k);
}
