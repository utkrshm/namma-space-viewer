// Rooms in the viewer: the dropdown card, the selected room's outline in the 3D view and on the
// plan, doorway markers, and the mesh that stops the camera at walls. `PoiLayer` owns one of
// these and tells it when the bundle or the edits change; data logic is in model.ts.

import * as THREE from "three";
import type { Boundary } from "../walkable";
import type { NavBundle, NavKit } from "../nav/kit/navkit.js";
import { loadMeshTriangles, makeCollider } from "./mesh.ts";
import { FloorHeights } from "../floor-height.ts";
import { localFloorSetup } from "../nav/clear-planner.ts";
import {
  doorwayLabel,
  doorwayMarkerPosition,
  doorwaysOf,
  viewerFromFloorOf,
  type BundleRoom,
  type BundleWithRooms,
  type RoomNames,
} from "./model.ts";
import { RoomsPanel } from "./panel.ts";
import "./rooms.css";

const COLOUR = { room: "#6ee7d8", door: "#f4b860" };
/** The scene's combined navigation collider, next to its other assets (docs/ASSETS.md). */
const COMBINED_COLLIDER = "collider.glb";
/** Height of the doorway label on screen, as a share of the distance to it. */
const LABEL_SIZE = 0.045;

export interface RoomsHost {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** The right-hand column the card is added to. */
  column: HTMLElement;
  /** Names the user gave the rooms (ids to names). */
  names(): RoomNames;
  rename(id: string, name: string): void;
  /** The room was selected: move the camera to it. */
  flyTo(id: string): void;
  /** Mesh collision is ready (or gone): free fly should use it. */
  setBoundary(boundary: Boundary | null): void;
}

export class RoomsLayer {
  private readonly panel: RoomsPanel;
  private readonly group = new THREE.Group();
  private kit: NavKit | null = null;
  private baseUrl = "";
  private selected: string | null = null;
  private labels: THREE.Sprite[] = [];
  private loadToken = 0;

  constructor(private readonly host: RoomsHost) {
    this.panel = new RoomsPanel({
      onSelect: (id) => this.select(id, true),
      onRename: (id, name) => host.rename(id, name),
    });
    host.column.append(this.panel.root);
    host.scene.add(this.group);
  }

  get selectedId(): string | null {
    return this.selected;
  }

  /** A new scene: forget the old one and load the mesh if the bundle has one. */
  setScene(bundle: NavBundle, kit: NavKit, baseUrl: string): void {
    this.clear();
    this.baseUrl = baseUrl;
    this.kit = kit;
    void this.loadMesh(bundle, kit, baseUrl, this.loadToken);
  }

  clear(): void {
    this.loadToken++;
    this.selected = null;
    this.kit = null;
    this.empty();
    this.panel.show(false);
    this.colliderUrl = null;
    this.host.setBoundary(null);
  }

  /** The merged kit changed (a rename, an edit): redraw everything that shows names. */
  refresh(kit: NavKit): void {
    this.kit = kit;
    if (this.selected && !kit.rooms.some((r) => r.id === this.selected)) this.selected = null;
    this.render();
  }

  /** Select a room by id (null = none): outline, dropdown, and optionally the camera. */
  select(id: string | null, fly: boolean): void {
    this.selected = id;
    this.render();
    if (id && fly) this.host.flyTo(id);
  }

  /** The doorway labels (sprites at doorway centres), e.g. to hide those behind a wall. */
  get labelSprites(): readonly THREE.Sprite[] {
    return this.labels;
  }

  /** Show or hide the room outline and the doorway labels (the L key). */
  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  /** Once per frame: keep the doorway labels the same size on screen. */
  update(): void {
    const camera = this.host.camera;
    for (const sprite of this.labels) {
      const size = camera.position.distanceTo(sprite.position) * LABEL_SIZE;
      const aspect = (sprite.userData.aspect as number) ?? 4;
      sprite.scale.set(size * aspect, size, 1);
    }
  }

