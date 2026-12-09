#!/usr/bin/env python3
"""Import a textured, Draco-compressed aircraft GLB into the project convention.

    python tools/import_textured_glb.py \
        --in  D:/FlightWeb/AircraftAssets_Example_A35K/01_GLB/A35K_whitebase.glb \
        --out public/models/csl/types/a35k.glb \
        --livery-out public/models/liveries/a35k/QTR.glb \
        --texture-dir D:/FlightWeb/AircraftAssets_Example_A35K/03_Texture_Albedo/A35K \
        --source y-up-negx --length-m 73.799 --drop-mesh gear \
        --fix-fuselage-side-uv --max-texture 2048 \
        --whiten-fuselage-text D:/FlightWeb/AircraftAssets_Example_A35K/03_Texture_Albedo/A35K/layers/03_text_layer.png \
        --label "Airbus A350-1000" \
        --meta D:/System/文档/Doubao/实时航班-模型流程/evidence/a35k-meta.json

Why this exists
---------------
The project's aircraft assets are deliberately uncompressed and use one shared
frame: glTF +Y-up, nose toward local -X, bbox centre at the origin, metres
(`public/models/README.md`). `normalize_glb.py` can rotate/centre/scale an
external GLB, but it explicitly leaves images alone and it loads the source with
trimesh. A textured pipeline GLB can use `KHR_draco_mesh_compression` plus five
separate external WebP images; that breaks both assumptions.

This importer:

1. decodes every Draco primitive with DracoPy (the same decoder trimesh uses);
2. bakes the source-frame rotation, bbox centring and real-length scale into the
   vertex/normal data, so the shipped GLB contains no root-transform trick;
3. writes a neutral base GLB with no image references, and optionally a livery
   GLB with the source images converted to PNG and embedded in the binary;
   `--drop-mesh` unlinks source-only parts such as extended landing gear while
   remapping the remaining node/mesh indices;
4. measures `bellyM`, `radiusM` and the aft-belly trail anchor from the final
   transformed geometry, so the numbers pasted into `aircraftType.js` and
   `modelVisualAnchor.js` are measured rather than guessed.

Only the project frame is supported as output. `--source` accepts the same
choices as `normalize_glb.py`. Non-identity node transforms are rejected: this
tool bakes geometry, not arbitrary scene graphs.
"""

import argparse
import json
import os
import struct
import sys
import tempfile
from pathlib import Path

import numpy as np
import DracoPy
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from import_csl import closest_on, profile_segments, read_glb, write_glb  # noqa: E402
from normalize_glb import ROTATIONS, yaw_about_y  # noqa: E402

COMPONENT_DTYPES = {
    5120: np.int8,
    5121: np.uint8,
    5122: np.int16,
    5123: np.uint16,
    5125: np.uint32,
    5126: np.float32,
}
TYPE_WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def _floats(values):
    """JSON-safe rounded float list (keeps deterministic metadata)."""
    return [round(float(x), 6) for x in values]


