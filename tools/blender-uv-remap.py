import bpy, math, os, statistics
from mathutils import Vector
GLB = r"D:\FlightWeb\flight-web\public\models\fsltl\a320\a320-wide.glb.bak"
OUTGLB = r"D:\FlightWeb\03-生产源料\fsltl-work\a320_uvfinal.glb"
TEX = r"D:\FlightWeb\03-生产源料\fsltl-work\cca4096.png"
OUTDIR = r"D:\FlightWeb\03-生产源料\fsltl-work\blrender"
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=GLB)
objs=[o for o in bpy.data.objects if o.type=='MESH']
body = max(objs, key=lambda o: max((o.matrix_world @ Vector(c)).x for c in o.bound_box)-min((o.matrix_world @ Vector(c)).x for c in o.bound_box))
me=body.data; mw=body.matrix_world
vs=[mw @ v.co for v in me.vertices]
xmin=min(v.x for v in vs); xmax=max(v.x for v in vs)
mid=[v for v in vs if abs(v.x-(-2.0))<3.0]
cz=statistics.median([v.z for v in mid]); cy=statistics.median([v.y for v in mid])
uvdata=me.uv_layers[0].data
U0,U1=0.20,0.62
VR_M,VR_D=0.793,0.012
VL_M,VL_D=0.552,0.011
nm=mw.to_3x3()
vz={v.index:(nm @ v.normal).normalized().z for v in me.vertices}
for poly in me.polygons:
    cen=mw @ poly.center
    if math.hypot(cen.y-cy, cen.z-cz)>3.2: continue
    right=(cen.y>=cy)
    for li in poly.loop_indices:
        vi=me.loops[li].vertex_index
        wv=mw @ me.vertices[vi].co
        t=max(0.0,min(1.0,(wv.x-xmin)/(xmax-xmin)))
        nz=max(-1.0,min(1.0,vz[vi]))
        if right: uvdata[li].uv=(U0+t*(U1-U0), VR_M+nz*VR_D)
        else:     uvdata[li].uv=(U1+t*(U0-U1), VL_M+nz*VL_D)
me.update()
bpy.ops.export_scene.gltf(filepath=OUTGLB, export_format='GLB', use_selection=False)
print("EXPORTED")
def render(glb,tex,outpng,side,ortho):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=glb)
    objs=[o for o in bpy.data.objects if o.type=='MESH']
    img=bpy.data.images.load(tex)
    mat=bpy.data.materials.new("t"); mat.use_nodes=True
    nt=mat.node_tree; nt.nodes.clear()
    o1=nt.nodes.new("ShaderNodeOutputMaterial"); b=nt.nodes.new("ShaderNodeBsdfPrincipled")
    tx=nt.nodes.new("ShaderNodeTexImage"); tx.image=img
    uv=nt.nodes.new("ShaderNodeUVMap"); uv.uv_map="UVMap"
    nt.links.new(uv.outputs[0],tx.inputs[0]); nt.links.new(tx.outputs[0],b.inputs["Base Color"])
    b.inputs["Roughness"].default_value=0.5
    nt.links.new(b.outputs[0],o1.inputs[0])
    for o in objs:
        o.data.materials.clear(); o.data.materials.append(mat)
    mn=Vector((1e9,)*3); mx=Vector((-1e9,)*3)
    for o in objs:
        for c in o.bound_box:
            w=o.matrix_world @ Vector(c)
            for i in range(3):
                mn[i]=min(mn[i],w[i]); mx[i]=max(mx[i],w[i])
    ctr=(mn+mx)/2; dims=mx-mn
    cd=bpy.data.cameras.new("c"); cam=bpy.data.objects.new("c",cd)
    bpy.context.scene.collection.objects.link(cam)
    cd.type='ORTHO'; cd.ortho_scale=ortho
    cam.location=(ctr.x, ctr.y+side*dims.y*2.0, ctr.z+dims.z*0.02)
    d=ctr-cam.location
    cam.rotation_euler=d.to_track_quat('-Z','Y').to_euler()
    bpy.context.scene.camera=cam
    for ang,en in [((math.radians(55),0,math.radians(35)),3.5),((math.radians(65),0,math.radians(-130)),2.5)]:
        sd=bpy.data.lights.new("s",type='SUN'); sd.energy=en
        so=bpy.data.objects.new("s",sd); bpy.context.scene.collection.objects.link(so)
        so.rotation_euler=ang
    w=bpy.context.scene.world or bpy.data.worlds.new("w")
    bpy.context.scene.world=w; w.use_nodes=True
    w.node_tree.nodes["Background"].inputs[0].default_value=(0.08,0.09,0.11,1)
    w.node_tree.nodes["Background"].inputs[1].default_value=2.0
    sc=bpy.context.scene
    sc.render.engine='BLENDER_EEVEE'
    sc.render.resolution_x=1900; sc.render.resolution_y=760
    sc.render.image_settings.file_format='PNG'
    sc.render.filepath=outpng
    bpy.ops.render.render(write_still=True)
render(OUTGLB,TEX,os.path.join(OUTDIR,"F_R.png"),1,37.66*1.06)
render(OUTGLB,TEX,os.path.join(OUTDIR,"F_L.png"),-1,37.66*1.06)
print("ALL_DONE")
