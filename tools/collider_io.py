"""Readers and writers for the navigation collider tool (tools/collider.py).

- GLB triangles: every triangle of every mesh in a glTF binary, with node transforms applied.
- Aholo voxels: the sparse voxel octree written by splat-transform's `Voxel` task
  (`voxel-meta.json` + `voxel.bin`, raw node encoding, no compression; format in Aholo's
  "Physics Collision" manual), decoded to a dense occupancy array.
- GLB writer: one mesh of triangles (positions only), for the combined collider.

Frames are whatever the files are in; the tool keeps everything in the scene's floor frame
(metres, x and y on the floor, z up, floor at z = 0).
"""

from __future__ import annotations

import json
import struct
from dataclasses import dataclass
from pathlib import Path

import numpy as np

COMPONENT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}
SOLID_LEAF = 0xFF000000


# --------------------------------------------------------------------------------------
# GLB
# --------------------------------------------------------------------------------------


def _chunks(path: Path) -> tuple[dict, bytes]:
    data = path.read_bytes()
    magic, version, _length = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF" or version != 2:
        raise ValueError(f"{path}: not a glTF 2 binary")
    offset = 12
    doc, binary = None, b""
    while offset < len(data):
        size, kind = struct.unpack_from("<I4s", data, offset)
        body = data[offset + 8 : offset + 8 + size]
        if kind == b"JSON":
            doc = json.loads(body)
        elif kind == b"BIN\x00":
            binary = body
        offset += 8 + size
    if doc is None:
        raise ValueError(f"{path}: no JSON chunk")
    return doc, binary


def _accessor(doc: dict, binary: bytes, index: int) -> np.ndarray:
    acc = doc["accessors"][index]
    view = doc["bufferViews"][acc["bufferView"]]
    dtype = np.dtype(COMPONENT[acc["componentType"]])
    width = WIDTH[acc["type"]]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", 0) or dtype.itemsize * width
    count = acc["count"]
    if stride == dtype.itemsize * width:
        out = np.frombuffer(binary, dtype=dtype, count=count * width, offset=start).reshape(count, width)
    else:
        rows = [np.frombuffer(binary, dtype=dtype, count=width, offset=start + i * stride) for i in range(count)]
        out = np.stack(rows)
    return out.astype(np.float64 if dtype == np.float32 else np.int64)


def _node_matrix(node: dict) -> np.ndarray:
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape(4, 4).T
    m = np.eye(4)
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    r = np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ]
    )
    m[:3, :3] = r * np.array(node.get("scale", [1, 1, 1]))
    m[:3, 3] = node.get("translation", [0, 0, 0])
    return m


def read_glb_triangles(path: Path) -> np.ndarray:
    """All triangles of a GLB as an (N, 3, 3) array (corner, xyz), node transforms applied."""
    doc, binary = _chunks(path)
    out: list[np.ndarray] = []

    def visit(index: int, parent: np.ndarray) -> None:
        node = doc["nodes"][index]
        matrix = parent @ _node_matrix(node)
        if "mesh" in node:
            for prim in doc["meshes"][node["mesh"]]["primitives"]:
                if prim.get("mode", 4) != 4:
                    continue
                pos = _accessor(doc, binary, prim["attributes"]["POSITION"])
                pos = pos @ matrix[:3, :3].T + matrix[:3, 3]
                if "indices" in prim:
                    idx = _accessor(doc, binary, prim["indices"]).reshape(-1)
                else:
                    idx = np.arange(len(pos))
                out.append(pos[idx.reshape(-1, 3)])
        for child in node.get("children", []):
            visit(child, matrix)

    scene = doc["scenes"][doc.get("scene", 0)]
    for root in scene["nodes"]:
        visit(root, np.eye(4))
    return np.concatenate(out) if out else np.zeros((0, 3, 3))


