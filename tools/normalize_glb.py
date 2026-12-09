#!/usr/bin/env python3
"""Normalize an external GLB into this project's aircraft convention.

    python tools/normalize_glb.py --in art/fr24/a320.glb --out public/models/fr24/a320.glb \
        --source z-up --length-m 37.57 --label "Airbus A320"

Convention (stated in `public/models/README.md`): glTF +Y up, nose toward local
-X, bounding-box centre at the origin, metres. Every transform here is the same
one `import_csl.py` applies, so an imported hull and a normalized external model
land in one shared frame; the orientation matrix, the bbox centring and the
belly/radius measurement are imported from that module rather than re-derived.

Textures are deliberately left untouched. Replacing an image changes the BIN
length and therefore every following bufferView offset (see `build-livery-glb.mjs`
for why the whole GLB has to be rebuilt instead); downscaling to the project's
256 px WebP step is a separate, explicit decision, not a side effect of
normalizing.

Why `.glb` only: the upstream guidance is to pack a `.gltf` with gltf-pipeline
first (sdrangel 3D models README). Editing a multi-file glTF in place is exactly
the kind of half-migration this tool exists to prevent.
"""

import argparse
import json
import math
import os
import sys

import numpy as np
import trimesh

# Reuse the authoritative implementation: one rotation convention, one
# measurement routine, one GLB reader/writer.
from import_csl import ROOT, measure, read_glb, write_glb

# Source frame → project frame. Columns are the images of the source basis
# vectors, i.e. p_project = M @ p_source.
ROTATIONS = {
    # Y up already, nose on +X: yaw 180° about Y puts the nose on -X.
    "y-up": np.array([[-1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, -1.0]]),
    # Project convention already: identity, for re-running the centring/scale.
    "y-up-negx": np.eye(3),
    # FlightGear/Bluebell layout: X span, Y up, Z length, nose on +Z.
    # Ry(-90) maps +Z to -X and +X to +Z (this is import_csl.py's matrix).
    "z-up": np.array([[0.0, 0.0, -1.0], [0.0, 1.0, 0.0], [1.0, 0.0, 0.0]]),
}


def yaw_about_y(deg):
    t = math.radians(deg)
    c, s = math.cos(t), math.sin(t)
    return np.array([[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]])


def bounds_after(vertices, rotation):
    v = np.asarray(vertices, dtype=float) @ rotation.T
    lo, hi = v.min(0), v.max(0)
    return lo, hi, hi - lo


def build_matrix(rotation, scale, centre):
    a = rotation * scale
    t = -a @ centre
    return [
        float(a[0][0]), float(a[1][0]), float(a[2][0]), 0.0,
        float(a[0][1]), float(a[1][1]), float(a[2][1]), 0.0,
        float(a[0][2]), float(a[1][2]), float(a[2][2]), 0.0,
        float(t[0]), float(t[1]), float(t[2]), 1.0,
    ]


def image_bytes(gltf, bin_len):
    total, count = 0, 0
    for img in gltf.get("images", []) or []:
        bv = img.get("bufferView")
        total += int((gltf.get("bufferViews") or [{}])[bv].get("byteLength", 0)) if bv is not None else 0
        count += 1
    return count, total


def public_url(path):
    """`.../public/models/fr24/a.glb` → `/models/fr24/a.glb`, else None."""
    parts = os.path.abspath(path).replace(os.sep, "/").split("/")
    if "public" in parts:
        return "/" + "/".join(parts[parts.index("public") + 1 :])
    return None


