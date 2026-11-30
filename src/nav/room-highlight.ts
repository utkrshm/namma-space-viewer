// Outline and tint of the selected room on the floor.

import * as THREE from "three";
import type { NavKit, Room } from "./kit/navkit.js";

const COLOR = 0x4cc3e6;
const LIFT = 0.015; // viewer units above the floor (floor is y = 0)

export class RoomHighlight {
  private readonly group = new THREE.Group();
  private readonly outline: THREE.LineLoop;
  private readonly fill: THREE.Mesh;

  constructor(scene: THREE.Scene) {
    const material = { color: COLOR, transparent: true, depthTest: false, depthWrite: false };
    this.outline = new THREE.LineLoop(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ ...material, opacity: 0.9 }));
    this.fill = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ ...material, opacity: 0.14, side: THREE.DoubleSide }));
    this.outline.renderOrder = 895;
    this.fill.renderOrder = 894;
    this.outline.frustumCulled = false;
    this.fill.frustumCulled = false;
    this.group.add(this.fill, this.outline);
    this.group.visible = false;
    scene.add(this.group);
  }

  show(kit: NavKit, room: Room | null): void {
    this.group.visible = room !== null;
    if (!room) return;

    const points = room.polygon_m.map(([x, y]) => kit.floorToViewer([x, y, 0]));
    const positions = points.flatMap(([x, y, z]) => [x, y + LIFT, z]);
    const triangles = THREE.ShapeUtils.triangulateShape(room.polygon_m.map(([x, y]) => new THREE.Vector2(x, y)), []);

    this.outline.geometry.dispose();
    this.fill.geometry.dispose();
    this.outline.geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    this.fill.geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.Float32BufferAttribute(positions, 3))
      .setIndex(triangles.flat());
  }

  dispose(): void {
    this.group.removeFromParent();
    this.outline.geometry.dispose();
    this.fill.geometry.dispose();
  }
}
