// Hides labels that a wall, a door or furniture stands in front of.
//
// The splat is drawn in its own canvas and leaves no depth behind, so labels (POI tags and the
// doorway pills) are drawn on top of everything and the tags of the next room show through its
// wall. Here a sight line from the camera to each label is tested against the scene mesh
// (SightIndex, src/nav/sight.ts, floor frame in metres). Only a small endpoint tolerance is
// allowed, so a wall close to the label still counts. Without geometry, don't draw x-ray labels.

import * as THREE from "three";
import type { NavKit } from "../nav/kit/navkit.js";
import { SightIndex, type Vec3 } from "../nav/sight.ts";

const END_TOLERANCE_M = 0.02;
const NOT_TARGET = () => false;

export interface OccludedLabel {
  sprite: THREE.Object3D;
  /**
   * True when another update sets `sprite.visible` every frame (the POI markers): occlusion then
   * only hides. False when nothing else does (the doorway pills): occlusion sets it both ways.
   */
  resetEachFrame: boolean;
}

export class LabelOcclusion {
  private triangles: Float32Array | null = null;
  private index: SightIndex | null = null;
  private indexKit: NavKit | null = null;
  private readonly position = new THREE.Vector3();

  /** The scene mesh, viewer-space triangles (nine numbers each). */
  setTriangles(triangles: Float32Array | null): void {
    this.triangles = triangles;
    this.index = null;
    this.indexKit = null;
  }

  /** Call once per frame after the labels' own update. */
  apply(kit: NavKit | null, camera: THREE.Camera, labels: OccludedLabel[]): void {
    if (!labels.length) return;
    const index = kit ? this.indexFor(kit) : null;
    const eye = kit?.viewerToFloor(camera.position.toArray()) as Vec3 | undefined;
    for (const { sprite, resetEachFrame } of labels) {
      if (resetEachFrame && !sprite.visible) continue;
      const at = kit?.viewerToFloor(sprite.getWorldPosition(this.position).toArray()) as Vec3 | undefined;
      sprite.visible = !!(index && eye && at && !index.firstBlocker(eye, at, NOT_TARGET, END_TOLERANCE_M));
    }
  }

  /** The sight-line index of the mesh in the kit's floor frame, built once per kit. */
  private indexFor(kit: NavKit): SightIndex | null {
    if (this.index && this.indexKit === kit) return this.index;
    const triangles = this.triangles;
    if (!triangles || triangles.length < 9) return null;

    const positions = new Float32Array(triangles.length);
    for (let i = 0; i + 2 < triangles.length; i += 3) {
      const f = kit.viewerToFloor([triangles[i], triangles[i + 1], triangles[i + 2]]);
      positions[i] = f[0];
      positions[i + 1] = f[1];
      positions[i + 2] = f[2];
    }
    const indices = new Uint32Array(triangles.length / 3);
    for (let i = 0; i < indices.length; i++) indices[i] = i;

    this.index = new SightIndex({ positions, indices });
    this.indexKit = kit;
    return this.index;
  }
}
