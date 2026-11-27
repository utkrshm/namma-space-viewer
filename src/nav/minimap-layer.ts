// What the route adds to the top-down plan: place markers, the route line, the walked part,
// and the destination pin. Drawn through `Minimap.overlays`.
//
// Frames: the minimap's plan axes are viewer x and z. The kit's `planAffine()` maps a floor
// point (metres) to that plane, so the plan's own scale and orientation need no extra code.

import { ROUTE_COLOUR } from "./route-colour.ts";
import type { PlanProjection } from "../minimap";
import type { NavKit, Poi, Vec2 } from "./kit/navkit.js";
import type { PlanFound } from "./planner";

const ROUTE_COLOR = ROUTE_COLOUR; // shared with the 3D ribbon: src/nav/route-colour.ts
const WALKED_COLOR = "rgba(255, 255, 255, 0.45)";
const POI_COLOR = "rgba(244, 184, 96, 0.95)";
const POI_SELECTED = "#ffffff";
const PIN_COLOR = "#ffc857";

export class MinimapRouteLayer {
  private kit: NavKit | null = null;
  private plan: PlanFound | null = null;
  private selectedId: string | null = null;
  private walkedM = 0;
  private showPlaces = false; // the plan shows no POI dots (only the route and your pointer)

  setKit(kit: NavKit | null): void {
    this.kit = kit;
    this.plan = null;
  }

  setPlan(plan: PlanFound | null): void {
    this.plan = plan;
    this.walkedM = 0;
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
  }

  setProgress(distanceM: number): void {
    this.walkedM = distanceM;
  }

  setPlacesVisible(visible: boolean): void {
    this.showPlaces = visible;
  }

  /** The place whose marker is closest to a plan click, within `radiusM` metres, else null. */
  poiNear(floor: Vec2, radiusM = 0.35): Poi | null {
    if (!this.kit) return null;
    let best: Poi | null = null;
    let bestDistance = radiusM;
    for (const poi of this.kit.pois) {
      if (!poi.standing_point) continue;
      const distance = Math.hypot(poi.centre_m[0] - floor[0], poi.centre_m[1] - floor[1]);
      if (distance < bestDistance) {
        best = poi;
        bestDistance = distance;
      }
    }
    return best;
  }

  draw = (ctx: CanvasRenderingContext2D, project: PlanProjection): void => {
    const kit = this.kit;
    if (!kit) return;
    const at = ([x, y]: Vec2): [number, number] => {
      const p = kit.frames.floorToViewer([x, y, 0]);
      return project(p[0], p[2]);
    };

    if (this.plan) this.drawRoute(ctx, at, this.plan);

    if (this.showPlaces) {
      for (const poi of kit.pois) {
        if (!poi.standing_point) continue;
        const [x, y] = at([poi.centre_m[0], poi.centre_m[1]]);
        const selected = poi.id === this.selectedId;
        ctx.fillStyle = selected ? POI_SELECTED : POI_COLOR;
        ctx.strokeStyle = "#07080a";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(x, y, selected ? 4 : 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    if (this.plan) this.drawPin(ctx, at(this.plan.polyline[this.plan.polyline.length - 1]));
  };

  private drawRoute(ctx: CanvasRenderingContext2D, at: (p: Vec2) => [number, number], plan: PlanFound): void {
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.setLineDash([]);

    // The whole route first, then the walked part over it, so the remaining way stays orange.
    ctx.strokeStyle = "rgba(7, 8, 10, 0.75)";
    ctx.lineWidth = 5;
    trace(ctx, plan.polyline.map(at));
    ctx.stroke();

    ctx.strokeStyle = ROUTE_COLOR;
    ctx.lineWidth = 3;
    trace(ctx, plan.polyline.map(at));
    ctx.stroke();

    if (this.walkedM > 0) {
      ctx.strokeStyle = WALKED_COLOR;
      trace(ctx, upTo(plan.polyline, this.walkedM).map(at));
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawPin(ctx: CanvasRenderingContext2D, [x, y]: [number, number]): void {
    ctx.save();
    ctx.fillStyle = PIN_COLOR;
    ctx.strokeStyle = "#07080a";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#07080a";
    ctx.beginPath();
    ctx.arc(x, y, 1.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

function trace(ctx: CanvasRenderingContext2D, points: [number, number][]): void {
  ctx.beginPath();
  points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
}

/** The first `distanceM` metres of a polyline, ending exactly at that distance. */
export function upTo(polyline: Vec2[], distanceM: number): Vec2[] {
  const out: Vec2[] = [polyline[0]];
  let left = distanceM;
  for (let i = 1; i < polyline.length && left > 0; i++) {
    const [ax, ay] = polyline[i - 1];
    const [bx, by] = polyline[i];
    const length = Math.hypot(bx - ax, by - ay);
    if (length <= left) {
      out.push(polyline[i]);
      left -= length;
    } else {
      out.push([ax + ((bx - ax) * left) / length, ay + ((by - ay) * left) / length]);
      left = 0;
    }
  }
  return out;
}
