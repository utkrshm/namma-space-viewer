"""Top-down map of where the free-fly camera may go: anywhere inside the building's outline.

Only the outer boundary counts. Interior walls, doorways and furniture do not block the
camera; it just cannot leave the building.

  1. Walls are cells holding solid Gaussians between hip and head height.
  2. A cell is inside when most straight lines from it hit a wall before leaving the plan.
     This holds for rooms, interior walls and furniture, but not beyond the outer walls,
     and it is not fooled by an open door or window in an outer wall.
  3. Cells the capture camera passed through are always inside; holes are filled, and only
     the part connected to the capture path is kept.

The map is written as a greyscale PNG (255 = allowed). Image right = viewer +x and image
down = viewer +z, the same orientation as minimap.png. Lengths are in camera heights.
"""

from __future__ import annotations

from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image

CELL = 0.04  # camera heights per cell (about 6 cm)
WALL_BAND = (0.55, 1.1)  # heights checked for walls; above tables and sofas, below door tops
WALL_OPACITY = 0.3  # Gaussians at least this opaque count as solid
WALL_WEIGHT = 1.0  # summed opacity in a cell that makes it a wall
ENCLOSURE_RAYS = 24
ENCLOSURE_SHARE = 0.75  # share of rays that must hit a wall for a cell to count as inside
PATH_RADIUS_CELLS = 3
FLOOR_CLEARANCE = 0.15  # lowest camera height above the floor
CEILING_CLEARANCE = 0.08  # gap kept below the ceiling


def disk_dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    out = mask.copy()
    height, width = mask.shape
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            if dx * dx + dy * dy > radius * radius:
                continue
            src = mask[max(0, -dy) : height - max(0, dy), max(0, -dx) : width - max(0, dx)]
            out[max(0, dy) : height - max(0, -dy), max(0, dx) : width - max(0, -dx)] |= src
    return out


def enclosed(walls: np.ndarray) -> np.ndarray:
    """Cells from which most straight lines hit a wall before leaving the grid."""
    height, width = walls.shape
    rows, cols = np.mgrid[0:height, 0:width].astype(np.float64)
    hits = np.zeros((height, width), np.int32)
    reach = int(np.hypot(height, width))

    for k in range(ENCLOSURE_RAYS):
        angle = 2 * np.pi * k / ENCLOSURE_RAYS
        dy, dx = np.sin(angle), np.cos(angle)
        searching = np.ones((height, width), bool)
        hit = np.zeros((height, width), bool)
        for step in range(1, reach):
            r = np.round(rows + dy * step).astype(np.int64)
            c = np.round(cols + dx * step).astype(np.int64)
            searching &= (r >= 0) & (r < height) & (c >= 0) & (c < width)
            if not searching.any():
                break
            on_wall = np.zeros((height, width), bool)
            on_wall[searching] = walls[r[searching], c[searching]]
            hit |= on_wall
            searching &= ~on_wall
        hits += hit

    return hits >= ENCLOSURE_SHARE * ENCLOSURE_RAYS


def flood_fill(free: np.ndarray, seeds: list[tuple[int, int]]) -> np.ndarray:
    reached = np.zeros_like(free)
    queue = deque()
    for seed in seeds:
        if free[seed] and not reached[seed]:
            reached[seed] = True
            queue.append(seed)

    height, width = free.shape
    while queue:
        r, c = queue.popleft()
        for nr, nc in ((r + 1, c), (r - 1, c), (r, c + 1), (r, c - 1)):
            if 0 <= nr < height and 0 <= nc < width and free[nr, nc] and not reached[nr, nc]:
                reached[nr, nc] = True
                queue.append((nr, nc))
    return reached


def write_walkable(
    xyz: np.ndarray,
    opacity: np.ndarray,
    poses: list[dict],
    extent: dict,
    ceiling: float,
    path: Path,
) -> dict:
    """Write the outline map for viewer-space splat means `xyz` over the minimap extent."""
    x0, z0 = extent["x"][0], extent["z"][0]
    width = int(np.ceil((extent["x"][1] - x0) / CELL))
    height = int(np.ceil((extent["z"][1] - z0) / CELL))

    solid = (opacity > WALL_OPACITY) & (xyz[:, 1] > WALL_BAND[0]) & (xyz[:, 1] < WALL_BAND[1])
    cols = np.floor((xyz[solid, 0] - x0) / CELL).astype(np.int64)
    rows = np.floor((xyz[solid, 2] - z0) / CELL).astype(np.int64)
    in_plan = (cols >= 0) & (cols < width) & (rows >= 0) & (rows < height)
    weight = np.bincount(
        rows[in_plan] * width + cols[in_plan], opacity[solid][in_plan], width * height
    ).reshape(height, width)
    walls = disk_dilate(weight > WALL_WEIGHT, 1)

    seeds = []
    for pose in poses:
        r = int((pose["p"][2] - z0) / CELL)
        c = int((pose["p"][0] - x0) / CELL)
        if 0 <= r < height and 0 <= c < width:
            seeds.append((r, c))
    on_path = np.zeros((height, width), bool)
    for seed in seeds:
        on_path[seed] = True

    inside = enclosed(walls) | disk_dilate(on_path, PATH_RADIUS_CELLS)
    edge = [(r, c) for r in range(height) for c in (0, width - 1)]
    edge += [(r, c) for r in (0, height - 1) for c in range(width)]
    inside = ~flood_fill(~inside, edge)
    walkable = flood_fill(inside, seeds)

    Image.fromarray(walkable.astype(np.uint8) * 255, "L").save(path, optimize=True)

    camera_top = max(p["p"][1] for p in poses)
    return {
        "url": path.name,
        "width": width,
        "height": height,
        "x": [round(x0, 4), round(x0 + width * CELL, 4)],
        "z": [round(z0, 4), round(z0 + height * CELL, 4)],
        "y": [FLOOR_CLEARANCE, round(max(ceiling - CEILING_CLEARANCE, camera_top + 0.1), 4)],
        "share": round(float(walkable.mean()), 4),
    }
