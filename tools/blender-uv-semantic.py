import bpy, math, os, json, statistics
from mathutils import Vector

GLB = r"D:\FlightWeb\flight-web\public\models\fsltl\a320\a320-wide.glb.bak"
OUTGLB = r"D:\FlightWeb\03-生产源料\fsltl-work\a320_sem1.glb"
TEX = r"D:\FlightWeb\03-生产源料\fsltl-work\cca4096.png"
OUTDIR = r"D:\FlightWeb\03-生产源料\fsltl-work\blrender"
os.makedirs(OUTDIR, exist_ok=True)

# ---- 图集矩形（1024 坐标实测，v = 1 - y/1024）----
# 右舷机身带（正向英文 AIR CHINA）  y 182..307
RV_TOP, RV_BOT = 0.8101, 0.7446
# 左舷机身带（正向中文 中国国际航空公司） y 471..573
LV_TOP, LV_BOT = 0.5410, 0.4678
# 机身纵向 U：图集机身带 x 135..865
U0, U1 = 0.130, 0.655
R_MAX = 3.3          # 机身筒体半径阈值（相对轴线）
RIGHT_SIGN = -1.0    # -Y 为右舷（机头=+X，右=前×上=-Y）

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=GLB)
objs = [o for o in bpy.data.objects if o.type == 'MESH']


def wspan(o, ax):
    vs = [o.matrix_world @ Vector(c) for c in o.bound_box]
    return max(v[ax] for v in vs) - min(v[ax] for v in vs)


# 机身 = X 跨度最大且 Y 跨度 < 16 的物体
cand = [o for o in objs if wspan(o, 0) > 30 and wspan(o, 1) < 16]
body = max(cand, key=lambda o: wspan(o, 0)) if cand else max(objs, key=lambda o: wspan(o, 0))
print("BODY", body.name, wspan(body, 0), wspan(body, 1), wspan(body, 2))

me = body.data
mw = body.matrix_world
vs = [mw @ v.co for v in me.vertices]
xmin = min(v.x for v in vs); xmax = max(v.x for v in vs)
xlen = xmax - xmin

# 机身中段截面圆心
mid = [v for v in vs if abs(v.x - (xmin + xlen * 0.35)) < 3.0]
cy = statistics.median([v.y for v in mid])
cz = statistics.median([v.z for v in mid])
print("AXIS cy=%.3f cz=%.3f x[%.2f..%.2f]" % (cy, cz, xmin, xmax))

uvl = me.uv_layers[0].data
nm = mw.to_3x3()

n_body = 0
n_fin = 0
pi_ = math.pi
FIN_Z0, FIN_Z1 = 99.0, 99.0   # 垂尾暂不映射：凤凰区坐标未对齐，保留原UV更干净
FIN_XMAX = -8.0
for poly in me.polygons:
    cen = mw @ poly.center
    right = ((cen.y - cy) * RIGHT_SIGN >= 0)
    if cen.z > FIN_Z0 and cen.x < FIN_XMAX:
        for li in poly.loop_indices:
            vi = me.loops[li].vertex_index
            wv = mw @ me.vertices[vi].co
            tz = max(0.0, min(1.0, (wv.z - FIN_Z0) / (FIN_Z1 - FIN_Z0)))
            tx = max(0.0, min(1.0, (FIN_XMAX - wv.x) / (FIN_XMAX - xmin)))
            if right:
                u = 0.771 + tx * 0.108
                v = 0.209 - tz * 0.137
            else:
                u = 0.137 + tx * 0.117
                v = 0.219 - tz * 0.147
            uvl[li].uv = (u, v)
        n_fin += 1
        continue
    r = math.hypot(cen.y - cy, cen.z - cz)
    if r > R_MAX:
        continue
    for li in poly.loop_indices:
        vi = me.loops[li].vertex_index
        wv = mw @ me.vertices[vi].co
        dy = wv.y - cy
        dz = wv.z - cz
        phi = math.degrees(math.atan2(dy * RIGHT_SIGN, dz)) % 360.0
        t = max(0.0, min(1.0, (xmax - wv.x) / xlen))   # 机头(+X) -> t=0
        if right:
            v = RV_TOP + (phi / 180.0) * (RV_BOT - RV_TOP)
            u = U1 - t * (U1 - U0)
        else:
            ph2 = (360.0 - phi) % 360.0   # 折叠到0-180：顶->0 底->180
            v = RV_TOP + (ph2 / 180.0) * (RV_BOT - RV_TOP)
            u = U0 + t * (U1 - U0)          # 左舷：共用右舷带，U 同向
        uvl[li].uv = (u, v)
    n_body += 1
