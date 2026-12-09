import bpy, json, math
GLB = r"D:\FlightWeb\flight-web\public\models\fsltl\a320\a320-wide.glb.bak"
OUT  = r"D:\FlightWeb\03-生产源料\fsltl-work\uv_check.json"
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=GLB)
objs = [o for o in bpy.data.objects if o.type == 'MESH']
N = 512
grid = [0] * (N * N)
res = {"object_count": len(objs), "meshes": [], "uv_layer_names": [], "total_uv_area": 0.0, "total_surface_area": 0.0}
seen = set()
for o in objs:
    me = o.data
    if not me.uv_layers: continue
    uvl = me.uv_layers[0]
    seen.add(uvl.name)
    uv_area = 0.0
    for p in me.polygons:
        pts = [uvl.data[li].uv for li in p.loop_indices]
        for i in range(1, len(pts)-1):
            ax, ay = pts[i][0]-pts[0][0], pts[i][1]-pts[0][1]
            bx, by = pts[i+1][0]-pts[0][0], pts[i+1][1]-pts[0][1]
            uv_area += abs(ax*by - bx*ay)*0.5
        xs=[v[0] for v in pts]; ys=[v[1] for v in pts]
        x0=max(0,min(N-1,int(min(xs)*N))); x1=max(0,min(N-1,int(max(xs)*N)))
        y0=max(0,min(N-1,int(min(ys)*N))); y1=max(0,min(N-1,int(max(ys)*N)))
        for yy in range(y0,y1+1):
            row=yy*N
            for xx in range(x0,x1+1): grid[row+xx]+=1
    me.calc_loop_triangles()
    s_area = sum(t.area for t in me.loop_triangles)
    us=[d.uv[0] for d in uvl.data]; vs=[d.uv[1] for d in uvl.data]
    res["meshes"].append({"name":o.name,"verts":len(me.vertices),"polys":len(me.polygons),
        "uv_area":round(uv_area,6),"surface_area":round(s_area,4),
        "uv_bbox":[round(min(us),4),round(min(vs),4),round(max(us),4),round(max(vs),4)],
        "texel_density":round(math.sqrt(uv_area/s_area),6) if s_area>1e-9 else None})
    res["total_uv_area"] += uv_area; res["total_surface_area"] += s_area
covered=sum(1 for v in grid if v>0); total=sum(grid)
res["uv_layer_names"]=sorted(seen)
res["raster"]={"res":N,"covered_pixels":covered,"coverage_ratio":round(covered/(N*N),4),
  "pixel_hits":total,"overlap_ratio":round((total-covered)/total,4) if total else None,"max_stack":max(grid)}
res["total_uv_area"]=round(res["total_uv_area"],4); res["total_surface_area"]=round(res["total_surface_area"],4)
res["global_uv_bbox"]=[min(m["uv_bbox"][0] for m in res["meshes"]),min(m["uv_bbox"][1] for m in res["meshes"]),
                       max(m["uv_bbox"][2] for m in res["meshes"]),max(m["uv_bbox"][3] for m in res["meshes"])]
td=[m["texel_density"] for m in res["meshes"] if m["texel_density"]]
res["texel_density_min"]=min(td); res["texel_density_max"]=max(td); res["texel_density_ratio"]=round(max(td)/min(td),2)
with open(OUT,"w",encoding="utf-8") as f: json.dump(res,f,ensure_ascii=False,indent=1)
print("CHECK_DONE objs=%d layers=%s raster=%s bbox=%s uvArea=%.4f surfArea=%.2f tdMin=%.5f tdMax=%.5f ratio=%.1f" % (
  res["object_count"], ",".join(res["uv_layer_names"]), json.dumps(res["raster"]), res["global_uv_bbox"],
  res["total_uv_area"], res["total_surface_area"], res["texel_density_min"], res["texel_density_max"], res["texel_density_ratio"]))