  /** Plan overlay: the selected room's outline. `toCanvas` maps viewer x, z to canvas pixels. */
  drawPlan(ctx: CanvasRenderingContext2D, toCanvas: (x: number, z: number) => [number, number]): void {
    const kit = this.kit;
    const room = kit?.rooms.find((r) => r.id === this.selected);
    if (!kit || !room) return;

    ctx.beginPath();
    room.polygon_m.forEach(([fx, fy], i) => {
      const [vx, , vz] = kit.floorToViewer([fx, fy, 0]);
      const [x, y] = toCanvas(vx, vz);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = "rgba(110, 231, 216, 0.16)";
    ctx.strokeStyle = COLOUR.room;
    ctx.lineWidth = 2;
    ctx.fill();
    ctx.stroke();

    for (const door of doorwaysOf(this.bundleOf(kit))) {
      const [vx, , vz] = kit.floorToViewer([door.centre_m[0], door.centre_m[1], 0]);
      const [x, y] = toCanvas(vx, vz);
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
      ctx.fillStyle = COLOUR.door;
      ctx.strokeStyle = "#07080a";
      ctx.lineWidth = 1.2;
      ctx.fill();
      ctx.stroke();
    }
  }

  // ── Drawing ─────────────────────────────────────────────────────────

  private bundleOf(kit: NavKit): BundleWithRooms {
    return kit.bundle as BundleWithRooms;
  }

  private render(): void {
    const kit = this.kit;
    if (!kit) return;
    this.empty();

    const rooms = kit.rooms as BundleRoom[];
    this.panel.show(rooms.length > 0);
    this.panel.render(rooms, this.host.names(), this.selected, this.baseUrl);

    const room = rooms.find((r) => r.id === this.selected);
    if (room) this.group.add(this.outline(kit, room));
    for (const door of doorwaysOf(this.bundleOf(kit))) this.group.add(this.doorwayMarker(kit, door));
  }

  private empty(): void {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      child.traverse((node) => {
        const object = node as THREE.Mesh | THREE.Line | THREE.Sprite;
        (object as THREE.Mesh).geometry?.dispose();
        const material = (object as THREE.Mesh).material as THREE.Material | undefined;
        (material as THREE.SpriteMaterial | undefined)?.map?.dispose();
        material?.dispose();
      });
    }
    this.labels = [];
  }

  /** The room's floor outline and a faint floor fill, in viewer space. */
  private outline(kit: NavKit, room: BundleRoom): THREE.Object3D {
    const lift = 0.03 * kit.viewerUnitsPerMetre;
    const points = room.polygon_m.map(([x, y]) => {
      const [vx, vy, vz] = kit.floorToViewer([x, y, 0]);
      return new THREE.Vector3(vx, vy + lift, vz);
    });
    const group = new THREE.Group();

    const line = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(points),
      new THREE.LineBasicMaterial({ color: COLOUR.room, depthTest: false, transparent: true }),
    );
    line.renderOrder = 10;
    group.add(line);

    const flat = points.map((p) => new THREE.Vector2(p.x, p.z));
    const triangles = THREE.ShapeUtils.triangulateShape(flat, []);
    const positions: number[] = [];
    for (const [a, b, c] of triangles) for (const i of [a, b, c]) positions.push(points[i].x, points[i].y, points[i].z);
    const fill = new THREE.BufferGeometry();
    fill.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    const mesh = new THREE.Mesh(
      fill,
      new THREE.MeshBasicMaterial({ color: COLOUR.room, opacity: 0.16, transparent: true, depthTest: false, side: THREE.DoubleSide }),
    );
    mesh.renderOrder = 9;
    group.add(mesh);
    return group;
  }

  /** A pill with "Room A <-> Room B" at the doorway centre, drawn over the splat. */
  private doorwayMarker(kit: NavKit, door: ReturnType<typeof doorwaysOf>[number]): THREE.Sprite {
    const text = doorwayLabel(door, kit.rooms);
    const dpr = 2;
    const font = 12 * dpr;
    const pad = 6 * dpr;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d")!;
    context.font = `600 ${font}px system-ui, sans-serif`;
    const width = Math.ceil(context.measureText(text).width) + 2 * pad + 14 * dpr;
    const height = font + 2 * pad;
    canvas.width = width;
    canvas.height = height;

    context.font = `600 ${font}px system-ui, sans-serif`;
    context.fillStyle = "rgba(14,18,22,0.8)";
    context.beginPath();
    context.roundRect(0, 0, width, height, height / 2);
    context.fill();
    context.fillStyle = COLOUR.door;
    context.fillRect(pad, pad, 4 * dpr, height - 2 * pad); // a door
    context.fillStyle = "#ffffff";
    context.textBaseline = "middle";
    context.fillText(text, pad + 12 * dpr, height / 2 + dpr);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, transparent: true }));
    sprite.position.fromArray(doorwayMarkerPosition(kit, door));
    sprite.renderOrder = 11;
    sprite.userData = { aspect: width / height, doorway: door.id };
    this.labels.push(sprite);
    return sprite;
  }

  // ── Collision mesh ──────────────────────────────────────────────────

  /**
   * The navigation collider: the scene's combined collider `collider.glb` (our mesh with Aholo's
   * voxels, tools/collider.py, docs/ASSETS.md) when the scene has one, else the bundle's mesh.
   * `?collider=mesh` in the page URL uses the mesh only. Both the free-fly collision and the
   * route grid (director.setMesh, through setBoundary) take it. When the bundle has local floor
   * heights (`grid.floor`, tiered scenes), the collider's heights follow them (src/floor-height.ts)
   * and its body stands on the walking floor read from the mesh (clear-planner.ts localFloorSetup).
   */
  private async loadMesh(bundle: NavBundle, kit: NavKit, baseUrl: string, token: number): Promise<void> {
    const mesh = (bundle as BundleWithRooms).mesh;
    const meshOnly = new URLSearchParams(location.search).get("collider") === "mesh";
    const urls = [...(meshOnly ? [] : [COMBINED_COLLIDER]), ...(mesh ? [mesh.url] : [])];
    const floor = FloorHeights.fromGrid(bundle.grid, kit.frames);
    for (const url of urls) {
      try {
        const viewerFromFloor = viewerFromFloorOf(kit);
        const all = await loadMeshTriangles(baseUrl + url, viewerFromFloor);
        if (token !== this.loadToken) return;
        // Local floors: heights from the smoothed floor, the body from the walking floor read from this mesh.
        const collider = Object.assign(makeCollider(all, { viewerFromFloor, ...localFloorSetup(kit, all) }), { allTriangles: all });
        if (token !== this.loadToken) return;
        console.info(`navigation collider: ${url} (${collider.triangles.length / 9} triangles${floor ? ", local floors" : ""})`);
        this.colliderUrl = url;
        this.host.setBoundary(collider);
        return;
      } catch (error) {
        if (url !== COMBINED_COLLIDER) console.warn("collision mesh unavailable; free fly keeps the building outline", error);
      }
    }
  }

  /** File the navigation collider came from (for the browser checks), or null. */
  colliderUrl: string | null = null;
}
