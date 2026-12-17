// The walker's body: one clearance used everywhere the camera is treated as a person.
//
//   - free fly: the radius of the camera's collision capsule (src/rooms/mesh.ts, collision.ts);
//   - guided walks: the distance a route keeps from walls and furniture (src/nav/director.ts
//     plans on grid cells at least this far from obstacles, falling back to the grid's own
//     cells only where a doorway is narrower);
//   - and the turning radius of route corners (src/nav/director.ts).
//
// Change BODY_RADIUS_M here; everything above follows. Metres.

/**
 * Clearance of the walker from walls and furniture, metres. 0.25 m was asked for; on New Home it
 * closes the way out of Room C (the sofa room) to the hall, at about (-2.65, -0.38) on the floor,
 * and the doorway of Room D at about (1.87, 1.23): no route links those rooms with a 0.25 m body.
 * A 0.2 m body keeps every room pair that a 0.1 m body can reach connected (npm run test:routeclear).
 */
export const BODY_RADIUS_M = 0.15;

/**
 * The walker's radius on scenes with local floors (tiered seating, a stage: the bundle's
 * `grid.floor`), metres: both the free-fly collider and the routes' clearance there. Final
 * capture's seat rows leave 0.3 to 0.5 m of tread between one row's seats and the next row's,
 * and its side aisles pass close to the seat ends; a 0.15 m body stuck in both, an 0.08 m body
 * (with the step at knee height, LOCAL_FLOOR_STEP_M) walks along the rows and up and down the
 * tiers (tests/fcnav.test.mjs). Chosen per scene by src/nav/clear-planner.ts bodyRadiusOfKit.
 */
export const SEATING_BODY_RADIUS_M = 0.08;

/** Smallest radius a guided walk turns with at a corner, metres (where the floor allows it). */
export const TURN_RADIUS_M = 0.5;
