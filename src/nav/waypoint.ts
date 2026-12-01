// The destination marker of a planned route: a slightly raised, glowing, translucent disc on the
// floor that breathes slowly, with rings that rise out of its rim and fade as they spread.
//
// Sizes are in metres and the whole marker is scaled by `kit.viewerUnitsPerMetre`, so it looks
// the same in every scene. Drawing follows the route: no depth test by default (route-view.ts
// turns it on when there is an occluder), render order just above the ribbon so it covers the
// ribbon's end.

import * as THREE from "three";
import { reducedMotion } from "../motion.ts";

/** Radius of the disc, metres. */
const DISC_RADIUS_M = 0.3;
/** How far the disc's top sits above the floor, metres. */
const DISC_HEIGHT_M = 0.04;
/** Radius of the soft glow on the floor around the disc, metres. */
const HALO_RADIUS_M = 0.62;
/** A pulse ring grows from the disc's rim to this many disc radii before it is gone. */
const RING_REACH = 2.1;
/** Seconds for one breath (and one ring's life). Two rings run half a breath apart. */
const BREATH_S = 2.6;
const RINGS = 2;
const RENDER_ORDER = 905;

const CORE = "255, 176, 112"; // soft orange, close to the route
const RIM = "255, 222, 150"; // warm yellow highlight, the colour of the route's arrows

export interface Waypoint {
  readonly object: THREE.Group;
  /** Viewer-space floor point (null hides the marker). */
  setPosition(p: readonly [number, number, number] | null): void;
  /** Once per frame, with the time in seconds. */
  update(timeS: number): void;
  dispose(): void;
}

export function createWaypoint(viewerUnitsPerMetre: number): Waypoint {
  const group = new THREE.Group();
  group.name = "route-waypoint";
  group.visible = false;
  group.scale.setScalar(viewerUnitsPerMetre);

  const disposables: { dispose(): void }[] = [];
  const material = (texture: THREE.Texture | null, opacity: number, color = 0xffffff): THREE.MeshBasicMaterial => {
    const m = new THREE.MeshBasicMaterial({
      color,
      map: texture,
      transparent: true,
      opacity,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    disposables.push(m);
    if (texture) disposables.push(texture);
    return m;
  };
  const add = (mesh: THREE.Mesh, order: number): THREE.Mesh => {
    mesh.renderOrder = RENDER_ORDER + order;
    mesh.frustumCulled = false;
    disposables.push(mesh.geometry);
    group.add(mesh);
    return mesh;
  };
  const flat = (mesh: THREE.Mesh, y: number): THREE.Mesh => {
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = y;
    return mesh;
  };

  // Glow on the floor under and around the disc.
  const haloMaterial = material(radialTexture([
    [0, `rgba(${CORE}, 0.55)`],
    [0.45, `rgba(${CORE}, 0.28)`],
    [1, `rgba(${CORE}, 0)`],
  ]), 0.8);
  const halo = add(flat(new THREE.Mesh(new THREE.CircleGeometry(HALO_RADIUS_M, 64), haloMaterial), 0.002), 0);

  // The disc's edge: a short wall from the floor to the top, bright at the floor, fading upwards.
  const wallMaterial = material(verticalTexture(), 0.9);
  const wall = add(new THREE.Mesh(new THREE.CylinderGeometry(DISC_RADIUS_M, DISC_RADIUS_M, DISC_HEIGHT_M, 64, 1, true), wallMaterial), 1);
  wall.position.y = DISC_HEIGHT_M / 2;

  // The disc's top: a translucent fill with a bright rim and a brighter centre.
  const topMaterial = material(radialTexture([
    [0, `rgba(${RIM}, 0.85)`],
    [0.12, `rgba(${RIM}, 0.6)`],
    [0.22, `rgba(${CORE}, 0.32)`],
    [0.72, `rgba(${CORE}, 0.28)`],
    [0.88, `rgba(${RIM}, 0.95)`],
    [0.94, `rgba(${RIM}, 0.75)`],
    [1, `rgba(${RIM}, 0)`],
  ]), 0.95);
  const top = add(flat(new THREE.Mesh(new THREE.CircleGeometry(DISC_RADIUS_M, 64), topMaterial), DISC_HEIGHT_M), 2);

  // Rings that leave the rim and fade as they spread.
  const rings = Array.from({ length: RINGS }, () => {
    const ringMaterial = material(null, 0, 0xffde96);
    const mesh = add(flat(new THREE.Mesh(new THREE.RingGeometry(0.93, 1, 96), ringMaterial), DISC_HEIGHT_M * 0.5), 3);
    return { mesh, material: ringMaterial };
  });

  const still = reducedMotion();

  return {
    object: group,
    setPosition(p) {
      group.visible = !!p;
      if (p) group.position.set(p[0], p[1], p[2]);
    },
    update(timeS) {
      // Breathing: a slow, smooth in and out (0 = out, 1 = in).
      const breath = still ? 0.5 : 0.5 - 0.5 * Math.cos((2 * Math.PI * timeS) / BREATH_S);
      top.scale.setScalar(1 + 0.035 * breath);
      wall.scale.set(1 + 0.035 * breath, 1, 1 + 0.035 * breath);
      topMaterial.opacity = 0.78 + 0.2 * breath;
      haloMaterial.opacity = 0.5 + 0.4 * breath;
      halo.scale.setScalar(0.92 + 0.12 * breath);

      rings.forEach((ring, i) => {
        if (still) {
          ring.mesh.visible = false;
          return;
        }
        const life = (timeS / BREATH_S + i / RINGS) % 1; // 0 at the rim, 1 gone
        const grow = 1 - (1 - life) ** 3; // fast out of the rim, slowing as it spreads
        ring.mesh.visible = true;
        ring.mesh.scale.setScalar(DISC_RADIUS_M * (1 + (RING_REACH - 1) * grow));
        ring.material.opacity = 0.75 * (1 - life) ** 2 * Math.min(1, life * 8);
      });
    },
    dispose() {
      for (const d of disposables) d.dispose();
      group.clear();
    },
  };
}

/** A square texture with a radial gradient from the centre (0) to the edge of the circle (1). */
function radialTexture(stops: [number, string][]): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [at, colour] of stops) gradient.addColorStop(at, colour);
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** The disc wall's texture: bright at the bottom (v = 0), fading out at the top. */
function verticalTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 64;
  const context = canvas.getContext("2d")!;
  const gradient = context.createLinearGradient(0, 64, 0, 0); // canvas y runs down, texture v up
  gradient.addColorStop(0, `rgba(${RIM}, 0.9)`);
  gradient.addColorStop(0.6, `rgba(${CORE}, 0.45)`);
  gradient.addColorStop(1, `rgba(${RIM}, 0.85)`);
  context.fillStyle = gradient;
  context.fillRect(0, 0, 4, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
