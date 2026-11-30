// POI markers: small HTML labels projected over the 3D view.
//
// They are DOM elements, not sprites in the scene, so a click on a marker never reaches the
// canvas (it does not capture the mouse) and the text stays sharp. Labels are decluttered
// every frame: only the nearest ones of the camera's own room get a text label, in order of
// priority and without overlapping; the others are small dots that fade with distance.
// While the mouse is captured (pointer lock), the marker nearest the screen centre is the
// hovered one, so a crosshair click selects it.

import * as THREE from "three";
import { el } from "./dom";
import type { NavKit, Poi } from "./kit/navkit.js";

const LABEL_RANGE = 8; // viewer units (camera heights, ~12 m): labels beyond this become dots
const DOT_RANGE = 16; // dots beyond this are hidden
const MAX_LABELS = 12;
const LABEL_HEIGHT = 24; // px
const LABEL_GAP = 4; // px between labels
const CENTRE_RADIUS = 48; // px: crosshair reach for the hover while the mouse is captured
const MARKER_LIFT_M = 0.25; // above the top of the object

interface Marker {
  poi: Poi;
  node: HTMLButtonElement;
  position: THREE.Vector3;
  width: number;
  state: "hidden" | "dot" | "label";
}

export interface MarkerHooks {
  onSelect(poi: Poi): void;
}

export class PoiMarkers {
  private markers: Marker[] = [];
  private selectedId: string | null = null;
  private hoverId: string | null = null;
  private pointerHoverId: string | null = null;
  private focusIds: Set<string> | null = null;
  private roomId: string | null = null;
  private readonly projected = new THREE.Vector3();

  constructor(
    private readonly layer: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly hooks: MarkerHooks,
  ) {}

  /** Replace all markers (a new scene or new edits). */
  setKit(kit: NavKit | null): void {
    for (const marker of this.markers) marker.node.remove();
    this.markers = [];
    if (!kit) return;

    for (const poi of kit.pois) {
      const centre = poi.box.centre_m ?? poi.centre_m;
      const top = centre[2] + (poi.box.size_m?.[2] ?? 0) / 2 + MARKER_LIFT_M;
      const [x, y, z] = kit.floorToViewer([poi.centre_m[0], poi.centre_m[1], top]);

      const node = el(
        "button",
        {
          class: `poi-marker ${poi.kind === "manual" ? "manual" : ""}`,
          attrs: { type: "button", "aria-label": poi.label },
          on: {
            pointerenter: () => this.setPointerHover(poi.id),
            pointerleave: () => this.setPointerHover(null),
            click: (event) => {
              event.stopPropagation();
              this.hooks.onSelect(poi);
            },
          },
        },
        el("i", { class: "poi-dot" }),
        el("span", { class: "poi-name", text: poi.label }),
      );
      node.hidden = true;
      this.layer.append(node);
      // Text width is estimated (12 px semibold) so the layout needs no DOM measuring.
      const width = Math.round(poi.label.length * 6.8) + 44;
      this.markers.push({ poi, node, position: new THREE.Vector3(x, y, z), width, state: "hidden" });
    }
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
  }

  /** Give these POIs priority (the hits of a search); null for none. */
  setFocus(ids: string[] | null): void {
    this.focusIds = ids ? new Set(ids) : null;
  }

  /** The room the camera is in: POIs of other rooms are only dots. */
  setCameraRoom(roomId: string | null): void {
    this.roomId = roomId;
  }

  /** The POI under the pointer, or the one at the screen centre while the mouse is captured. */
  get hovered(): Poi | null {
    return this.markers.find((m) => m.poi.id === this.hoverId)?.poi ?? null;
  }

  private setPointerHover(id: string | null): void {
    this.pointerHoverId = id;
  }

  /** Once per frame, after the camera has moved. */
  update(camera: THREE.PerspectiveCamera): void {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (width === 0 || height === 0) return;

    const locked = document.pointerLockElement === this.canvas;
    const candidates: { marker: Marker; x: number; y: number; distance: number; priority: number }[] = [];

    for (const marker of this.markers) {
      this.projected.copy(marker.position).project(camera);
      const distance = marker.position.distanceTo(camera.position);
      const x = (this.projected.x * 0.5 + 0.5) * width;
      const y = (-this.projected.y * 0.5 + 0.5) * height;
      const visible =
        this.projected.z > -1 && this.projected.z < 1 && x > -20 && x < width + 20 && y > 20 && y < height + 20;
      const { id } = marker.poi;
      const chosen = id === this.selectedId || this.focusIds?.has(id);
      if (!visible || (distance > DOT_RANGE && !chosen)) {
        this.show(marker, "hidden", 0, 0, 0);
        continue;
      }
      const sameRoom = !this.roomId || marker.poi.room === this.roomId;
      let priority = -distance - (sameRoom ? 0 : 6);
      if (id === this.selectedId) priority += 1e6;
      else if (this.focusIds?.has(id)) priority += 1e5;
      candidates.push({ marker, x, y, distance, priority });
    }

    // The hovered marker: the pointer's, or the one nearest the crosshair while captured.
    let hover = locked ? null : this.pointerHoverId;
    if (locked) {
      let best = CENTRE_RADIUS;
      for (const { marker, x, y } of candidates) {
        const d = Math.hypot(x - width / 2, y - height / 2);
        if (d < best) {
          best = d;
          hover = marker.poi.id;
        }
      }
    }
    this.hoverId = hover;

    candidates.sort((a, b) => b.priority - a.priority);
    const placed: { left: number; top: number; right: number; bottom: number }[] = [];
    let labels = 0;
    for (const { marker, x, y, distance } of candidates) {
      const { id } = marker.poi;
      const strong = id === this.selectedId || id === this.hoverId || this.focusIds?.has(id);
      const sameRoom = !this.roomId || marker.poi.room === this.roomId;
      const near = distance <= LABEL_RANGE && (sameRoom || strong);
      const fade = strong ? 1 : THREE.MathUtils.clamp(1.15 - distance / DOT_RANGE, 0.35, 1);

      const box = { left: x - marker.width / 2, top: y - LABEL_HEIGHT, right: x + marker.width / 2, bottom: y };
      const free = !placed.some(
        (p) => box.left < p.right + LABEL_GAP && box.right > p.left - LABEL_GAP && box.top < p.bottom + LABEL_GAP && box.bottom > p.top - LABEL_GAP,
      );
      if ((strong || (near && free && labels < MAX_LABELS))) {
        placed.push(box);
        labels += 1;
        this.show(marker, "label", x, y, fade);
      } else {
        this.show(marker, "dot", x, y, fade * 0.8);
      }
    }
  }

  private show(marker: Marker, state: Marker["state"], x: number, y: number, opacity: number): void {
    const { node } = marker;
    const { id } = marker.poi;
    if (state === "hidden") {
      if (marker.state !== "hidden") node.hidden = true;
      marker.state = "hidden";
      return;
    }
    if (marker.state === "hidden") node.hidden = false;
    if (marker.state !== state) {
      node.classList.toggle("label", state === "label");
      marker.state = state;
    }
    node.classList.toggle("selected", id === this.selectedId);
    node.classList.toggle("hover", id === this.hoverId);
    node.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    node.style.opacity = opacity.toFixed(2);
    node.style.zIndex = id === this.selectedId || id === this.hoverId ? "2" : "1";
  }
}