def main():
    ap = argparse.ArgumentParser(
        description="Rotate/centre/scale an external GLB to the project convention and measure it.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("--in", dest="src", required=True, help="source .glb")
    ap.add_argument("--out", dest="dst", required=True, help="destination .glb")
    ap.add_argument(
        "--source",
        choices=sorted(ROTATIONS),
        default="z-up",
        help="source frame (z-up = FlightGear/Bluebell; y-up = nose +X; y-up-negx = already project frame)",
    )
    ap.add_argument("--yaw-deg", type=float, default=0.0, help="extra yaw about Y after the source rotation")
    ap.add_argument("--length-m", type=float, default=None, help="scale so the X length equals this, in metres")
    ap.add_argument("--span-m", type=float, default=None, help="scale so the Z span equals this, in metres")
    ap.add_argument("--label", default=None, help="human-readable type name for the meta block")
    ap.add_argument("--json", dest="meta", default=None, help="also write the meta block here")
    ap.add_argument("--dry-run", action="store_true", help="measure and print, write nothing")
    args = ap.parse_args()

    if not args.src.lower().endswith(".glb"):
        raise SystemExit(
            f"{args.src}: only .glb is accepted. Pack a .gltf first "
            "(gltf-pipeline -i scene.gltf -o model.glb), then re-run."
        )
    if args.length_m and args.span_m:
        raise SystemExit("--length-m and --span-m are mutually exclusive")

    gltf, bin_bytes = read_glb(open(args.src, "rb").read())
    # Geometry only: embedded PBR textures are not needed for rotation/centring
    # and can exhaust memory on large FR24 hulls.
    scene = trimesh.load(args.src, force="mesh", process=False, skip_materials=True)
    verts = np.asarray(scene.vertices, dtype=float)
    src_lo, src_hi = verts.min(0), verts.max(0)
    centre = (src_lo + src_hi) / 2.0

    rotation = ROTATIONS[args.source]
    if args.yaw_deg:
        rotation = yaw_about_y(args.yaw_deg) @ rotation

    lo, hi, dims = bounds_after(verts, rotation)
    scale = 1.0
    if args.length_m:
        if dims[0] <= 0:
            raise SystemExit("zero length after rotation; check --source/--yaw-deg")
        scale = args.length_m / float(dims[0])
    elif args.span_m:
        if dims[2] <= 0:
            raise SystemExit("zero span after rotation; check --source/--yaw-deg")
        scale = args.span_m / float(dims[2])
    if dims[0] < dims[2] and not args.span_m:
        print(
            f"WARN: X length {dims[0]:.1f} < Z span {dims[2]:.1f} after rotation — "
            "the nose may not be on X; re-check --source before shipping",
            file=sys.stderr,
        )

    mat4 = build_matrix(rotation, scale, centre)
    wrapper = len(gltf.get("nodes", []))
    gltf.setdefault("nodes", []).append(
        {
            "name": "GEV normalization wrapper",
            "matrix": mat4,
            "children": list(gltf["scenes"][gltf.get("scene", 0)].get("nodes", [])),
        }
    )
    gltf["scenes"][gltf.get("scene", 0)]["nodes"] = [wrapper]

    img_count, img_bytes = image_bytes(gltf, len(bin_bytes))
    summary = {
        "in": args.src,
        "out": args.dst,
        "source_frame": args.source,
        "yaw_deg": args.yaw_deg,
        "scale": round(scale, 6),
        "sourceDims": [round(float(x), 3) for x in (src_hi - src_lo)],
        "targetDims": [round(float(x) * scale, 3) for x in dims],
        "texturesKept": img_count,
        "textureBytes": img_bytes,
    }
    if args.label:
        summary["label"] = args.label

    if args.dry_run:
        print(json.dumps(summary, indent=2))
        return

    out_dir = os.path.dirname(os.path.abspath(args.dst))
    os.makedirs(out_dir, exist_ok=True)
    with open(args.dst, "wb") as fh:
        fh.write(write_glb(gltf, bin_bytes))

    stats = measure(args.dst)
    meta = {
        "url": public_url(args.dst),
        "bellyM": stats["bellyM"],
        "radiusM": stats["radiusM"],
        "dims": stats["dims"],
        "verts": stats["verts"],
        "faces": stats["faces"],
        "label": args.label,
        "normalizedBy": "tools/normalize_glb.py",
        "source": os.path.basename(args.src),
    }
    summary.update(meta)

    if args.meta:
        meta_dir = os.path.dirname(os.path.abspath(args.meta))
        os.makedirs(meta_dir, exist_ok=True)
        with open(args.meta, "w", encoding="utf8") as fh:
            json.dump(meta, fh, indent=2, ensure_ascii=False)
            fh.write("\n")

    print(json.dumps(summary, indent=2))
    if img_count:
        print(
            f"NOTE: {img_count} texture(s), {img_bytes} bytes kept as-is. "
            "Downscaling to 256 px WebP is a separate step (bufferView offsets change).",
            file=sys.stderr,
        )


if __name__ == "__main__":
    sys.exit(main())
