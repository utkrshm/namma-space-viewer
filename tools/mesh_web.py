"""The web copy of a scene mesh: `mesh_web.glb` for the viewer's Mesh view, collider and sight lines.

    uv run python -m tools.mesh_web <mesh.ply> <mesh_web.glb> [--faces 200000]

Input: a triangle mesh PLY (binary little endian; vertex x, y, z and optionally nx, ny, nz and
red, green, blue[, alpha]; faces as a uchar-counted int list) in the scene's floor frame (metres,
z up, floor z = 0), as spacegen's splat_mesh.py writes it. Output: one GLB mesh with POSITION,
NORMAL and COLOR_0, reduced by vertex clustering to about `--faces` faces (default 200,000, the
size of the earlier site mesh). The clustering is spacegen's `spacegen.mesh.simplify` (Rossignac &
Borrel vertex clustering, cell size bisected to the target), repeated here so the viewer's build
needs no spacegen checkout. Coordinates are written unchanged (floor frame), as before.
"""

from __future__ import annotations

import argparse
import json
import struct
from pathlib import Path

import numpy as np

PLY_TYPES = {"float": "f4", "float32": "f4", "double": "f8", "uchar": "u1", "uint8": "u1", "char": "i1", "short": "i2", "ushort": "u2", "int": "i4", "int32": "i4", "uint": "u4", "uint32": "u4"}


def read_ply_mesh(path: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray | None, np.ndarray | None]:
    """(vertices, faces, normals or None, colours RGB uint8 or None) of a binary PLY mesh."""
    with open(path, "rb") as f:
        header = []
        while True:
            line = f.readline().decode("ascii").strip()
            header.append(line)
            if line == "end_header":
                break
        body = f.read()
    if "format binary_little_endian 1.0" not in header:
        raise ValueError(f"{path}: only binary little endian PLY is read")
    elements, current = [], None
    for line in header:
        parts = line.split()
        if parts[:1] == ["element"]:
            current = {"name": parts[1], "count": int(parts[2]), "props": []}
            elements.append(current)
        elif parts[:1] == ["property"] and current is not None:
            current["props"].append(parts[1:])
    offset = 0
    vertices = faces = None
    for element in elements:
        if element["name"] == "vertex":
            dtype = np.dtype([(p[-1], "<" + PLY_TYPES[p[0]]) for p in element["props"]])
            vertices = np.frombuffer(body, dtype=dtype, count=element["count"], offset=offset)
            offset += dtype.itemsize * element["count"]
        elif element["name"] == "face":
            count_type, index_type = (PLY_TYPES[t] for t in element["props"][0][1:3])
            if len(element["props"]) != 1:
                raise ValueError("faces with extra properties are not read")
            row = np.dtype([("n", "<" + count_type), ("i", "<" + index_type, 3)])
            data = np.frombuffer(body, dtype=row, count=element["count"], offset=offset)
            if np.any(data["n"] != 3):
                raise ValueError("only triangle faces are read")
            faces = data["i"].astype(np.int64)
            offset += row.itemsize * element["count"]
    if vertices is None or faces is None:
        raise ValueError(f"{path}: no vertex or face element")
    names = vertices.dtype.names
    xyz = np.stack([vertices[k] for k in ("x", "y", "z")], axis=1).astype(np.float64)
    normals = np.stack([vertices[k] for k in ("nx", "ny", "nz")], axis=1).astype(np.float64) if "nx" in names else None
    colours = np.stack([vertices[k] for k in ("red", "green", "blue")], axis=1).astype(np.uint8) if "red" in names else None
    return xyz, faces, normals, colours


def cluster_vertices(vertices, faces, cell, normals=None, colours=None):
    """Vertex clustering on a cubic grid of side `cell` (spacegen.mesh.simplify.cluster_vertices)."""
    keys = np.floor(np.asarray(vertices, float) / cell).astype(np.int64)
    keys -= keys.min(0)
    size = keys.max(0) + 1
    flat = (keys[:, 0] * size[1] + keys[:, 1]) * size[2] + keys[:, 2]
    _, group, counts = np.unique(flat, return_inverse=True, return_counts=True)
    group = group.ravel()

    def mean(values):
        out = np.zeros((len(counts), values.shape[1]))
        np.add.at(out, group, values)
        return out / counts[:, None]

    new_vertices = mean(vertices)
    new_faces = group[faces]
    distinct = (new_faces[:, 0] != new_faces[:, 1]) & (new_faces[:, 1] != new_faces[:, 2]) & (new_faces[:, 0] != new_faces[:, 2])
    new_faces = new_faces[distinct]
    _, first = np.unique(np.sort(new_faces, axis=1), axis=0, return_index=True)
    new_faces = new_faces[np.sort(first)]

    new_normals = None
    if normals is not None:
        new_normals = mean(normals)
        new_normals /= np.maximum(np.linalg.norm(new_normals, axis=1, keepdims=True), 1e-12)
    new_colours = None
    if colours is not None:
        new_colours = np.clip(np.round(mean(colours.astype(float))), 0, 255).astype(np.uint8)

    used = np.unique(new_faces)
    remap = np.full(len(new_vertices), -1, np.int64)
    remap[used] = np.arange(len(used))
    return (
        new_vertices[used],
        remap[new_faces],
        None if new_normals is None else new_normals[used],
        None if new_colours is None else new_colours[used],
    )