def _read_accessor(gltf, bin_bytes, index):
    acc = gltf["accessors"][index]
    view = gltf["bufferViews"][acc["bufferView"]]
    dtype = np.dtype(COMPONENT_DTYPES[acc["componentType"]]).newbyteorder("<")
    width = TYPE_WIDTH[acc["type"]]
    count = int(acc["count"])
    stride = int(view.get("byteStride", width * dtype.itemsize))
    start = int(view.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
    raw = np.frombuffer(bin_bytes, dtype=dtype, count=(count - 1) * stride // dtype.itemsize + width, offset=start)
    if stride == width * dtype.itemsize:
        return raw.reshape(count, width)
    return np.ascontiguousarray(raw.reshape(-1, stride // dtype.itemsize)[:count, :width])


def _decode_primitive(gltf, bin_bytes, primitive, mesh_index):
    """Return positions/normals/UVs/indices for one glTF primitive."""
    ext = (primitive.get("extensions") or {}).get("KHR_draco_mesh_compression")
    if ext:
        view = gltf["bufferViews"][ext["bufferView"]]
        start = int(view.get("byteOffset", 0))
        raw = bin_bytes[start : start + int(view["byteLength"])]
        mesh = DracoPy.decode(raw)
        positions = np.asarray(mesh.points, dtype=np.float32)
        normals = np.asarray(mesh.normals, dtype=np.float32) if mesh.normals is not None else None
        uvs = np.asarray(mesh.tex_coord, dtype=np.float32) if mesh.tex_coord is not None else None
        indices = np.asarray(mesh.faces, dtype=np.uint32)
        if positions.ndim != 2 or positions.shape[1] != 3:
            raise SystemExit(f"mesh {mesh_index}: decoded positions are not VEC3")
        if normals is not None and normals.shape != positions.shape:
            raise SystemExit(f"mesh {mesh_index}: decoded normals do not match positions")
        if uvs is not None and uvs.shape[0] != positions.shape[0]:
            raise SystemExit(f"mesh {mesh_index}: decoded UVs do not match positions")
        return positions, normals, uvs, indices

    attrs = primitive.get("attributes") or {}
    positions = _read_accessor(gltf, bin_bytes, attrs["POSITION"]).astype(np.float32)
    normals = _read_accessor(gltf, bin_bytes, attrs["NORMAL"]).astype(np.float32) if "NORMAL" in attrs else None
    uvs = _read_accessor(gltf, bin_bytes, attrs["TEXCOORD_0"]).astype(np.float32) if "TEXCOORD_0" in attrs else None
    indices = _read_accessor(gltf, bin_bytes, primitive["indices"]).astype(np.uint32)
    return positions, normals, uvs, indices


def _assert_identity_nodes(gltf):
    for i, node in enumerate(gltf.get("nodes", [])):
        if "matrix" in node:
            m = np.asarray(node["matrix"], dtype=float).reshape(4, 4, order="F")
            if not np.allclose(m, np.eye(4)):
                raise SystemExit(f"node {i} has a non-identity matrix; bake it before importing")
        for key, identity in (
            ("translation", [0.0, 0.0, 0.0]),
            ("rotation", [0.0, 0.0, 0.0, 1.0]),
            ("scale", [1.0, 1.0, 1.0]),
        ):
            if key in node and not np.allclose(node[key], identity):
                raise SystemExit(f"node {i} has a non-identity {key}; bake it before importing")


def _transformed_geometry(primitives, rotation, centre, scale):
    out = []
    for prim in primitives:
        p = prim["positions"] @ rotation.T
        p = (p - centre) * scale
        n = prim["normals"] @ rotation.T if prim["normals"] is not None else None
        if n is not None:
            length = np.linalg.norm(n, axis=1, keepdims=True)
            n = np.divide(n, np.maximum(length, 1e-12))
        out.append({**prim, "positions": p.astype(np.float32), "normals": n, "uvs": prim["uvs"]})
    return out


def _measure(primitives):
    verts = np.concatenate([p["positions"] for p in primitives], axis=0)
    faces = []
    offset = 0
    for p in primitives:
        faces.append(p["indices"] + offset)
        offset += len(p["positions"])
    faces = np.concatenate(faces, axis=0)
    lo, hi = verts.min(0), verts.max(0)
    dims = hi - lo
    radius = 0.5 * float(np.linalg.norm(dims))
    anchor = closest_on(profile_segments(verts.astype(float), faces.astype(np.int64)), np.array([hi[0], lo[1], 0.0]))
    return {
        "dims": [round(float(x), 3) for x in dims],
        "bellyM": round(float(abs(lo[1])), 4),
        "radiusM": round(radius, 4),
        "anchor": [round(float(x), 5) for x in anchor],
        "verts": int(len(verts)),
        "faces": int(len(faces)),
    }


def _append_accessor(gltf, bin_bytes, values, component_type, type_name, target=None, include_minmax=False):
    dtype = np.dtype(COMPONENT_DTYPES[component_type]).newbyteorder("<")
    arr = np.ascontiguousarray(np.asarray(values, dtype=dtype))
    if arr.ndim == 1:
        arr = arr.reshape(-1, 1)
    width = TYPE_WIDTH[type_name]
    if arr.shape[1] != width:
        raise SystemExit(f"accessor shape {arr.shape} does not match {type_name}")
    byte_length = int(arr.nbytes)
    while len(bin_bytes) % 4:
        bin_bytes += b"\x00"
    offset = len(bin_bytes)
    bin_bytes += arr.tobytes(order="C")
    view_index = len(gltf.setdefault("bufferViews", []))
    view = {"buffer": 0, "byteOffset": offset, "byteLength": byte_length}
    if target:
        view["target"] = int(target)
    gltf["bufferViews"].append(view)
    accessor = {
        "bufferView": view_index,
        "componentType": int(component_type),
        "count": int(arr.shape[0]),
        "type": type_name,
    }
    if include_minmax:
        accessor["min"] = _floats(arr.min(axis=0))
        accessor["max"] = _floats(arr.max(axis=0))
    index = len(gltf.setdefault("accessors", []))
    gltf["accessors"].append(accessor)
    return index


def _find_image(source_glb, image, texture_dir):
    name = Path(str(image.get("uri", ""))).name
    candidates = []
    if texture_dir:
        candidates.append(Path(texture_dir) / name)
    if image.get("uri") and not str(image["uri"]).startswith("data:"):
        candidates.append(Path(source_glb).parent / image["uri"])
    for path in candidates:
        if path.is_file():
            return path
    # The pipeline writes 03_Texture_Albedo while the GLB points at
    # 05_Texture_Albedo; search the asset root by basename as a last resort.
    for path in Path(source_glb).parent.parent.rglob(name):
        if path.is_file():
            return path
    raise SystemExit(f"image {name!r} not found; pass --texture-dir")


def _whiten_fuselage_text(fuselage_path, mask_path, out_path):
    """Paint the fuselage albedo white where the supplied text alpha mask is set."""
    with Image.open(fuselage_path) as im:
        albedo = np.asarray(im.convert("RGB"), dtype=np.float32)
    with Image.open(mask_path) as im:
        mask = np.asarray(im.convert("RGBA").getchannel("A"), dtype=np.float32) / 255.0
    if mask.shape != albedo.shape[:2]:
        mask = np.asarray(
            Image.fromarray((mask * 255).astype(np.uint8)).resize(
                (albedo.shape[1], albedo.shape[0]), Image.Resampling.BILINEAR
            ),
            dtype=np.float32,
        ) / 255.0
    out = albedo * (1.0 - mask[..., None]) + 255.0 * mask[..., None]
    Image.fromarray(out.clip(0, 255).astype(np.uint8), "RGB").save(out_path, format="PNG", optimize=True)
    return out_path


def _load_image_bytes(path, max_texture):
    with Image.open(path) as im:
        im.load()
        has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
        im = im.convert("RGBA" if has_alpha else "RGB")
        if max_texture and max(im.size) > max_texture:
            im.thumbnail((max_texture, max_texture), Image.Resampling.LANCZOS)
        import io

        out = io.BytesIO()
        im.save(out, format="PNG", optimize=True)
        return out.getvalue()


def _base_materials(materials):
    result = []
    for material in materials:
        mat = json.loads(json.dumps(material))
        pbr = mat.setdefault("pbrMetallicRoughness", {})
        pbr.pop("baseColorTexture", None)
        name = str(mat.get("name", "")).lower()
        if "glass" in name:
            pbr["baseColorFactor"] = [0.08, 0.13, 0.2, 0.38]
            pbr["metallicFactor"] = 0.0
            pbr["roughnessFactor"] = 0.08
        elif "pylon" in name or "gear" in name:
            pbr["baseColorFactor"] = [0.48, 0.5, 0.53, 1.0]
            pbr["metallicFactor"] = 0.8
            pbr["roughnessFactor"] = 0.42
        else:
            pbr["baseColorFactor"] = [0.93, 0.95, 0.97, 1.0]
            pbr["metallicFactor"] = 0.15
            pbr["roughnessFactor"] = 0.55
        mat.pop("normalTexture", None)
        mat.pop("occlusionTexture", None)
        mat.pop("emissiveTexture", None)
        result.append(mat)
    return result


def _build_glb(source, primitives, materials, textured, texture_files, max_texture, label, src_path, skip_meshes=None):
    """Build a GLB from transformed primitives; textured=True embeds images."""
    skip_meshes = set(skip_meshes or [])
    gltf = {
        "asset": {
            "version": "2.0",
            "generator": "GEV import_textured_glb.py",
        },
        "scene": 0,
        "scenes": [{"nodes": list((source.get("scenes", [{}])[source.get("scene", 0)] or {}).get("nodes", []))}],
        "nodes": json.loads(json.dumps(source.get("nodes", []))),
        "materials": json.loads(json.dumps(materials)),
        "bufferViews": [],
        "accessors": [],
    }
    if label:
        gltf["asset"]["extras"] = {"label": label, "source": os.path.basename(src_path)}
    # Remove all image references for the base GLB; textured build adds them back.
    if not textured:
        for mat in gltf["materials"]:
            pbr = mat.setdefault("pbrMetallicRoughness", {})
            pbr.pop("baseColorTexture", None)
    bin_bytes = bytearray()
    gltf["meshes"] = []
    mesh_remap = {}
    for mesh_index, mesh in enumerate(source.get("meshes", [])):
        if mesh_index in skip_meshes:
            continue
        mesh_remap[mesh_index] = len(gltf["meshes"])
        primitives_out = []
        for prim_index, prim in enumerate(mesh.get("primitives", [])):
            decoded = next(p for p in primitives if p["mesh"] == mesh_index and p["prim"] == prim_index)
            attrs = {
                "POSITION": _append_accessor(gltf, bin_bytes, decoded["positions"], 5126, "VEC3", 34962, True),
            }
            if decoded["normals"] is not None:
                attrs["NORMAL"] = _append_accessor(gltf, bin_bytes, decoded["normals"], 5126, "VEC3", 34962)
            if decoded["uvs"] is not None:
                attrs["TEXCOORD_0"] = _append_accessor(gltf, bin_bytes, decoded["uvs"], 5126, "VEC2", 34962)
            index_values = decoded["indices"].reshape(-1)
            component_type = 5123 if len(decoded["positions"]) < 65536 else 5125
            indices = _append_accessor(gltf, bin_bytes, index_values, component_type, "SCALAR", 34963)
            primitives_out.append({
                "attributes": attrs,
                "indices": indices,
                "mode": prim.get("mode", 4),
                "material": prim.get("material", 0),
            })
        gltf["meshes"].append({"name": mesh.get("name", f"mesh{mesh_index}"), "primitives": primitives_out})

    # A dropped mesh leaves a node behind; unlink it from the hierarchy and
    # remap the remaining mesh indices so nodes still point at the right mesh.
    dropped_nodes = {
        index for index, node in enumerate(gltf.get("nodes", []))
        if node.get("mesh") in skip_meshes and not node.get("children")
    }
    for index, node in enumerate(gltf.get("nodes", [])):
        if "mesh" in node:
            old_mesh = node["mesh"]
            if old_mesh in skip_meshes:
                node.pop("mesh")
            elif old_mesh in mesh_remap:
                node["mesh"] = mesh_remap[old_mesh]
        if "children" in node:
            node["children"] = [child for child in node["children"] if child not in dropped_nodes]

    if textured:
        gltf["samplers"] = json.loads(json.dumps(source.get("samplers", [{}])) or [{}])
        gltf["images"] = []
        gltf["textures"] = []
        for img_index, image in enumerate(source.get("images", [])):
            path = texture_files[img_index]
            data = _load_image_bytes(path, max_texture)
            while len(bin_bytes) % 4:
                bin_bytes += b"\x00"
            offset = len(bin_bytes)
            bin_bytes += data
            gltf["bufferViews"].append({"buffer": 0, "byteOffset": offset, "byteLength": len(data)})
            gltf["images"].append({"bufferView": len(gltf["bufferViews"]) - 1, "mimeType": "image/png"})
        for texture in source.get("textures", []):
            gltf["textures"].append({
                "sampler": texture.get("sampler", 0),
                "source": texture.get("source"),
            })
    else:
        gltf.pop("samplers", None)
        gltf.pop("images", None)
        gltf.pop("textures", None)

    while len(bin_bytes) % 4:
        bin_bytes += b"\x00"
    gltf["buffers"] = [{"byteLength": len(bin_bytes)}]
    return gltf, bytes(bin_bytes)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--in", dest="src", required=True, help="source .glb")
    parser.add_argument("--out", dest="dst", required=True, help="neutral base output .glb")
    parser.add_argument("--livery-out", dest="livery_out", default=None, help="optional textured livery output .glb")
    parser.add_argument("--texture-dir", default=None, help="directory containing the source WebP images")
    parser.add_argument("--source", choices=sorted(ROTATIONS), default="y-up-negx", help="source frame")
    parser.add_argument("--yaw-deg", type=float, default=0.0, help="extra yaw about Y after --source")
    parser.add_argument("--length-m", type=float, default=None, help="scale so X length equals this, in metres")
    parser.add_argument("--span-m", type=float, default=None, help="scale so Z span equals this, in metres")
    parser.add_argument("--max-texture", type=int, default=0, help="downscale embedded textures to at most this many pixels")
    parser.add_argument("--drop-mesh", default="", help="comma-separated mesh names to omit from both outputs (e.g. gear)")
    parser.add_argument(
        "--fix-fuselage-side-uv",
        action="store_true",
        help="A35K workaround: V-flip UVs on +Z fuselage and U-flip on -Z; source art mirrors the QATAR lettering on both sides",
    )
    parser.add_argument(
        "--whiten-fuselage-text",
        default=None,
        help="optional alpha mask (e.g. 03_text_layer.png); paints the fuselage texture white through it",
    )
    parser.add_argument("--label", default=None, help="human-readable type name for metadata")
    parser.add_argument("--meta", default=None, help="write the measured metadata JSON here")
    parser.add_argument("--dry-run", action="store_true", help="measure only; write nothing")
    args = parser.parse_args()

    if args.length_m and args.span_m:
        raise SystemExit("--length-m and --span-m are mutually exclusive")
    if args.livery_out and not args.texture_dir and not args.src:
        raise SystemExit("textured output needs --texture-dir or resolvable relative image URIs")

    with open(args.src, "rb") as fh:
        source, source_bin = read_glb(fh.read())
    _assert_identity_nodes(source)

    drop_names = {name.strip().lower() for name in args.drop_mesh.split(",") if name.strip()}
    drop_mesh_indices = {
        index for index, mesh in enumerate(source.get("meshes", []))
        if str(mesh.get("name", "")).lower() in drop_names
    }
    missing_drop_names = sorted(drop_names - {str(m.get("name", "")).lower() for m in source.get("meshes", [])})
    if missing_drop_names:
        raise SystemExit(f"--drop-mesh names not found in source: {', '.join(missing_drop_names)}")

    primitives = []
    for mesh_index, mesh in enumerate(source.get("meshes", [])):
        if mesh_index in drop_mesh_indices:
            continue
        for prim_index, prim in enumerate(mesh.get("primitives", [])):
            positions, normals, uvs, indices = _decode_primitive(source, source_bin, prim, mesh_index)
            primitives.append({
                "mesh": mesh_index,
                "prim": prim_index,
                "positions": positions,
                "normals": normals,
                "uvs": uvs,
                "indices": indices,
            })
    if not primitives:
        raise SystemExit("no primitives left after --drop-mesh")

    all_positions = np.concatenate([p["positions"] for p in primitives], axis=0)
    source_lo, source_hi = all_positions.min(0), all_positions.max(0)
    source_dims = source_hi - source_lo
    rotation = ROTATIONS[args.source]
    if args.yaw_deg:
        rotation = yaw_about_y(args.yaw_deg) @ rotation

    rotated = all_positions @ rotation.T
    rotated_lo, rotated_hi = rotated.min(0), rotated.max(0)
    rotated_dims = rotated_hi - rotated_lo
    if rotated_dims[0] < rotated_dims[2] and not args.span_m:
        print(
            f"WARN: X length {rotated_dims[0]:.1f} < Z span {rotated_dims[2]:.1f} after rotation — "
            "the nose may not be on X; re-check --source before shipping",
            file=sys.stderr,
        )
    scale = 1.0
    if args.length_m:
        scale = args.length_m / float(rotated_dims[0]) if rotated_dims[0] else 1.0
    elif args.span_m:
        scale = args.span_m / float(rotated_dims[2]) if rotated_dims[2] else 1.0
    centre = (rotated_lo + rotated_hi) / 2.0
    transformed = _transformed_geometry(primitives, rotation, centre, scale)
    if args.fix_fuselage_side_uv:
        fuselage_index = next(
            (index for index, mesh in enumerate(source.get("meshes", [])) if str(mesh.get("name", "")).lower() == "fuselage"),
            None,
        )
        if fuselage_index is None:
            raise SystemExit("--fix-fuselage-side-uv needs a mesh named 'fuselage'")
        for prim in transformed:
            if prim["mesh"] != fuselage_index or prim["uvs"] is None:
                continue
            uv = prim["uvs"].copy()
            z = prim["positions"][:, 2]
            plus_z = z >= 0
            uv[plus_z, 1] = 1.0 - uv[plus_z, 1]
            uv[~plus_z, 0] = 1.0 - uv[~plus_z, 0]
            prim["uvs"] = uv
    stats = _measure(transformed)

    summary = {
        "in": args.src,
        "out": args.dst,
        "source_frame": args.source,
        "yaw_deg": args.yaw_deg,
        "scale": round(scale, 6),
        "sourceDims": _floats(source_dims),
        "targetDims": _floats(stats["dims"]),
        "bellyM": stats["bellyM"],
        "radiusM": stats["radiusM"],
        "anchor": stats["anchor"],
        "verts": stats["verts"],
        "faces": stats["faces"],
        "droppedMeshes": sorted(drop_names),
        "fixFuselageSideUv": bool(args.fix_fuselage_side_uv),
        "label": args.label,
    }
    if args.dry_run:
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return

    source_path = args.src
    neutral_materials = _base_materials(source.get("materials", []))
    base_gltf, base_bin = _build_glb(source, transformed, neutral_materials, False, [], args.max_texture, args.label, args.src, drop_mesh_indices)
    out_path = Path(args.dst)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(write_glb(base_gltf, base_bin))
    summary["outBytes"] = out_path.stat().st_size

    if args.livery_out:
        texture_files = [_find_image(args.src, image, args.texture_dir) for image in source.get("images", [])]
        source_textures = [str(p) for p in texture_files]
        temp_texture = None
        if args.whiten_fuselage_text:
            fuselage_index = next(
                (i for i, path in enumerate(texture_files) if "fuselage" in path.name.lower()),
                None,
            )
            if fuselage_index is None:
                raise SystemExit("--whiten-fuselage-text needs a fuselage image")
            handle, temp_name = tempfile.mkstemp(prefix="a35k-fuselage-white-", suffix=".png")
            os.close(handle)
            temp_texture = _whiten_fuselage_text(
                texture_files[fuselage_index], args.whiten_fuselage_text, temp_name
            )
            texture_files[fuselage_index] = Path(temp_texture)
            summary["whiteTextMask"] = args.whiten_fuselage_text
        livery_materials = json.loads(json.dumps(source.get("materials", [])))
        livery_gltf, livery_bin = _build_glb(source, transformed, livery_materials, True, texture_files, args.max_texture, args.label, args.src, drop_mesh_indices)
        livery_path = Path(args.livery_out)
        livery_path.parent.mkdir(parents=True, exist_ok=True)
        livery_path.write_bytes(write_glb(livery_gltf, livery_bin))
        summary["liveryOut"] = str(livery_path)
        summary["liveryBytes"] = livery_path.stat().st_size
        summary["textures"] = source_textures
        if temp_texture:
            Path(temp_texture).unlink(missing_ok=True)

    if args.meta:
        meta_path = Path(args.meta)
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        meta_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf8")

    print(json.dumps(summary, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
