// The capture camera's path over video time, for "Follow capture" mode and the minimap.

import * as THREE from "three";
import type { CapturePose } from "./assets";

/** Gaps longer than this (seconds) are not interpolated across; the nearest pose is held. */
const MAX_INTERPOLATION_GAP = 1.5;

export interface TrackSample {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  fov: number;
  aspect: number;
  /** Index of the pose nearest in time. */
  nearest: number;
  /** Seconds from `t` to the nearest pose. */
  distance: number;
}

export class CaptureTrack {
  private readonly times: Float64Array;
  private readonly positions: THREE.Vector3[];
  private readonly quaternions: THREE.Quaternion[];

  constructor(readonly poses: CapturePose[]) {
    this.times = Float64Array.from(poses, (p) => p.t);
    this.positions = poses.map((p) => new THREE.Vector3(...p.p));
    this.quaternions = poses.map((p) => new THREE.Quaternion(...p.q));
  }

  /** Camera at video time `t` (seconds), interpolated between the two surrounding poses. */
  sample(t: number): TrackSample {
    const next = this.firstAtOrAfter(t);
    const last = this.poses.length - 1;

    if (next === 0 || next > last) {
      const index = next === 0 ? 0 : last;
      return this.at(index, Math.abs(t - this.times[index]));
    }

    const before = next - 1;
    const span = this.times[next] - this.times[before];
    const fromBefore = t - this.times[before];
    const nearest = fromBefore <= span / 2 ? before : next;
    const distance = Math.min(fromBefore, this.times[next] - t);
    if (span > MAX_INTERPOLATION_GAP) {
      return this.at(nearest, distance);
    }

    const alpha = span > 0 ? fromBefore / span : 0;
    const a = this.poses[before];
    const b = this.poses[next];
    return {
      position: this.positions[before].clone().lerp(this.positions[next], alpha),
      quaternion: this.quaternions[before].clone().slerp(this.quaternions[next], alpha),
      fov: a.fov + (b.fov - a.fov) * alpha,
      aspect: a.aspect + (b.aspect - a.aspect) * alpha,
      nearest,
      distance,
    };
  }

  private at(index: number, distance: number): TrackSample {
    const pose = this.poses[index];
    return {
      position: this.positions[index].clone(),
      quaternion: this.quaternions[index].clone(),
      fov: pose.fov,
      aspect: pose.aspect,
      nearest: index,
      distance,
    };
  }

  private firstAtOrAfter(t: number): number {
    let lo = 0;
    let hi = this.times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
