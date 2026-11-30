// Hides labels that a wall, a door or furniture stands in front of.
//
// The splat is drawn in its own canvas and leaves no depth behind, so labels (POI tags and the
// doorway pills) are drawn on top of everything and the tags of the next room show through its
// wall. Here a sight line from the camera to each label is tested against the scene mesh
// (SightIndex, src/nav/sight.ts, floor frame in metres): a label is hidden while a triangle lies on
// that line, except within `toleranceM` of the label (the labelled object's own surfaces) and of
// the camera. A few labels are tested per frame, in turn, so the cost stays small.

import * as THREE from "three";
import type { NavKit } from "../nav/kit/navkit.js";
import { SightIndex, type Vec3 } from "../nav/sight.ts";

/** Sight lines tested per frame (the labels take turns). */
const CHECKS_PER_FRAME = 16;
const NOT_TARGET = () => false;

export interface OccludedLabel {
  sprite: THREE.Object3D;
  /** Hits this close to the label (m) do not hide it: the labelled object's own surfaces. */
  toleranceM: number;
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
  private cursor = 0;
  private readonly position = new THREE.Vector3();

  /** The scene mesh, viewer-space triangles (nine numbers each); null shows every label. */
  setTriangles(triangles: Float32Array | null): void {
    this.triangles = triangles;
    this.index = null;
    this.indexKit = null;
  }

  /** Call once per frame after the labels' own update. */
  apply(kit: NavKit | null, camera: THREE.Camera, labels: OccludedLabel[]): void {
    const index = kit ? this.indexFor(kit) : null;
    if (!kit || !index || labels.length === 0) {
      for (const label of labels) if (!label.resetEachFrame) label.sprite.visible = true;
      return;
    }

    const eye = kit.viewerToFloor(camera.position.toArray()) as Vec3;
    const count = Math.min(labels.length, CHECKS_PER_FRAME);
    for (let k = 0; k < count; k++) {
      const label = labels[(this.cursor + k) % labels.length];
      const at = kit.viewerToFloor(label.sprite.getWorldPosition(this.position).toArray()) as Vec3;
      label.sprite.userData.occluded = index.firstBlocker(eye, at, NOT_TARGET, label.toleranceM) !== null;
    }
    this.cursor = (this.cursor + count) % labels.length;

    for (const label of labels) {
      const occluded = label.sprite.userData.occluded === true;
      if (label.resetEachFrame) {
        if (occluded) label.sprite.visible = false;
      } else {
        label.sprite.visible = !occluded;
      }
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
