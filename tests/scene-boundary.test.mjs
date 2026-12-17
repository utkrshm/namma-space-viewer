import assert from "node:assert/strict";
import test from "node:test";
import { PerspectiveCamera, Sprite, Vector3 } from "three";
import { sceneBoundary } from "../src/scene-boundary.ts";
import { WalkableArea, isGrounded } from "../src/walkable.ts";
import { MeshCollider } from "../src/rooms/collision.ts";
import { LabelOcclusion } from "../src/poi/occlusion.ts";

const bounds = { min: [-1, -1, -1], max: [4, 4, 3] };
const outline = new WalkableArea({ width: 3, height: 2, x: [0, 3], z: [0, 2], y: [0.2, 2] }, new Uint8Array([1, 1, 0, 1, 1, 0]));
const wall = new Float32Array([1, 0, 0, 1, 3, 0, 1, 3, 1, 1, 0, 0, 1, 3, 1, 1, 0, 1]);

test("the combined boundary stops at both mesh walls and open ends of the splat", () => {
  const mesh = new MeshCollider(wall, { radius: 0.15, minY: 0.2, maxY: 2, floorY: 0, bodyBottom: 0.1, bodyTop: 0.3 });
  const area = sceneBoundary(outline, mesh, bounds);
  assert.ok(isGrounded(area));

  const position = new Vector3(0.5, 1, 0.5);
  area.move(position, new Vector3(2.8, 1, 0.5));
  assert.ok(position.x < 1, "the wall stops movement inside the outline");

  position.set(0.5, 1, 1.5);
  area.move(position, new Vector3(5, 1, 1.5));
  assert.ok(position.x > 1.5 && position.x < 2, "past the mesh wall's end, the outline still stops movement");
  assert.equal(position.y, 1);
});

test("the splat bounds contain movement when the outline and mesh are unavailable", () => {
  const area = sceneBoundary(null, null, bounds);
  const position = new Vector3(0, 1, 0);
  area.move(position, new Vector3(10, 1, 2));
  assert.deepEqual(position.toArray(), [4, 1, 2]);
});

test("labels behind even a nearby wall are hidden and reappear from the other side", () => {
  const occlusion = new LabelOcclusion();
  const kit = { viewerToFloor: ([x, y, z]) => [x, z, y] };
  const camera = new PerspectiveCamera();
  camera.position.set(0, 1, 0.5);
  const sprite = new Sprite();
  sprite.position.set(1.05, 1, 0.5);
  const labels = [{ sprite, resetEachFrame: false }];

  occlusion.apply(kit, camera, labels);
  assert.equal(sprite.visible, false, "labels require geometry to test visibility");
  occlusion.setTriangles(wall);
  occlusion.apply(kit, camera, labels);
  assert.equal(sprite.visible, false, "5 cm behind the wall still counts as occluded");
  camera.position.x = 2;
  occlusion.apply(kit, camera, labels);
  assert.equal(sprite.visible, true);
});
