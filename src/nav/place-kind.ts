// Telling a POI from a room among the kit's places (src/nav/kit/navkit.js `kit.get`).
//
// A room has an outline (`polygon_m`); a POI never has one. Other fields do not tell them apart:
// the Auditorium's rooms carry a `category` too, as POIs do.

import type { Poi, Room } from "./kit/navkit.js";

/** True for a POI, false for a room. */
export const isPoi = (place: Poi | Room): place is Poi => !("polygon_m" in place);