def write_glb_triangles(path: Path, triangles: np.ndarray, extras: dict | None = None) -> None:
    """One mesh, one primitive: un-indexed float32 positions, 3 per triangle."""
    pos = np.ascontiguousarray(triangles.reshape(-1, 3), dtype=np.float32)
    binary = pos.tobytes()
    doc = {
        "asset": {"version": "2.0", "generator": "gausswalk tools/collider.py"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "collider"}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "mode": 4}]}],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": len(pos),
                "type": "VEC3",
                "min": pos.min(0).tolist() if len(pos) else [0, 0, 0],
                "max": pos.max(0).tolist() if len(pos) else [0, 0, 0],
            }
        ],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": len(binary)}],
        "buffers": [{"byteLength": len(binary)}],
    }
    if extras:
        doc["asset"]["extras"] = extras
    text = json.dumps(doc, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    binary += b"\x00" * (-len(binary) % 4)
    total = 12 + 8 + len(text) + 8 + len(binary)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(text), b"JSON") + text)
        f.write(struct.pack("<I4s", len(binary), b"BIN\x00") + binary)


# --------------------------------------------------------------------------------------
# Aholo voxels
# --------------------------------------------------------------------------------------


@dataclass
class Voxels:
    """Dense occupancy `solid[ix, iy, iz]`; voxel (i, j, k) spans origin + [i, i+1) * size."""

    solid: np.ndarray
    origin: np.ndarray
    size: float

    def centres(self, axis: int) -> np.ndarray:
        return self.origin[axis] + (np.arange(self.solid.shape[axis]) + 0.5) * self.size


def read_voxels(meta_path: Path) -> Voxels:
    meta = json.loads(meta_path.read_text())
    if meta.get("nodeEncoding", "raw") != "raw" or meta.get("compression", "none") != "none":
        raise ValueError("only raw, uncompressed voxel files are read (set nodeEncoding raw, compression none)")
    if meta["leafSize"] != 4:
        raise ValueError("leafSize must be 4")
    words = np.fromfile(meta_path.parent / meta["files"][0], dtype="<u4")
    nodes = words[: meta["nodeCount"]]
    leaves = words[meta["nodeCount"] : meta["nodeCount"] + meta["leafDataCount"]]
    size = float(meta["voxelResolution"])
    lo = np.array(meta["gridBounds"]["min"], dtype=np.float64)
    hi = np.array(meta["gridBounds"]["max"], dtype=np.float64)
    counts = np.round((hi - lo) / size).astype(int)
    depth = int(meta["treeDepth"])
    blocks = 1 << depth
    solid = np.zeros((blocks * 4,) * 3, dtype=bool)

    # Breadth-first layout: an interior node's children start at its low 24 bits, in octant
    # order (x bit 0, y bit 1, z bit 2), only the octants in its child mask stored.
    stack = [(0, depth, 0, 0, 0)]  # node index, level (node spans 2^level blocks), block origin
    bits = np.arange(64)
    lattice = np.stack([bits & 3, (bits >> 2) & 3, bits >> 4], axis=1)
    while stack:
        index, level, bx, by, bz = stack.pop()
        node = int(nodes[index])
        span = 1 << level
        if node == SOLID_LEAF:
            solid[bx * 4 : (bx + span) * 4, by * 4 : (by + span) * 4, bz * 4 : (bz + span) * 4] = True
            continue
        mask = (node >> 24) & 0xFF
        if mask == 0:  # mixed leaf: one 4 x 4 x 4 block
            n = node & 0xFFFFFF
            word = int(leaves[2 * n]) | (int(leaves[2 * n + 1]) << 32)
            on = lattice[[(word >> b) & 1 == 1 for b in range(64)]]
            solid[bx * 4 + on[:, 0], by * 4 + on[:, 1], bz * 4 + on[:, 2]] = True
            continue
        first = node & 0xFFFFFF
        half = span >> 1
        k = 0
        for octant in range(8):
            if not mask & (1 << octant):
                continue
            stack.append((first + k, level - 1, bx + (octant & 1) * half, by + ((octant >> 1) & 1) * half, bz + ((octant >> 2) & 1) * half))
            k += 1
    return Voxels(solid=solid[: counts[0], : counts[1], : counts[2]].copy(), origin=lo, size=size)
