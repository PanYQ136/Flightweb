#!/usr/bin/env python3
"""Extract every embedded/sidecar texture from downloaded model packages.

Usage:
    python extract-source-textures.py <input-dir> [<input-dir> ...] --out <dir>

Supports .glb, .gltf, .zip and loose image folders. Output layout:
    <out>/<package-stem>/<image-name>.<ext>
    <out>/<package-stem>/index.json
The index records every image's pixel size so the restore step can pick the
largest copy without guessing.
"""
import argparse
import json
import os
import re
import struct
import zipfile
from io import BytesIO

from PIL import Image

IMG_EXT = {".png", ".jpg", ".jpeg", ".webp", ".tga", ".bmp"}
MAGIC = {b"\x89PNG\r\n\x1a\n": ".png", b"\xff\xd8\xff": ".jpg", b"RIFF": ".webp", b"BM": ".bmp"}


def safe(name: str) -> str:
    name = os.path.basename(name.replace("\\", "/"))
    name = re.sub(r"[^0-9A-Za-z._\-\u4e00-\u9fff]+", "_", name)
    return name or "image"


def save_image(out_dir: str, name: str, data: bytes, index: list, origin: str):
    try:
        im = Image.open(BytesIO(data))
        w, h = im.size
        fmt = (im.format or "").lower()
    except Exception:
        return None
    ext = ".png" if fmt == "png" else ".jpg" if fmt in ("jpeg", "jpg") else f".{fmt}" if fmt else ".bin"
    base = os.path.splitext(safe(name))[0] or "image"
    path = os.path.join(out_dir, base + ext)
    n = 1
    while os.path.exists(path):
        path = os.path.join(out_dir, f"{base}_{n}{ext}")
        n += 1
    with open(path, "wb") as f:
        f.write(data)
    index.append({"file": os.path.basename(path), "width": w, "height": h, "bytes": len(data), "origin": origin})
    return path


def load_glb(path: str):
    d = open(path, "rb").read()
    if d[:4] != b"glTF":
        return None
    off = 12
    jl, _ = struct.unpack_from("<II", d, off); off += 8
    js = json.loads(d[off:off + jl]); off += jl
    bl, _ = struct.unpack_from("<II", d, off); off += 8
    bn = d[off:off + bl]
    return js, bn


def extract_glb(path: str, out_dir: str, index: list):
    loaded = load_glb(path)
    if not loaded:
        return
    js, bn = loaded
    for i, im in enumerate(js.get("images") or []):
        bv = im.get("bufferView")
        if not isinstance(bv, int):
            continue
        v = js["bufferViews"][bv]
        data = bn[v.get("byteOffset", 0):v.get("byteOffset", 0) + v["byteLength"]]
        save_image(out_dir, f"{os.path.splitext(os.path.basename(path))[0]}_img{i}", data,
                   index, f"{os.path.basename(path)}#image{i}")


def extract_gltf(path: str, out_dir: str, index: list):
    base = os.path.dirname(path)
    js = json.load(open(path, "r", encoding="utf-8"))
    for i, im in enumerate(js.get("images") or []):
        uri = im.get("uri", "")
        if uri.startswith("data:"):
            import base64
            data = base64.b64decode(uri.split(",", 1)[1])
            save_image(out_dir, f"gltf_img{i}", data, index, f"{os.path.basename(path)}#image{i}")
        elif uri:
            p = os.path.join(base, uri.replace("/", os.sep))
            if os.path.exists(p):
                save_image(out_dir, os.path.basename(p), open(p, "rb").read(), index, p)


def extract_zip(path: str, out_dir: str, index: list):
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            ext = os.path.splitext(info.filename)[1].lower()
            if ext not in IMG_EXT:
                continue
            save_image(out_dir, os.path.basename(info.filename), z.read(info), index,
                       f"{os.path.basename(path)}:{info.filename}")


def extract_folder(folder: str, out_dir: str, index: list):
    for name in os.listdir(folder):
        p = os.path.join(folder, name)
        if os.path.isfile(p) and os.path.splitext(name)[1].lower() in IMG_EXT:
            save_image(out_dir, name, open(p, "rb").read(), index, p)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("inputs", nargs="+")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    summary = []
    for inp in args.inputs:
        if not os.path.exists(inp):
            continue
        for root, _, files in os.walk(inp):
            for fn in files:
                p = os.path.join(root, fn)
                ext = os.path.splitext(fn)[1].lower()
                if ext not in {".glb", ".gltf", ".zip"}:
                    continue
                stem = os.path.splitext(fn)[0]
                out_dir = os.path.join(args.out, safe(stem))
                os.makedirs(out_dir, exist_ok=True)
                index = []
                try:
                    if ext == ".glb":
                        extract_glb(p, out_dir, index)
                    elif ext == ".gltf":
                        extract_gltf(p, out_dir, index)
                    elif ext == ".zip":
                        extract_zip(p, out_dir, index)
                    else:
                        extract_folder(root, out_dir, index)
                except Exception as exc:  # keep going on a broken package
                    index.append({"error": str(exc), "origin": p})
                if index:
                    json.dump(index, open(os.path.join(out_dir, "index.json"), "w", encoding="utf-8"),
                              ensure_ascii=False, indent=1)
                    summary.append({"package": p, "out": out_dir, "images": index})
    print(json.dumps(summary, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
