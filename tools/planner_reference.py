"""Reference routes of spacegen's Python planner for the web planner's tests.

    PATH=<spacegen venv>/bin:$PATH PYTHONPATH=<spacegen>/src \
        python tools/planner_reference.py <nav dir> <out json> [--count 24] [--seed 7]

Reads a run's ``nav/`` folder (grid.json + grid.npz), draws seeded random floor points (most on
walkable cells, a few anywhere in the grid's box, so unreachable and unwalkable cases occur
too) and writes, for each query pair, what ``spacegen.navmap.route`` returns: found, length_m
and the reason. ``tests/planner.test.mjs`` replays the same pairs with ``src/nav/planner.ts``.
Floor frame, metres. Reads inputs only; writes only the output file.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from spacegen.navmap import load_navgrid, route


def random_points(grid, rng: np.random.Generator, count: int) -> list[list[float]]:
    walk = grid.walkable
    ys, xs = np.nonzero(walk)
    points = []
    for k in range(count):
        if k % 8 == 7:  # anywhere in the grid's box: often blocked, sometimes out of reach
            x = grid.origin_xy[0] + rng.uniform(0, grid.shape[1]) * grid.cell
            y = grid.origin_xy[1] + rng.uniform(0, grid.shape[0]) * grid.cell
        else:
            i = int(rng.integers(len(ys)))
            x = grid.origin_xy[0] + (xs[i] + rng.uniform()) * grid.cell
            y = grid.origin_xy[1] + (ys[i] + rng.uniform()) * grid.cell
        points.append([round(float(x), 4), round(float(y), 4)])
    return points


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("nav", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--count", type=int, default=24)
    parser.add_argument("--seed", type=int, default=7)
    args = parser.parse_args()

    grid = load_navgrid(args.nav)
    rng = np.random.default_rng(args.seed)
    starts = random_points(grid, rng, args.count)
    goals = random_points(grid, rng, args.count)

    queries = []
    for start, goal in zip(starts, goals, strict=True):
        result = route(grid, start, goal)
        queries.append(
            {
                "from": start,
                "to": goal,
                "found": result.polyline is not None,
                "length_m": round(result.length_m, 4),
                "reason": result.reason,
            }
        )

    args.out.write_text(json.dumps({"seed": args.seed, "nav": str(args.nav), "queries": queries}, indent=1))
    found = sum(q["found"] for q in queries)
    print(f"{args.out}: {len(queries)} queries, {found} found")


if __name__ == "__main__":
    main()