me.update()
print("BODY_FACES_REMAP", n_body, "FIN", n_fin, "of", len(me.polygons))

bpy.ops.export_scene.gltf(filepath=OUTGLB, export_format='GLB', use_selection=False)
print("EXPORTED", OUTGLB)


def render(glb, tex, outpng, side, ortho, loc_y_extra=0.0):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=glb)
    o2 = [o for o in bpy.data.objects if o.type == 'MESH']
    img = bpy.data.images.load(tex)
    mat = bpy.data.materials.new("t"); mat.use_nodes = True
    nt = mat.node_tree; nt.nodes.clear()
    o1 = nt.nodes.new("ShaderNodeOutputMaterial"); b = nt.nodes.new("ShaderNodeBsdfPrincipled")
    tx = nt.nodes.new("ShaderNodeTexImage"); tx.image = img
    uvn = nt.nodes.new("ShaderNodeUVMap"); uvn.uv_map = "UVMap"
    nt.links.new(uvn.outputs[0], tx.inputs[0]); nt.links.new(tx.outputs[0], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = 0.55
    nt.links.new(b.outputs[0], o1.inputs[0])
    for o in o2:
        o.data.materials.clear(); o.data.materials.append(mat)
    mn = Vector((1e9,) * 3); mx = Vector((-1e9,) * 3)
    for o in o2:
        for c in o.bound_box:
            w = o.matrix_world @ Vector(c)
            for i in range(3):
                mn[i] = min(mn[i], w[i]); mx[i] = max(mx[i], w[i])
    ctr = (mn + mx) / 2; dims = mx - mn
    cd = bpy.data.cameras.new("c"); cam = bpy.data.objects.new("c", cd)
    bpy.context.scene.collection.objects.link(cam)
    cd.type = 'ORTHO'; cd.ortho_scale = ortho
    cam.location = (ctr.x, ctr.y + side * 40.0, ctr.z + 0.3)
    d = ctr - cam.location
    cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
    bpy.context.scene.camera = cam
    for ang, en in [((math.radians(55), 0, math.radians(35)), 3.5), ((math.radians(65), 0, math.radians(-130)), 2.5)]:
        sd = bpy.data.lights.new("s", type='SUN'); sd.energy = en
        so = bpy.data.objects.new("s", sd); bpy.context.scene.collection.objects.link(so)
        so.rotation_euler = ang
    w = bpy.context.scene.world or bpy.data.worlds.new("w")
    bpy.context.scene.world = w; w.use_nodes = True
    w.node_tree.nodes["Background"].inputs[0].default_value = (0.09, 0.10, 0.12, 1)
    w.node_tree.nodes["Background"].inputs[1].default_value = 2.0
    sc = bpy.context.scene
    sc.render.engine = 'BLENDER_EEVEE'
    sc.render.resolution_x = 2000; sc.render.resolution_y = 780
    sc.render.image_settings.file_format = 'PNG'
    sc.render.filepath = outpng
    bpy.ops.render.render(write_still=True)


render(OUTGLB, TEX, os.path.join(OUTDIR, "S1_R.png"), 1, 41.0)
render(OUTGLB, TEX, os.path.join(OUTDIR, "S1_L.png"), -1, 41.0)
print("ALL_DONE")









