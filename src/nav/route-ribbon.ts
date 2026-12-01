// The planned route on the floor: a soft orange ribbon with feathered edges, and glowing yellow
// chevrons that travel along it towards the destination. The part already walked turns grey and
// loses its arrows.
//
// The ribbon is one strip mesh. Each vertex carries how far along the route it is (`aS`, metres)
// and which side it is on (`aV`, -1 to 1); the fragment shader draws the edges, the walked part
// and the moving arrows from those, so walking along only changes a uniform.

import * as THREE from "three";
import { reducedMotion } from "../motion";
import type { NavKit } from "./kit/navkit.js";

export interface RouteRibbonOptions {
  /** Full width of the ribbon, metres, including its feathered edges. */
  widthM: number;
  color: number;
  walkedColor: number;
  arrowColor: number;
}

export interface RouteRibbon {
  readonly object: THREE.Mesh;
  /** Grey the first `distanceM` metres. */
  setProgress(distanceM: number): void;
  /** Once per frame, with the time in seconds. */
  update(timeS: number): void;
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
const RENDER_ORDER = 900;

const vertexShader = /* glsl */ `
  attribute float aS;
  attribute float aV;
  varying float vS;
  varying float vV;
  void main() {
    vS = aS;
    vV = aV;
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
  uniform float uHalfWidth;
  varying float vS;
  varying float vV;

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
    float d = vS + side * uHalfWidth * 0.7 - uOffset;
    float f = fract(d / uSpacing) * uSpacing; // metres behind the front of the current arrow
    float aa = max(fwidth(d), 0.004);
    float stroke = band(f, 0.0, 0.09, aa);
    float glow = band(f, -0.05, 0.16, 0.06);
    float arrowArea = 1.0 - smoothstep(0.55, 0.72, side);
    // Only on the way still ahead: they appear just in front of the walker and fade before the marker.
    float ahead = smoothstep(uProgress + 0.15, uProgress + 0.6, vS) * (1.0 - smoothstep(uLength - 0.7, uLength - 0.3, vS));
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
  const positions: number[] = [];
  const along: number[] = [];
  const across: number[] = [];
  const indices: number[] = [];

  let s = 0;
  for (let i = 0; i < polyline.length; i++) {
    if (i > 0) s += Math.hypot(polyline[i][0] - polyline[i - 1][0], polyline[i][1] - polyline[i - 1][1]);
    const [nx, ny, stretch] = edgeNormal(polyline, i);
    for (const sideSign of [1, -1]) {
      const reach = half * stretch * sideSign;
      const p = kit.floorToViewer([polyline[i][0] + nx * reach, polyline[i][1] + ny * reach, 0]);
      positions.push(p[0], p[1] + LIFT, p[2]);
      along.push(s);
      across.push(sideSign);
    }
    if (i > 0) {
      const k = 2 * i;
      indices.push(k - 2, k - 1, k, k - 1, k + 1, k);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("aS", new THREE.Float32BufferAttribute(along, 1));
  geometry.setAttribute("aV", new THREE.Float32BufferAttribute(across, 1));
  geometry.setIndex(indices);

  const uniforms = {
    uColour: { value: new THREE.Color(options.color) },
    uWalked: { value: new THREE.Color(options.walkedColor) },
    uArrow: { value: new THREE.Color(options.arrowColor) },
    uProgress: { value: 0 },
    uLength: { value: s },
    uOffset: { value: 0 },
    uSpacing: { value: ARROW_SPACING_M },
    uHalfWidth: { value: half },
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