def decimate_to(vertices, faces, target_faces, normals=None, colours=None, start=0.02, tolerance=0.1):
    """Clustering with the cell size bisected so the face count lands near `target_faces`
    (spacegen.mesh.simplify.decimate_to). Returns the arrays and the cell size."""
    if len(faces) <= target_faces:
        return vertices, faces, normals, colours, 0.0
    low, high = start / 4, start
    while len(cluster_vertices(vertices, faces, high)[1]) > target_faces:
        low, high = high, high * 2
    best = None
    for _ in range(14):
        cell = float(np.sqrt(low * high))
        result = cluster_vertices(vertices, faces, cell, normals, colours)
        count = len(result[1])
        if count <= target_faces and (best is None or count > len(best[0][1])):
            best = (result, cell)
        if abs(count - target_faces) <= tolerance * target_faces and count <= target_faces:
            break
        if count > target_faces:
            low = cell
        else:
            high = cell
    if best is None:
        best = (cluster_vertices(vertices, faces, high, normals, colours), high)
    (v, f, n, c), cell = best
    return v, f, n, c, cell


def write_mesh_glb(path: Path, vertices, faces, normals=None, colours=None) -> dict:
    """Indexed GLB: POSITION (float32), NORMAL (float32), COLOR_0 (normalised uint8 RGBA)."""
    chunks, views, accessors, attributes = [], [], [], {}

    def add(array: np.ndarray, kind: str, component: int, target: int | None, normalized=False, bounds=False):
        data = np.ascontiguousarray(array).tobytes()
        offset = sum(len(c) for c in chunks)
        chunks.append(data + b"\x00" * (-len(data) % 4))
        view = {"buffer": 0, "byteOffset": offset, "byteLength": len(data)}
        if target:
            view["target"] = target
        views.append(view)
        accessor = {"bufferView": len(views) - 1, "componentType": component, "count": len(array), "type": kind}
        if normalized:
            accessor["normalized"] = True
        if bounds:
            accessor["min"] = array.min(0).tolist()
            accessor["max"] = array.max(0).tolist()
        accessors.append(accessor)
        return len(accessors) - 1

    indices = add(faces.astype(np.uint32).reshape(-1), "SCALAR", 5125, 34963)
    attributes["POSITION"] = add(vertices.astype(np.float32), "VEC3", 5126, 34962, bounds=True)
    if normals is not None:
        attributes["NORMAL"] = add(normals.astype(np.float32), "VEC3", 5126, 34962)
    if colours is not None:
        rgba = np.concatenate([colours, np.full((len(colours), 1), 255, np.uint8)], axis=1)
        attributes["COLOR_0"] = add(rgba, "VEC4", 5121, 34962, normalized=True)
    binary = b"".join(chunks)
    doc = {
        "asset": {"version": "2.0", "generator": "gausswalk tools/mesh_web.py"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "mesh_web"}],
        "meshes": [{"primitives": [{"attributes": attributes, "indices": indices, "mode": 4}]}],
        "accessors": accessors,
        "bufferViews": views,
        "buffers": [{"byteLength": len(binary)}],
    }
    text = json.dumps(doc, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, 12 + 8 + len(text) + 8 + len(binary)))
        f.write(struct.pack("<I4s", len(text), b"JSON") + text)
        f.write(struct.pack("<I4s", len(binary), b"BIN\x00") + binary)
    return {"file": path.name, "bytes": path.stat().st_size, "vertices": len(vertices), "faces": len(faces), "attributes": sorted(attributes)}


def write_mesh_web(source: Path, out: Path, target_faces: int = 200_000, transform: np.ndarray | None = None) -> dict:
    """`transform`: optional 4x4 similarity applied first (e.g. SfM world → floor frame)."""
    vertices, faces, normals, colours = read_ply_mesh(source)
    if transform is not None:
        vertices = vertices @ transform[:3, :3].T + transform[:3, 3]
        if normals is not None:
            normals = normals @ transform[:3, :3].T
            normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)
    v, f, n, c, cell = decimate_to(vertices, faces, target_faces, normals, colours)
    info = write_mesh_glb(out, v, f, n, c)
    info.update({"source": str(source), "source_faces": len(faces), "cluster_cell_m": round(cell, 4), "bounds_m": [v.min(0).round(3).tolist(), v.max(0).round(3).tolist()]})
    return info


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--faces", type=int, default=200_000)
    args = parser.parse_args()
    print(json.dumps(write_mesh_web(args.source, args.out, args.faces), indent=1))


if __name__ == "__main__":
    main()
