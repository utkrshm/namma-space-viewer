// Search over the POIs and rooms of a scene.
//
// The matching itself is the backend kit's `search` (tokens of label, aliases, category, hints
// and room; "bed in bedroom" style place phrases). This adds one rule on top: a place whose
// own name is what was typed comes before places that only have it as an alias or hint, so
// "bed" finds the POI called "bed" before the "single bed" that lists "bed" as an alias.

import { normalise } from "../nav/kit/navkit.js";
import type { NavKit, SceneSearchHit } from "../nav/kit/navkit.js";

/** Score added for a label that is exactly the query, and for one that contains all its words. */
const EXACT_BONUS = 0.2;
const CONTAINS_BONUS = 0.1;

export function searchPlaces(kit: NavKit, query: string, k = 6): SceneSearchHit[] {
  const words = normalise(query);
  if (!words.length) return [];

  // Ask for more than k so that a boosted hit lower in the kit's order can still come up.
  const hits = kit.search(query, k * 3).map((hit) => {
    const label = normalise(hit.label);
    const exact = label.length === words.length && words.every((w) => label.includes(w));
    const contains = words.every((w) => label.includes(w));
    return { ...hit, score: hit.score + (exact ? EXACT_BONUS : contains ? CONTAINS_BONUS : 0) };
  });
  hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  return hits.slice(0, k);
}
