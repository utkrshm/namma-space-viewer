// The colour of a planned route, shared by the 3D ribbon (route-view.ts) and the plan (minimap
// overlay, minimap-layer.ts). Change it here and both follow.

/** CSS colour of the route. */
export const ROUTE_COLOUR = "#ff7a45";

/** The same colour as a number, for three.js materials. */
export const ROUTE_COLOUR_HEX = Number.parseInt(ROUTE_COLOUR.slice(1), 16);
