// POIs, room names and the active route on the plan. Clicking a POI dot selects it.

import type { MinimapLayer } from "../minimap";
import type { NavKit, NavRouteFound, Poi, Room } from "./kit/navkit.js";

const DOT_COLOR = "#4cc3e6";
const MANUAL_COLOR = "#b388ff";
const ROUTE_COLOR = "#ff7a45";
const SELECTED_COLOR = "#ffc857";
const PICK_RADIUS_PX = 9;

type Project = (x: number, z: number) => [number, number];

export class NavMinimapLayer implements MinimapLayer {
  route: NavRouteFound | null = null;
  selectedId: string | null = null;
  private pois: { poi: Poi; x: number; z: number }[] = [];
  private rooms: { room: Room; x: number; z: number }[] = [];

  constructor(
    kit: NavKit,
    private readonly onPick: (poi: Poi) => void,
  ) {
    for (const poi of kit.pois) {
      if (!poi.standing_point) continue;
      const [x, , z] = kit.floorToViewer([poi.centre_m[0], poi.centre_m[1], 0]);
      this.pois.push({ poi, x, z });
    }
    for (const room of kit.rooms) {
      const [x, , z] = kit.floorToViewer([room.centre_m[0], room.centre_m[1], 0]);
      this.rooms.push({ room, x, z });
    }
  }

  draw(ctx: CanvasRenderingContext2D, project: Project): void {
    ctx.save();
    ctx.font = "600 9.5px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    for (const { room, x, z } of this.rooms) {
      const [px, py] = project(x, z);
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(7, 8, 10, 0.85)";
      ctx.strokeText(room.label, px, py);
      ctx.fillStyle = "rgba(233, 235, 238, 0.78)";
      ctx.fillText(room.label, px, py);
    }

    if (this.route) {
      ctx.beginPath();
      this.route.polylineViewer.forEach(([x, , z], i) => {
        const [px, py] = project(x, z);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.strokeStyle = "rgba(7, 8, 10, 0.8)";
      ctx.lineWidth = 5;
      ctx.stroke();
      ctx.strokeStyle = ROUTE_COLOR;
      ctx.lineWidth = 2.5;
      ctx.stroke();

      const [x, , z] = this.route.polylineViewer[this.route.polylineViewer.length - 1];
      const [px, py] = project(x, z);
      ctx.beginPath();
      ctx.arc(px, py, 7, 0, Math.PI * 2);
      ctx.strokeStyle = SELECTED_COLOR;
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    for (const { poi, x, z } of this.pois) {
      const [px, py] = project(x, z);
      const selected = poi.id === this.selectedId;
      ctx.beginPath();
      ctx.arc(px, py, selected ? 5 : 3, 0, Math.PI * 2);
      ctx.fillStyle = selected ? SELECTED_COLOR : poi.kind === "manual" ? MANUAL_COLOR : DOT_COLOR;
      ctx.strokeStyle = "#07080a";
      ctx.lineWidth = 1.2;
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  press(px: number, py: number, project: Project): boolean {
    let best: Poi | null = null;
    let bestDistance = PICK_RADIUS_PX;
    for (const { poi, x, z } of this.pois) {
      const [cx, cy] = project(x, z);
      const distance = Math.hypot(cx - px, cy - py);
      if (distance < bestDistance) {
        best = poi;
        bestDistance = distance;
      }
    }
    if (best) this.onPick(best);
    return best !== null;
  }
}
