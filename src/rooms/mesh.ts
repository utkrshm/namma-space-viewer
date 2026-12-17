// Load the scene's GLB mesh as collision triangles in viewer space.
//
// The GLB is in the floor frame: metres, z up, floor z = 0 (not glTF's y-up). The bundle's
// `transforms.viewer_from_floor` (row-major 4x4) maps it into the splat's viewer space.

import { BODY_RADIUS_M } from "../body.ts";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshCollider } from "./collision.ts";

/**
 * Triangles of every mesh in `root`, with `viewerFromFloor` applied: x, y, z per vertex.
 *
 * The output is sized from the index counts first and filled in place: a plain JS array stops at
 * 2^27 numbers in V8 (about 15M triangles), which a large scene's collider passes (SJT: 16.1M).
 */
export function trianglesFromObject(root: THREE.Object3D, viewerFromFloor: number[]): Float32Array {
  const matrix = new THREE.Matrix4().fromArray(viewerFromFloor).transpose(); // row-major -> column-major
  root.updateMatrixWorld(true);
  const meshes: THREE.Mesh[] = [];
  root.traverse((node) => {
    if ((node as THREE.Mesh).isMesh) meshes.push(node as THREE.Mesh);
  });

  let total = 0;
  for (const mesh of meshes) {
    const index = mesh.geometry.getIndex();
    total += index ? index.count : mesh.geometry.getAttribute("position").count;
  }
  const out = new Float32Array(total * 3);

  const v = new THREE.Vector3();
  let o = 0;
  for (const mesh of meshes) {
    const position = mesh.geometry.getAttribute("position");
    const index = mesh.geometry.getIndex();
    // The GLB's own node transform is applied first (it is the identity for spacegen's export).
    const full = matrix.clone().multiply(mesh.matrixWorld);
    const count = index ? index.count : position.count;
    for (let i = 0; i < count; i++) {
      v.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(full);
      out[o++] = v.x;
      out[o++] = v.y;
      out[o++] = v.z;
    }
  }
  return out;
}

/** Viewer units per metre of the floor frame (length of the matrix's first column). */
export function viewerUnitsPerMetre(viewerFromFloor: number[]): number {
  const [m0, , , , m4, , , , m8] = viewerFromFloor;
  return Math.hypot(m0, m4, m8);
}

export interface MeshColliderSetup {
  viewerFromFloor: number[];
  /** Body radius, metres (default BODY_RADIUS_M, src/body.ts). */
  radiusM?: number;
  /** Camera height range above the floor, metres. */
  minHeightM?: number;
  maxHeightM?: number;
  /** Body: a vertical capsule from this far above the floor (0.10) to this far above the camera (0.30), metres. */
  bodyBottomM?: number;
  bodyTopM?: number;
  /** Margins to the mesh floor under and ceiling over the camera, metres (0.5 and 0.15). */
  floorMarginM?: number;
  ceilingMarginM?: number;
  /** Down-facing surfaces wholly this high above the floor are ceilings (only limit the height), metres (2.0). */
  ceilingAboveM?: number;
  /**
   * Viewer y of the floor under viewer (x, z) for floors that are not one plane (src/floor-height.ts);
   * every height above is then measured from it. Default: the floor plane.
   */
  floorAt?: (x: number, z: number) => number;
  /** Viewer y of the floor the body stands on (collision.ts `bodyFloorAt`). Default: `floorAt`. */
  bodyFloorAt?: (x: number, z: number) => number;
}

/** A collider over `triangles` (viewer space), with the height limits placed from the floor plane. */
export function makeCollider(triangles: Float32Array, setup: MeshColliderSetup): MeshCollider {
  const m = setup.viewerFromFloor;
  const unit = viewerUnitsPerMetre(m);
  const floorY = m[7]; // viewer y of floor point (0, 0, 0): row 1, column 3
  return new MeshCollider(triangles, {
    radius: (setup.radiusM ?? BODY_RADIUS_M) * unit,
    minY: floorY + (setup.minHeightM ?? 0.3) * unit,
    maxY: floorY + (setup.maxHeightM ?? 2.4) * unit,
    floorY,
    bodyBottom: (setup.bodyBottomM ?? 0.1) * unit,
    bodyTop: (setup.bodyTopM ?? 0.3) * unit,
    unitsPerMetre: unit,
    cellSize: 0.2 * unit,
    floorMargin: (setup.floorMarginM ?? 0.5) * unit,
    ceilingMargin: (setup.ceilingMarginM ?? 0.15) * unit,
    ceilingAbove: (setup.ceilingAboveM ?? 2.0) * unit,
    floorAt: setup.floorAt,
    bodyFloorAt: setup.bodyFloorAt,
  });
}

/**
 * Fetch and parse a GLB, then build the collider. `allTriangles` keeps every triangle (viewer
 * space), floor included, which the collider itself drops; the Aholo path picks points on them.
 */
export async function loadMeshCollider(url: string, setup: MeshColliderSetup): Promise<MeshCollider & { allTriangles: Float32Array }> {
  const all = await loadMeshTriangles(url, setup.viewerFromFloor);
  return Object.assign(makeCollider(all, setup), { allTriangles: all });
}

/** Fetch and parse a GLB: every triangle in viewer space (see trianglesFromObject). */
export async function loadMeshTriangles(url: string, viewerFromFloor: number[]): Promise<Float32Array> {
  const gltf = await new GLTFLoader().loadAsync(url);
  return trianglesFromObject(gltf.scene, viewerFromFloor);
}
