import bpy, bmesh, json, math, sys, os
from mathutils import Vector, Matrix

# 用法: blender --background --python blender_flap_hinge_generic.py -- --profile xxx.profile.json
argv = sys.argv[sys.argv.index('--') + 1:]
profile_path = argv[1] if len(argv) > 1 else os.environ.get('FLAP_PROFILE')
if not profile_path:
    raise SystemExit('missing --profile')

profile = json.load(open(profile_path, encoding='utf-8'))
SRC = profile['source']
OUT = profile['output']
META = profile['meta']
OPT = profile.get('options', {})

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC)
bpy.context.view_layer.update()

def find(name):
    exact = next((o for o in bpy.data.objects if o.name == name), None)
    if exact: return exact
    pref = name.split('_anim_')[0]
    hits = [o for o in bpy.data.objects if o.name.startswith(pref)]
    return hits[0] if hits else None

def mesh_descendants(o):
    out = []
    def walk(x):
        if x.type == 'MESH': out.append(x)
        for c in x.children: walk(c)
    walk(o)
    return out

def bbox(o):
    pts = [o.matrix_world @ Vector(c) for c in o.bound_box]
    return (Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts))),
            Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts))))

def fit_line(pts):
    n = len(pts)
    mx = sum(p[0] for p in pts) / n
    my = sum(p[1] for p in pts) / n
    mz = sum(p[2] for p in pts) / n
    sxx = sum((p[0] - mx) ** 2 for p in pts)
    sxy = sum((p[0] - mx) * (p[1] - my) for p in pts)
    sxz = sum((p[0] - mx) * (p[2] - mz) for p in pts)
    a = sxy / sxx if sxx else 0.0
    c = sxz / sxx if sxx else 0.0
    return a, my - a * mx, c, mz - c * mx, mx, my, mz

def fit_panel(o):
    pts = [o.matrix_world @ v.co for v in o.data.vertices]
    xs = [p.x for p in pts]
    mnx, mxx = min(xs), max(xs)
    bins = {}
    for p in pts:
        k = int((p.x - mnx) / max(1e-6, mxx - mnx) * 28)
        k = min(27, max(0, k))
        if k not in bins or p.y < bins[k].y: bins[k] = p
    le = [bins[k] for k in sorted(bins)]
    a, b, c, d, mx, my, mz = fit_line([(p.x, p.y, p.z) for p in le])
    axis = Vector((1.0, a, c)); axis.normalize()
    hinge = Vector((mx, a * mx + b, c * mx + d))
    centroid = sum(pts, Vector()) / len(pts)
    chord = centroid - hinge
    chord = chord - axis * chord.dot(axis)
    chord.normalize()
    if chord.y < 0: chord = -chord
    hinge = hinge - chord * float(OPT.get('hingeForward', 0.16))
    up = axis.cross(chord); up.normalize()
    te = max(pts, key=lambda p: p.y)
    rel = te - hinge
    drop = (Matrix.Rotation(math.radians(5), 3, axis) @ rel).z - rel.z
    sign = -1 if drop < 0 else 1
    return {'a': a, 'b': b, 'c': c, 'd': d, 'axis': axis, 'chord': chord, 'up': up, 'hinge': hinge, 'sign': sign,
            'minx': mnx, 'maxx': mxx, 'centroid': centroid}

panels = []
missing = []
for cfg in profile['panels']:
    root = find(cfg['node'])
    if not root:
        missing.append(cfg['node']); continue
    meshes = mesh_descendants(root)
    if not meshes:
        missing.append(cfg['node']); continue
    mesh_obj = meshes[0]
    fit = fit_panel(mesh_obj)
    center = (bbox(mesh_obj)[0] + bbox(mesh_obj)[1]) * 0.5
    side = cfg.get('side') or ('R' if center.x > 0 else 'L')
    fit.update({
        'root': root, 'mesh': mesh_obj, 'group': cfg['group'], 'side': side,
        'maxDeg': cfg.get('maxDeg', 25), 'maxTranslate': cfg.get('maxTranslate', 0.10),
    })
    panels.append(fit)
    print('FIT', cfg['group'], side, cfg['node'], 'mesh=', mesh_obj.name)

# 机翼后缘切割：只在 profile 显式列出机翼网格时启用，避免误伤未知模型
def hinge_at(fit, x):
    return Vector((x, fit['a'] * x + fit['b'], fit['c'] * x + fit['d']))

def cut_wing(o, fits):
    if not o: return 0
    me = o.data; bm = bmesh.new(); bm.from_mesh(me)
    bm.faces.ensure_lookup_table()
    planes = []
    for fit in fits:
        midx = (fit['minx'] + fit['maxx']) * 0.5
        planes.append((hinge_at(fit, midx), fit['chord']))
    for co, no in planes:
        geom = bm.verts[:] + bm.edges[:] + bm.faces[:]
        bmesh.ops.bisect_plane(bm, geom=geom, dist=8e-5, plane_co=Vector(co), plane_no=Vector(no),
                               clear_inner=False, clear_outer=False)
        bm.faces.ensure_lookup_table()
    doomed = []
    for f in bm.faces:
        c = o.matrix_world @ f.calc_center_median()
        fit = next((x for x in fits if x['minx'] - 0.05 <= abs(c.x) <= x['maxx'] + 0.05), None)
        if not fit: continue
        h = hinge_at(fit, c.x)
        n = (o.matrix_world.to_3x3() @ f.normal).normalized()
        if (c - h).dot(fit['chord']) > 0.012 and (c.z < h.z - 0.06 or n.z < -0.15):
            doomed.append(f)
    if doomed: bmesh.ops.delete(bm, geom=doomed, context='FACES')
    bm.to_mesh(me); bm.free(); me.update()
    return len(doomed)

