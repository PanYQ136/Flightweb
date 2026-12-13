#!/usr/bin/env python3
"""Import a Bluebell/SDRangel CSL airframe as a project-native GLB.

    python tools/import_csl.py A332 a330
    python tools/import_csl.py A318 a318 --subdir types

`--subdir` exists because `src/domain/aircraftType.js` looks for type-specific
hulls under `public/models/csl/types/`: without it the family hull and the type
hull end up in one directory and the type entries silently 404.

Why a script: 60 airframes are available in the same layout, and every one needs
the identical five steps — fetch the glTF + its shared .bin, drop the missing
livery texture reference, rotate to the project convention (Y-up, nose -X, Z
span), centre the bbox, and measure belly / radius / trail anchor. Hand-editing
21 of those is how mistakes get in.

Source: https://github.com/srcejon/sdrangel-3d-models (CC BY 4.0 repo, models
converted from Bluebell CSL, CC0 1.0). Only geometry is available upstream — the
`TEXTURE <airline>.dds` files are not published — so the imported model gets a
neutral base colour, not a livery.
"""
import json
import math
import re
import time
import os
import struct
import sys
import urllib.request

import numpy as np
import trimesh

REPO = "https://raw.githubusercontent.com/srcejon/sdrangel-3d-models/master"
API = "https://api.github.com/repos/srcejon/sdrangel-3d-models/contents"
DIRS = ["BB_Airbus_png", "BB_Boeing_png", "BB_Jets_png", "BB_Props_png", "BB_GA_png"]
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def api(url):
    req = urllib.request.Request(url, headers={"User-Agent": "gev-import"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def fetch(url, retries=5):
    """GitHub closes anonymous connections under burst load; back off and retry."""
    last = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "gev-import"})
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.read()
        except Exception as exc:  # noqa: BLE001 - network flake, retry then re-raise
            last = exc
            time.sleep(2 + attempt * 3)
    raise last


def scrape_dir(d, type_code):
    """Fallback when the REST API is rate-limited: read the HTML tree page."""
    url = f"https://github.com/srcejon/sdrangel-3d-models/tree/master/{d}/{type_code}"
    html = fetch(url).decode("utf8", "ignore")
    names = sorted(set(re.findall(rf"{type_code}_[A-Za-z0-9]+\.(?:gltf|bin|png)", html)))
    if not names:
        return None
    return [{"name": n} for n in names]


def find_type_dir(type_code):
    for d in DIRS:
        try:
            entries = api(f"{API}/{d}/{type_code}")
            if isinstance(entries, list):
                return d, entries
        except Exception:
            pass
        scraped = scrape_dir(d, type_code)
        if scraped:
            return d, scraped
    raise SystemExit(f"type {type_code} not found in any BB_* dir")


def read_glb(buf):
    magic, version, total = struct.unpack("<III", buf[:12])
    assert magic == 0x46546C67 and version == 2
    offset = 12
    js, bin_ = None, b""
    while offset < total:
        length, ctype = struct.unpack("<II", buf[offset : offset + 8])
        data = buf[offset + 8 : offset + 8 + length]
        if ctype == 0x4E4F534A:
            js = json.loads(data.decode("utf8").rstrip("\x00 "))
        elif ctype == 0x004E4942:
            bin_ = data
        offset += 8 + length
    return js, bin_


def write_glb(js, bin_):
    jb = json.dumps(js, separators=(",", ":")).encode("utf8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    bb = bin_ + b"\x00" * ((4 - len(bin_) % 4) % 4)
    out = struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(jb) + 8 + len(bb))
    out += struct.pack("<II", len(jb), 0x4E4F534A) + jb
    out += struct.pack("<II", len(bb), 0x004E4942) + bb
    return out


def profile_segments(v, f):
    segs = []
    for tri in v[f]:
        pts = []
        for e in range(3):
            a, b = tri[e], tri[(e + 1) % 3]
            if abs(a[2]) < 1e-9:
                pts.append(a)
            if (a[2] < 0 < b[2]) or (a[2] > 0 > b[2]):
                s = a[2] / (a[2] - b[2])
                pts.append(a + (b - a) * s)
        if len(pts) >= 2:
            segs.append((pts[0], pts[1]))
    return segs


def closest_on(segs, target):
    best, best_d = None, 1e9
    for a, b in segs:
        ab = b - a
        den = float(ab @ ab)
        s = 0.0 if den == 0 else max(0.0, min(1.0, float((target - a) @ ab / den)))
        q = a + ab * s
        d = float(np.linalg.norm(target - q))
        if d < best_d:
            best, best_d = q, d
    return best


