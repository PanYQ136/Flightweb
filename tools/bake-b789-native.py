"""Build the four B789 native-atlas liveries on the 787-9 hull.

X-CSL paints one fuselage row per side, and the row for the opposing side is a
horizontal mirror of it. Cesium cannot mirror-sample, so each atlas needs the
title block (or the whole fuselage row) reflected back before baking.
"""
import os
import trimesh
from PIL import Image
from trimesh.visual.texture import TextureVisuals

SRC = r"D:\System\文档\Doubao\flight-web-fix-20261129\xcsl-probe\B789"
OUT = r"D:\System\文档\Doubao\flight-web-fix-20261129\csl-probe\final"
HULL = r"D:\FlightWeb\flight-web\public\models\liveries\b789\HVN.glb"
os.makedirs(OUT, exist_ok=True)

# Rect patches: flip the title block horizontally so the reversed row reads right.
RECTS = {
    "BAW": [(120, 45, 470, 105), (140, 200, 480, 260)],
    "UAL": [(210, 85, 465, 130), (210, 172, 465, 215)],
    "CSN": [(355, 145, 1215, 210), (355, 340, 790, 410)],
}
# Whole-row mirrors: the row is a mirror copy of the side it paints.
ROWS = {
    "QTR": [(0.0, 0.17), (0.17, 0.34)],
}


def patch(code, img):
    W, H = img.size
    for x0, y0, x1, y1 in RECTS.get(code, []):
        img.paste(img.crop((x0, y0, x1, y1)).transpose(Image.FLIP_LEFT_RIGHT), (x0, y0, x1, y1))
    for a, b in ROWS.get(code, []):
        y0, y1 = int(H * a), int(H * b)
        img.paste(img.crop((0, y0, W, y1)).transpose(Image.FLIP_LEFT_RIGHT), (0, y0))
    return img


def main():
    base = trimesh.load(HULL, force="mesh", process=False, skip_materials=False)
    for code in ("BAW", "CSN", "QTR", "UAL"):
        img = Image.open(os.path.join(SRC, code + ".png")).convert("RGBA")
        img = patch(code, img)
        mesh = trimesh.Trimesh(
            vertices=base.vertices, faces=base.faces,
            visual=TextureVisuals(uv=base.visual.uv, image=img), process=False,
        )
        path = os.path.join(OUT, f"{code}.glb")
        mesh.export(path, file_type="glb")
        print(path, os.path.getsize(path))


if __name__ == "__main__":
    main()
