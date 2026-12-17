// The planned route on the floor: a soft orange ribbon with feathered edges, and glowing yellow
// chevrons that travel along it towards the destination. The part already walked turns grey and
// loses its arrows. With a lead set (directions mode: the visitor walks the route themselves), the
// chevrons of the next few metres glow at full strength and the ones further on are fainter, so
// the way to go next stands out from where they stand.
//
// The ribbon is one strip mesh. Each vertex carries how far along the route it is (`aS`, metres),
// which side it is on (`aV`, -1 to 1) and the ribbon's half-width there (`aHalf`, metres); the
// fragment shader draws the edges, the walked part and the moving arrows from those, so walking
// along only changes a uniform.
//
// Collision aware: given the scene's clearance (`RouteRibbonOptions.clearance`), each edge stops
// `edgeGapM` short of the nearest wall or piece of furniture instead of running into it, so the
// ribbon narrows (on that side only) where the way is tight.

import * as THREE from "three";
import { reducedMotion } from "../motion.ts";
import type { NavKit } from "./kit/navkit.js";

export interface RouteRibbonOptions {
  /** Full width of the ribbon, metres, including its feathered edges. */
  widthM: number;
  color: number;
  walkedColor: number;
  arrowColor: number;
  /**
   * Distance (metres) from the floor point (x, y) in the floor frame to the nearest wall or piece
   * of furniture; Infinity when none is near. Without it the ribbon keeps its full width.
   */
  clearance?: (x: number, y: number) => number;
  /** Gap each edge keeps from walls and furniture, metres. */
  edgeGapM?: number;
}

export interface RouteRibbon {
  readonly object: THREE.Mesh;
  /** Grey the first `distanceM` metres. */
  setProgress(distanceM: number): void;
  /** Once per frame, with the time in seconds. */
  update(timeS: number): void;
  /** Make the chevrons of the next `distanceM` metres stand out; 0 shows them all alike. */
  setLead(distanceM: number): void;
  dispose(): void;
}

/** Distance between two arrows, metres. */
const ARROW_SPACING_M = 0.55;
/** How fast the arrows travel, metres per second. */
const ARROW_SPEED_M_S = 0.6;
/** Height above the floor, viewer units (as the navkit ribbon). */
const LIFT = 0.01;
/** At sharp corners the ribbon edge is pushed out at most this many half-widths. */
const MITER_LIMIT = 2;
/** The route is resampled at this spacing, metres, so the width can follow walls closely. */
const SAMPLE_M = 0.1;
/** Narrowest a side of the ribbon gets next to a wall, metres, so the route never vanishes. */
const MIN_SIDE_M = 0.04;
const RENDER_ORDER = 900;

const vertexShader = /* glsl */ `
  attribute float aS;
  attribute float aV;
  attribute float aHalf;
  varying float vS;
  varying float vV;
  varying float vHalf;
  void main() {
    vS = aS;
    vV = aV;
    vHalf = aHalf;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  uniform vec3 uColour;
  uniform vec3 uWalked;
  uniform vec3 uArrow;
  uniform float uProgress;
  uniform float uLength;
  uniform float uOffset;
  uniform float uSpacing;
  uniform float uLead;
  varying float vS;
  varying float vV;
  varying float vHalf;

  // 1 inside [a, b] along x, with edges softened over 'soft'.
  float band(float x, float a, float b, float soft) {
    return smoothstep(a - soft, a + soft, x) * (1.0 - smoothstep(b - soft, b + soft, x));
  }

  void main() {
    float side = abs(vV);
    // Soft ribbon: a fuller core that feathers out towards both edges. It fades in at the start
    // and out just before the destination, so it ends under the waypoint marker's glow instead of
    // cutting across the marker.
    float body = 1.0 - smoothstep(0.35, 1.0, side);
    float core = 1.0 - smoothstep(0.0, 0.6, side);
    float ends = smoothstep(0.0, 0.25, vS) * (1.0 - smoothstep(uLength - 0.5, uLength - 0.2, vS));

    float walked = 1.0 - smoothstep(uProgress - 0.12, uProgress + 0.12, vS);
    vec3 colour = mix(uColour + 0.12 * core, uWalked, walked);
    float alpha = body * mix(0.62 + 0.18 * core, 0.4, walked) * ends;

    // Chevrons pointing along the route: the tip is on the centre line and the wings trail
    // behind it, so at the same 'd' the sides sit further back than the middle.
    float d = vS + side * vHalf * 0.7 - uOffset;
    float f = fract(d / uSpacing) * uSpacing; // metres behind the front of the current arrow
    float aa = max(fwidth(d), 0.004);
    float stroke = band(f, 0.0, 0.09, aa);
    float glow = band(f, -0.05, 0.16, 0.06);
    float arrowArea = 1.0 - smoothstep(0.55, 0.72, side);
    // Only on the way still ahead: they appear just in front of the walker and fade before the marker.
    float ahead = smoothstep(uProgress + 0.15, uProgress + 0.6, vS) * (1.0 - smoothstep(uLength - 0.7, uLength - 0.3, vS));
    // With a lead: full strength over the next uLead metres, fainter beyond (they still show the way on).
    float lead = uLead > 0.0 ? mix(0.45, 1.0, 1.0 - smoothstep(uProgress + uLead - 0.8, uProgress + uLead, vS)) : 1.0;
    ahead *= lead;
    float arrow = stroke * arrowArea * ahead;
    float halo = glow * arrowArea * ahead * 0.45;

    colour = mix(colour, uArrow, clamp(arrow + halo * 0.6, 0.0, 1.0));
    alpha = max(alpha, max(arrow * 0.95, halo * 0.8));

    gl_FragColor = vec4(colour, alpha);
    #include <colorspace_fragment>
  }
`;

