import type { NavKit } from "./nav/kit/navkit.js";
import type { Boundary } from "./walkable";

/** Start at the walkable cell nearest the grid's centroid, or the allowed point nearest the splat centre. */
export function mapMiddle(kit: NavKit | null, bounds: { min: number[]; max: number[] }, area: Boundary | null): { x: number; z: number } {
  if (kit) {
    const grid = kit.grid;
    let sx = 0, sy = 0, count = 0;
    for (let iy = 0; iy < grid.ny; iy++) {
      for (let ix = 0; ix < grid.nx; ix++) {
        if (!grid.walk[iy * grid.nx + ix]) continue;
        sx += ix + 0.5;
        sy += iy + 0.5;
        count++;
      }
    }
    if (count) {
      const centre: [number, number] = [grid.origin_xy[0] + sx / count * grid.cell, grid.origin_xy[1] + sy / count * grid.cell];
      const near = kit.nearestWalkable(centre, (grid.nx + grid.ny) * grid.cell)!;
      const [x, , z] = kit.floorToViewer([near.xy[0], near.xy[1], 0]);
      return area?.nearest(x, z) ?? { x, z };
    }
  }
  const x = (bounds.min[0] + bounds.max[0]) / 2, z = (bounds.min[2] + bounds.max[2]) / 2;
  return area?.nearest(x, z) ?? { x, z };
}
