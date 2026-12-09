#!/usr/bin/env python3
"""Replace one embedded GLB image with an external file, keeping geometry/UV.

Usage:
    python apply-texture.py <target.glb> <image-index> <image-path> [--apply]

Without --apply it only reports the planned change. A .bak copy is created next
to the target and removed after the rewritten GLB validates.
"""
import os
import shutil
import sys

from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from importlib import import_module

restore = import_module("restore-original-textures")


def main():
    target, idx, src = sys.argv[1], int(sys.argv[2]), sys.argv[3]
    apply = "--apply" in sys.argv
    js, bn = restore.load_glb(target)
    imgs = restore.image_list(js, bn, os.path.dirname(target))
    old = imgs[idx]
    data = open(src, "rb").read()
    im = Image.open(src)
    mime = Image.MIME.get(im.format or "", "image/png")
    print(f"target={os.path.basename(target)} image#{idx} {old['w']}x{old['h']} -> {im.size[0]}x{im.size[1]} ({mime})")
    if not apply:
        return
    out, _ = restore.rebuild(js, bn, {idx: (data, mime)})
    bak = target + ".bak"
    shutil.copy2(target, bak)
    tmp = target + ".tmp"
    open(tmp, "wb").write(out)
    vj, vb = restore.load_glb(tmp)
    vimgs = restore.image_list(vj, vb, os.path.dirname(tmp))
    ok = len(vimgs) == len(imgs) and vimgs[idx]["w"] == im.size[0] and vimgs[idx]["h"] == im.size[1]
    if not ok:
        os.remove(tmp)
        print("VALIDATE FAILED, target untouched")
        return
    shutil.move(tmp, target)
    os.remove(bak)
    print("applied, sizes now:", [(x["w"], x["h"]) for x in vimgs])


if __name__ == "__main__":
    main()