/** Build the ribbon for a route polyline in the floor frame (metres). */
export function createRouteRibbon(kit: NavKit, polyline: readonly (readonly number[])[], options: RouteRibbonOptions): RouteRibbon {
  const half = options.widthM / 2;
  const gap = options.edgeGapM ?? 0;
  const points = resample(polyline, SAMPLE_M);
  const positions: number[] = [];
  const along: number[] = [];
  const across: number[] = [];
  const halves: number[] = [];
  const indices: number[] = [];

  let s = 0;
  for (let i = 0; i < points.length; i++) {
    if (i > 0) s += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    const [nx, ny, stretch] = edgeNormal(points, i);
    const reaches = [1, -1].map((sideSign) => {
      const wanted = half * stretch;
      if (!options.clearance) return wanted;
      return Math.max(Math.min(wanted, MIN_SIDE_M), freeReach(points[i], [nx * sideSign, ny * sideSign], wanted, gap, options.clearance));
    });
    const mean = (reaches[0] + reaches[1]) / 2;
    reaches.forEach((reach, k) => {
      const sideSign = k === 0 ? 1 : -1;
      const p = kit.floorToViewer([points[i][0] + nx * reach * sideSign, points[i][1] + ny * reach * sideSign, 0]);
      positions.push(p[0], p[1] + LIFT, p[2]);
      along.push(s);
      across.push(sideSign);
      halves.push(mean);
    });
    if (i > 0) {
      const k = 2 * i;
      indices.push(k - 2, k - 1, k, k - 1, k + 1, k);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("aS", new THREE.Float32BufferAttribute(along, 1));
  geometry.setAttribute("aV", new THREE.Float32BufferAttribute(across, 1));
  geometry.setAttribute("aHalf", new THREE.Float32BufferAttribute(halves, 1));
  geometry.setIndex(indices);

  const uniforms = {
    uColour: { value: new THREE.Color(options.color) },
    uWalked: { value: new THREE.Color(options.walkedColor) },
    uArrow: { value: new THREE.Color(options.arrowColor) },
    uProgress: { value: 0 },
    uLength: { value: s },
    uOffset: { value: 0 },
    uSpacing: { value: ARROW_SPACING_M },
    uLead: { value: 0 },
  };
  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "route-ribbon";
  mesh.renderOrder = RENDER_ORDER;
  mesh.frustumCulled = false;

  const still = reducedMotion();

  return {
    object: mesh,
    setProgress(distanceM) {
      uniforms.uProgress.value = distanceM;
    },
    update(timeS) {
      // Kept within one spacing so the float never grows large.
      uniforms.uOffset.value = still ? 0 : (timeS * ARROW_SPEED_M_S) % ARROW_SPACING_M;
    },
    setLead(distanceM) {
      uniforms.uLead.value = distanceM;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

/**
 * The left-hand normal at polyline point `i` (floor frame) and how far to stretch it so the
 * ribbon keeps its width through a corner (a miter, capped at MITER_LIMIT).
 */
function edgeNormal(polyline: readonly (readonly number[])[], i: number): [number, number, number] {
  const normalOf = (a: readonly number[], b: readonly number[]): [number, number] | null => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const n = Math.hypot(dx, dy);
    return n > 1e-9 ? [-dy / n, dx / n] : null;
  };
  const before = i > 0 ? normalOf(polyline[i - 1], polyline[i]) : null;
  const after = i < polyline.length - 1 ? normalOf(polyline[i], polyline[i + 1]) : null;
  const a = before ?? after, b = after ?? before;
  if (!a || !b) return [0, 0, 0];
  let mx = a[0] + b[0], my = a[1] + b[1];
  const m = Math.hypot(mx, my);
  if (m < 1e-9) return [a[0], a[1], 1]; // a full turn back: no sensible miter
  mx /= m;
  my /= m;
  const cos = mx * a[0] + my * a[1];
  return [mx, my, Math.min(1 / Math.max(cos, 1e-6), MITER_LIMIT)];
}

/**
 * How far (metres, at most `wanted`) the ribbon's edge may reach from `point` along the unit
 * direction `dir` and stay `gap` clear of walls and furniture. Sphere tracing: the clearance at a
 * point is a distance no obstacle is nearer than, so the edge can safely step that far (less the
 * gap) before looking again.
 */
function freeReach(point: readonly number[], dir: readonly number[], wanted: number, gap: number, clearance: (x: number, y: number) => number): number {
  let reach = 0;
  for (let step = 0; step < 32 && reach < wanted; step++) {
    const free = clearance(point[0] + dir[0] * reach, point[1] + dir[1] * reach);
    if (free === Infinity) return wanted; // nothing near, also within the rest of the ribbon's width
    const ahead = free - gap;
    if (ahead < 0.002) break;
    reach = Math.min(wanted, reach + ahead);
  }
  return reach;
}

/** The polyline with extra points so no two neighbours are more than `spacing` apart. Its corners are kept. */
function resample(polyline: readonly (readonly number[])[], spacing: number): number[][] {
  if (polyline.length === 0) return [];
  const out: number[][] = [[polyline[0][0], polyline[0][1]]];
  for (let i = 1; i < polyline.length; i++) {
    const [ax, ay] = polyline[i - 1], [bx, by] = polyline[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / spacing));
    for (let k = 1; k <= n; k++) out.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
  }
  return out;
}