def measure(path):
    # Measurement needs geometry only. Loading embedded PBR textures here can
    # exhaust memory on the larger FR24 hulls (A350/A340) for no benefit.
    m = trimesh.load(path, force="mesh", process=False, skip_materials=True)
    v, f = m.vertices, m.faces
    lo, hi = v.min(0), v.max(0)
    dims = hi - lo
    radius = 0.5 * math.sqrt(float(dims[0] ** 2 + dims[1] ** 2 + dims[2] ** 2))
    anchor = closest_on(profile_segments(v, f), np.array([hi[0], lo[1], 0.0]))
    return {
        "dims": [round(float(x), 3) for x in dims],
        "bellyM": round(float(abs(lo[1])), 4),
        "radiusM": round(radius, 4),
        "anchor": [round(float(x), 5) for x in (anchor - (lo + hi) / 2)],
        "verts": int(len(v)),
        "faces": int(len(f)),
    }


def main():
    argv = sys.argv[1:]
    subdir = None
    if "--subdir" in argv:
        i = argv.index("--subdir")
        if i + 1 >= len(argv):
            raise SystemExit("--subdir needs a directory name")
        subdir = argv[i + 1]
        del argv[i : i + 2]
    if len(argv) < 2:
        raise SystemExit("usage: python tools/import_csl.py <TYPE> <family> [--subdir <dir>]")
    type_code, family = argv[0].upper(), argv[1]
    out_dir = os.path.join(ROOT, "public", "models", "csl")
    if subdir:
        out_dir = os.path.join(out_dir, subdir)
    os.makedirs(out_dir, exist_ok=True)
    tmp = os.path.join(ROOT, "_import_tmp")
    os.makedirs(tmp, exist_ok=True)

    bb_dir, entries = find_type_dir(type_code)
    gltf_name = next(e["name"] for e in entries if e["name"].endswith(".gltf"))
    base = f"{REPO}/{bb_dir}/{type_code}"
    gltf = json.loads(fetch(f"{base}/{gltf_name}").decode("utf8"))

    bin_name = gltf["buffers"][0]["uri"]
    bin_bytes = fetch(f"{base}/{bin_name}")

    # Load in the source frame (trimesh resolves node transforms).
    local_gltf = os.path.join(tmp, f"{type_code}.gltf")
    with open(local_gltf, "w", encoding="utf8") as fh:
        json.dump(gltf, fh)
    with open(os.path.join(tmp, bin_name), "wb") as fh:
        fh.write(bin_bytes)
    scene = trimesh.load(local_gltf, force="mesh", process=False)
    lo, hi = scene.bounds
    centre = (lo + hi) / 2
    dims = hi - lo
    # Source frame: X span, Y up, Z length. Project: X length (nose -X), Z span.
    rot = np.array([[0.0, 0.0, -1.0], [0.0, 1.0, 0.0], [1.0, 0.0, 0.0]])  # Ry(-90): nose to -X
    t = -rot @ centre
    if dims[2] < dims[0]:  # length is not on Z — leave a loud trail
        print(f"WARN {type_code}: span {dims[0]:.1f} > length {dims[2]:.1f}, check axis")

    # Strip every texture: upstream ships no images, and a dangling uri is a 404
    # that makes Cesium fail the whole model.
    gltf.pop("images", None)
    gltf.pop("textures", None)
    gltf.pop("samplers", None)
    for mat in gltf.get("materials", []):
        pbr = mat.setdefault("pbrMetallicRoughness", {})
        pbr.pop("baseColorTexture", None)
        pbr["baseColorFactor"] = [0.93, 0.95, 0.97, 1.0]
        pbr["metallicFactor"] = 0.15
        pbr["roughnessFactor"] = 0.55

    mat4 = [
        rot[0][0], rot[1][0], rot[2][0], 0.0,
        rot[0][1], rot[1][1], rot[2][1], 0.0,
        rot[0][2], rot[1][2], rot[2][2], 0.0,
        float(t[0]), float(t[1]), float(t[2]), 1.0,
    ]
    wrapper = len(gltf["nodes"])
    gltf["nodes"].append(
        {"name": "GEV csl orientation wrapper", "matrix": mat4,
         "children": list(gltf["scenes"][gltf.get("scene", 0)].get("nodes", []))}
    )
    gltf["scenes"][gltf.get("scene", 0)]["nodes"] = [wrapper]
    gltf["buffers"] = [{"byteLength": len(bin_bytes)}]

    out_path = os.path.join(out_dir, f"{family}.glb")
    with open(out_path, "wb") as fh:
        fh.write(write_glb(gltf, bin_bytes))

    stats = measure(out_path)
    print(json.dumps({"type": type_code, "family": family, "file": out_path, **stats}, indent=2))


if __name__ == "__main__":
    main()