cut_counts = {}
for wing_name in profile.get('wingMeshes', []):
    o = find(wing_name)
    if o: cut_counts[wing_name] = cut_wing(o, panels)

# Cove 封口
cove_mat = bpy.data.materials.new('FLAP_COVE_DARK')
cove_mat.use_backface_culling = False
cove_mat.diffuse_color = (0.012, 0.016, 0.022, 1.0)
cove_mat.roughness = 0.9

def make_cove(fit, key):
    n = 14; verts, faces = [], []
    for i in range(n):
        x = fit['minx'] + (fit['maxx'] - fit['minx']) * i / (n - 1)
        h = hinge_at(fit, x); c, u = fit['chord'], fit['up']
        ft = h - c * 0.06 + u * 0.05; fb = h - c * 0.06 - u * 0.22
        at = h + c * 0.24 + u * 0.05; ab = h + c * 0.24 - u * 0.22
        verts += [tuple(ft), tuple(fb), tuple(at), tuple(ab)]
    for i in range(n - 1):
        a = i * 4; b = (i + 1) * 4
        faces += [(a, b, b + 1, a + 1), (a + 2, a + 3, b + 3, b + 2),
                  (a, a + 2, b + 2, b), (a + 1, b + 1, b + 3, a + 3)]
    faces += [(0, 2, 3, 1), (4 * (n - 1), 4 * (n - 1) + 1, 4 * (n - 1) + 3, 4 * (n - 1) + 2)]
    me = bpy.data.meshes.new('FLAP_COVE_' + key); me.from_pydata(verts, [], faces)
    me.validate(verbose=False); me.update()
    ob = bpy.data.objects.new(me.name, me); bpy.context.collection.objects.link(ob)
    ob.data.materials.append(cove_mat)
    bm = bmesh.new(); bm.from_mesh(me); bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(me); bm.free(); me.update()

if OPT.get('buildCove', True):
    for fit in panels:
        make_cove(fit, fit['group'] + '_' + fit['side'])

# 面板加厚与倒角
thickness = float(OPT.get('solidify', 0.07))
bevel = float(OPT.get('bevel', 0.008))
for fit in panels:
    o = fit['mesh']
    bpy.context.view_layer.objects.active = o
    if thickness > 0:
        mod = o.modifiers.new('FLAP_SOLIDIFY', 'SOLIDIFY')
        mod.thickness = thickness; mod.offset = 0.0; mod.use_even_offset = True; mod.use_quality_normals = True
        bpy.ops.object.modifier_apply(modifier=mod.name)
    if bevel > 0:
        bev = o.modifiers.new('FLAP_BEVEL', 'BEVEL')
        bev.width = bevel; bev.segments = 2; bev.limit_method = 'ANGLE'
        bpy.ops.object.modifier_apply(modifier=bev.name)
    o.data.validate(verbose=False)

# Pivot 与元数据
meta = {'panels': [], 'static': [], 'cutCounts': cut_counts, 'version': 3, 'sourceProfile': profile_path}
for fit in panels:
    o = fit['root']; par = o.parent
    axis, chord, up = fit['axis'], fit['chord'], fit['up']
    R = Matrix((axis, chord, up)).transposed().to_4x4()
    key = fit['group'] + '_' + fit['side']
    piv = bpy.data.objects.new('FLAP_PIVOT_' + key, None)
    bpy.context.collection.objects.link(piv)
    piv.empty_display_size = 0.35
    piv.parent = par
    piv.matrix_world = Matrix.Translation(fit['hinge']) @ R
    bpy.context.view_layer.update()
    mw = o.matrix_world.copy()
    o.parent = piv
    o.matrix_parent_inverse = Matrix.Identity(4)
    o.matrix_world = mw
    bpy.context.view_layer.update()
    meta['panels'].append({
        'group': fit['group'], 'node': piv.name, 'meshNode': fit['mesh'].name,
        'side': fit['side'], 'maxDeg': fit['maxDeg'], 'maxTranslate': fit['maxTranslate'],
        'sign': fit['sign'], 'hingeBlender': [round(v, 5) for v in fit['hinge']],
        'axisBlender': [round(v, 5) for v in axis],
    })

for fairing in profile.get('fairings', []):
    o = find(fairing)
    if o: meta['static'].append({'node': o.name, 'role': 'flap_track_fairing'})

os.makedirs(os.path.dirname(META), exist_ok=True)
open(META, 'w', encoding='utf-8').write(json.dumps(meta, ensure_ascii=False, indent=2))
bpy.ops.object.select_all(action='SELECT')
bpy.ops.export_scene.gltf(filepath=OUT, export_format='GLB', use_selection=True,
                         export_apply=False, export_animations=False,
                         export_cameras=False, export_lights=False, export_yup=True)
print('EXPORTED', OUT)
print('PANELS', len(meta['panels']), 'MISSING', missing)
print('CUTS', cut_counts)
