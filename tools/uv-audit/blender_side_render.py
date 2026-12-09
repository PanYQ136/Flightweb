# -*- coding: utf-8 -*-
"""Blender 2.92 headless：六向正交出图 + UV 绕向统计（与模型轴向无关）。

不猜机型轴向：固定拍 +X/-X/+Y/-Y/+Z/-Z 六个方向各一张，侧视必在其中两张。
比例用 XY 两轴 2%~98% 分位范围（忽略起落架等摆姿零件对 Z 的污染），中心用中位数。
"""
import json
import pathlib
import sys

import bpy
import mathutils

sys.path.append(str(pathlib.Path(r"D:\Blender292\2.92\scripts\addons")))
import io_msfs_gltf as m  # noqa: E402

argv = sys.argv[sys.argv.index("--") + 1:]
GLTF = pathlib.Path(argv[0])
PNGDIR = pathlib.Path(argv[1])
PREFIX = pathlib.Path(argv[2])
UVJSON = pathlib.Path(argv[3])

bpy.ops.wm.read_factory_settings(use_empty=True)
logs = []
m.import_msfs_gltf(
    bpy.context, GLTF, lambda lv, msg: logs.append("%s:%s" % ("".join(sorted(lv)), msg)),
    False, True, None, None, PNGDIR, None,
)
bpy.context.view_layer.update()

meshes = [o for o in bpy.data.objects if o.type == "MESH"]


def uv_sign_stats(obj):
    me = obj.data
    uv = me.uv_layers.active
    if uv is None:
        return None
    pos = neg = zero = 0
    data = uv.data
    for poly in me.polygons:
        idx = list(poly.loop_indices)
        if len(idx) < 3:
            continue
        u0, v0 = data[idx[0]].uv
        u1, v1 = data[idx[1]].uv
        u2, v2 = data[idx[2]].uv
        area = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0)
        if area > 1e-12:
            pos += 1
        elif area < -1e-12:
            neg += 1
        else:
            zero += 1
    total = pos + neg
    return {"pos": pos, "neg": neg, "zero": zero,
            "neg_ratio": round(neg / total, 4) if total else None}


stats = {}
tot_pos = tot_neg = 0
for o in meshes:
    s = uv_sign_stats(o)
    if not s:
        continue
    tot_pos += s["pos"]
    tot_neg += s["neg"]
    if s["neg"] + s["pos"] > 200:
        stats[o.name] = s

pts = []
for o in meshes:
    mw = o.matrix_world
    pts.extend([mw @ v.co for v in o.data.vertices])
if not pts:
    raise SystemExit("no vertices")

