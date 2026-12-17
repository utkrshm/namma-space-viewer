// How close a typed word is to a word of a place, for the place search (src/poi/search.ts).
//
// The kit's matcher (src/nav/kit/navkit.js) knows exact words, prefixes of 3+ letters and one or
// two typos, all at fixed scores. This scores the same cases more finely, so the ranking can tell
// a near miss from a far one, and adds what people do while typing: a word still being typed is
// a prefix from its first letter ("so" for sofa), and a slip inside that half word still finds it
// ("porjec" for projector). Rules:
//
//   exact          1.0
//   prefix         0.8 for 3+ letters; 0.65 for 2 letters and 0.55 for 1, only while typing
//   typo           0.5 to 0.75: an edit distance (insert, delete, change, swap two neighbours)
//                  of at most 1 on words of 4-6 letters, 2 on 7-10, 3 on 11+; words under 4
//                  letters must be exact. The closer, the higher; for words of 6+ letters the
//                  share of letter triples in common counts as much as the distance. Never
//                  below the kit's 0.7 for one typo and 0.6 for two in words of 8+ letters.
//   typo in a half word being typed: 0.6
//
// Words with a digit never match by typo, so "room 2" does not find "room 3".
//
// A pair of words never scores below what the kit's matcher gives it, so a place the kit finds,
// this finds at least as well. The place search relies on that to leave the kit out of plain
// queries and to ask it about "X in Y" only among the places it found itself.

/** Score of an exact prefix of 3+ letters (the kit's 0.8), and of the 1 and 2 letter prefixes. */
const PREFIX = 0.8;
const SHORT_PREFIX = [0, 0.55, 0.65];
/** A typo scores TYPO_BASE + TYPO_RANGE * similarity (similarity 0..1). */
const TYPO_BASE = 0.5;
const TYPO_RANGE = 0.25;
const TYPING_TYPO = 0.6;

/** Rows of the distance table, reused from call to call: a keystroke computes thousands. */
let rows = new Int32Array(96);

/** Typos allowed between two words, by the length of the shorter one. */
export function allowedTypos(length: number): number {
  return length < 4 ? 0 : length < 7 ? 1 : length < 11 ? 2 : 3;
}

/**
 * Edit distance with swaps of neighbouring letters (optimal string alignment, the kit's rule).
 * Returns `max + 1` as soon as the distance is known to be above `max`.
 */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const width = b.length + 1;
  if (rows.length < 3 * width) rows = new Int32Array(6 * width);
  // Three rows in one buffer, reused: two rows back (for swaps), the last row, this row.
  let before = 0;
  let prev = width;
  let row = 2 * width;
  for (let j = 0; j < width; j++) rows[prev + j] = j;
  for (let i = 1; i <= a.length; i++) {
    rows[row] = i;
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(rows[prev + j] + 1, rows[row + j - 1] + 1, rows[prev + j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, rows[before + j - 2] + 1);
      rows[row + j] = d;
      if (d < low) low = d;
    }
    if (low > max) return max + 1;
    [before, prev, row] = [prev, row, before];
  }
  return rows[prev + b.length];
}

function trigrams(word: string): string[] {
  const padded = `  ${word} `;
  const out: string[] = [];
  for (let i = 0; i + 3 <= padded.length; i++) out.push(padded.slice(i, i + 3));
  return out;
}

/** Share of letter triples two words have in common (Dice coefficient, 0..1). */
export function trigramSimilarity(a: string, b: string): number {
  const ta = trigrams(a);
  const left = new Map<string, number>();
  for (const t of ta) left.set(t, (left.get(t) ?? 0) + 1);
  let common = 0;
  const tb = trigrams(b);
  for (const t of tb) {
    const n = left.get(t) ?? 0;
    if (n > 0) {
      common++;
      left.set(t, n - 1);
    }
  }
  return (2 * common) / (ta.length + tb.length);
}

const DIGIT = /\d/;

/** The kit's score for a typo: 0.7 for one, 0.6 for two in words of 8+ letters. */
function kitTypo(distance: number, shorter: number): number {
  return distance === 1 ? 0.7 : distance === 2 && shorter >= 8 ? 0.6 : 0;
}

/**
 * How well query word `q` matches place word `d`, 0..1 (see the table at the top). `typing` is
 * true for the last word of a query that does not end in a space: it may be a prefix of any
 * length, and may have a slip in it. With `typos` false only exact words and prefixes count.
 */
export function wordScore(q: string, d: string, typing = false, typos = true): number {
  if (q === d) return 1;
  if (d.startsWith(q)) {
    if (q.length >= 3) return PREFIX;
    if (typing) return SHORT_PREFIX[q.length];
  }
  if (!typos || DIGIT.test(q) || DIGIT.test(d)) return 0;

  const allowed = allowedTypos(Math.min(q.length, d.length));
  if (allowed > 0) {
    const distance = editDistance(q, d, allowed);
    if (distance <= allowed) {
      let similarity = 1 - distance / Math.max(q.length, d.length);
      if (q.length >= 6 && d.length >= 6) similarity = (similarity + trigramSimilarity(q, d)) / 2;
      return Math.max(kitTypo(distance, Math.min(q.length, d.length)), TYPO_BASE + TYPO_RANGE * similarity);
    }
  }
  // A slip in a half-typed word: compare with the start of `d` of about the same length.
  if (typing && q.length >= 4 && d.length > q.length) {
    for (let n = q.length - 1; n <= q.length + 1; n++) if (editDistance(q, d.slice(0, n), 1) <= 1) return TYPING_TYPO;
  }
  return 0;
}