srt = [sorted(c[i] for c in pts) for i in range(3)]
n = len(pts)
med = [srt[i][n // 2] for i in range(3)]
lo = [srt[i][int(n * 0.02)] for i in range(3)]
hi = [srt[i][int(min(n - 1, n * 0.98))] for i in range(3)]
center = mathutils.Vector(med)
ext_xy = max(hi[0] - lo[0], hi[1] - lo[1], 1.0)
ext_z = max(hi[2] - lo[2], 1.0)
diag = max(mathutils.Vector((ext_xy, ext_xy, ext_z)).length, 1.0)

scene = bpy.context.scene
sun_data = bpy.data.lights.new("Sun", "SUN")
sun_data.energy = 3.2
sun = bpy.data.objects.new("Sun", sun_data)
bpy.context.collection.objects.link(sun)
sun.rotation_euler = (0.9, 0.15, 0.5)

world = bpy.data.worlds.new("W")
world.use_nodes = True
world.node_tree.nodes["Background"].inputs[0].default_value = (0.45, 0.52, 0.6, 1)
world.node_tree.nodes["Background"].inputs[1].default_value = 1.0
scene.world = world

scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = 12
scene.render.resolution_x = 1000
scene.render.resolution_y = 420
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.compression = 70

up = mathutils.Vector((0, 0, 1))
views = [("px", mathutils.Vector((1, 0, 0))), ("nx", mathutils.Vector((-1, 0, 0))),
         ("py", mathutils.Vector((0, 1, 0))), ("ny", mathutils.Vector((0, -1, 0))),
         ("pz", mathutils.Vector((0, 0, 1))), ("nz", mathutils.Vector((0, 0, -1)))]


def look_at(cam, loc, tgt, upv):
    z = (loc - tgt).normalized()
    x = upv.cross(z)
    if x.length < 1e-5:
        x = mathutils.Vector((1, 0, 0)).cross(z)
    x.normalize()
    y = z.cross(x)
    cam.matrix_world = mathutils.Matrix.Translation(loc) @ mathutils.Matrix((x, y, z)).transposed().to_4x4()


def silhouette(vec, ortho0):
    """Workbench 透明底试拍，返回剪影包围盒与换算比例。"""
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.film_transparent = True
    scene.render.resolution_x = 500
    scene.render.resolution_y = 350
    scene.render.image_settings.color_mode = "RGBA"
    cam_data = bpy.data.cameras.new("Q")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = ortho0
    cam_data.clip_end = diag * 30
    cam = bpy.data.objects.new("Q", cam_data)
    bpy.context.collection.objects.link(cam)
    loc = center + vec * (diag * 2.2)
    cam.location = loc
    look_at(cam, loc, center, up)
    scene.camera = cam
    scene.render.filepath = str(TMP)
    bpy.ops.render.render(write_still=True)
    bpy.data.objects.remove(cam, do_unlink=True)
    import numpy as np
    img = bpy.data.images.load(str(TMP))
    w, h = img.size
    arr = np.array(img.pixels[:], dtype="f4").reshape(h, w, 4)
    bpy.data.images.remove(img)
    mask = arr[:, :, 3] > 0.05
    ys, xs = np.where(mask)
    if len(xs) == 0:
        return None
    return {"cx": (xs.min() + xs.max()) / 2.0, "cy": (ys.min() + ys.max()) / 2.0,
            "w": float(xs.max() - xs.min() + 1), "h": float(ys.max() - ys.min() + 1),
            "wpp": ortho0 / float(w), "iw": float(w), "ih": float(h)}


TMP = PREFIX.parent / "_quick.png"
rendered = []
for tag, vec in views:
    sil = silhouette(vec, diag * 1.7)
    if sil is None:
        continue
    right = up.cross(vec).normalized()
    tgt = center + right * ((sil["cx"] - sil["iw"] / 2.0) * sil["wpp"]) + up * ((sil["ih"] / 2.0 - sil["cy"]) * sil["wpp"])
    sw, sh = sil["w"] * sil["wpp"], sil["h"] * sil["wpp"]
    ortho = max(sw * 1.09, sh * (1000.0 / 420.0) * 1.09)

    scene.render.engine = "CYCLES"
    scene.render.film_transparent = False
    scene.render.resolution_x = 1000
    scene.render.resolution_y = 420
    scene.render.image_settings.color_mode = "RGB"
    cam_data = bpy.data.cameras.new("Cam" + tag)
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = ortho
    cam_data.clip_end = diag * 30
    cam = bpy.data.objects.new("Cam" + tag, cam_data)
    bpy.context.collection.objects.link(cam)
    loc = tgt + vec * (diag * 2.2)
    cam.location = loc
    look_at(cam, loc, tgt, up)
    scene.camera = cam
    out = pathlib.Path(str(PREFIX) + "_%s.png" % tag)
    scene.render.filepath = str(out)
    bpy.ops.render.render(write_still=True)
    rendered.append({"view": tag, "file": str(out), "ortho": round(ortho, 2),
                     "bytes": out.stat().st_size if out.exists() else 0})

summary = {
    "gltf": str(GLTF),
    "objects": len(meshes),
    "verts": sum(len(o.data.vertices) for o in meshes),
    "frame": {"ext_xy": round(ext_xy, 2), "ext_z": round(ext_z, 2), "ortho": round(ext_xy * 1.28, 2)},
    "uv": {
        "pos": tot_pos,
        "neg": tot_neg,
        "neg_ratio": round(tot_neg / (tot_pos + tot_neg), 4) if (tot_pos + tot_neg) else None,
        "worst_objects": sorted(
            ({"name": k, "neg_ratio": v["neg_ratio"]} for k, v in stats.items()),
            key=lambda x: -(x["neg_ratio"] or 0),
        )[:5],
    },
    "renders": rendered,
    "errors": [x for x in logs if x.startswith("ERROR")][:5],
}
UVJSON.parent.mkdir(parents=True, exist_ok=True)
UVJSON.write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
print("SIDE_RENDER_DONE", json.dumps({"objs": summary["objects"], "uv_neg": summary["uv"]["neg_ratio"]}))
