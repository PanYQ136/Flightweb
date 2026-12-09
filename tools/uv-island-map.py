"""按 UV 空间连通分量列出机身岛：像素矩形、左右舷、内外壳径向、面数。

用法: python tools/uv-island-map.py CODE [grid]
"""
import importlib.util, os, sys
import numpy as np

spec = importlib.util.spec_from_file_location('fx', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'bake-b789-engines.py'))
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

D = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'public', 'models', 'liveries', 'b789')
code = sys.argv[1]
grid = int(sys.argv[2]) if len(sys.argv) > 2 else 48

js, bin_ = fx.load_glb(os.path.join(D, code + '.glb'))
rows = []
for pi, prim in enumerate(js['meshes'][0]['primitives']):
    if prim.get('material', 0) != 0:
        continue
    P = fx.accessor(js, bin_, prim['attributes']['POSITION']).astype(np.float64)
    UV = fx.accessor(js, bin_, prim['attributes']['TEXCOORD_0']).astype(np.float64)
    F = fx.accessor(js, bin_, prim['indices']).reshape(-1, 3).astype(np.int64)
    c = P[F].mean(axis=1)
    rad = np.sqrt(c[:, 1] ** 2 + c[:, 2] ** 2)
    u = UV[F][:, :, 0].mean(axis=1)
    v = UV[F][:, :, 1].mean(axis=1)
    H = W = 2048
    occ = np.zeros((grid, grid), dtype=bool)
    gu = np.clip((u * grid).astype(int), 0, grid - 1)
    gv = np.clip((v * grid).astype(int), 0, grid - 1)
    occ[gv, gu] = True
    lab = fx.component_labels(np.c_[u, v], np.zeros((len(u), 3), dtype=np.int64)) if False else None
    # 简单网格并查集
    parent = list(range(grid * grid))
    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]; a = parent[a]
        return a
    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb: parent[ra] = rb
    for gvi in range(grid):
        for gui in range(grid):
            if not occ[gvi, gui]: continue
            if gui + 1 < grid and occ[gvi, gui + 1]: union(gvi * grid + gui, gvi * grid + gui + 1)
            if gvi + 1 < grid and occ[gvi + 1, gui]: union(gvi * grid + gui, (gvi + 1) * grid + gui)
    comp = {}
    for gvi in range(grid):
        for gui in range(grid):
            if occ[gvi, gui]:
                comp.setdefault(find(gvi * grid + gui), []).append((gvi, gui))
    for root, cells in comp.items():
        gv = np.array([x[0] for x in cells]); gu = np.array([x[1] for x in cells])
        u0, u1 = gu.min() / grid, (gu.max() + 1) / grid
        v0, v1 = gv.min() / grid, (gv.max() + 1) / grid
        m = (u >= u0) & (u < u1) & (v >= v0) & (v < v1)
        if m.sum() < 6: continue
        y0, y1 = int((1 - v1) * H), int((1 - v0) * H)
        x0, x1 = int(u0 * W), int(u1 * W)
        port = (c[m, 2] < 0).sum(); stbd = (c[m, 2] >= 0).sum()
        print(f'p{pi} n={m.sum():4d} port={port:4d} stbd={stbd:4d} r={rad[m].mean():5.2f} '
              f'px x[{x0:4d},{x1:4d}] y[{y0:4d},{y1:4d}]  uv u[{u0:.2f},{u1:.2f}] v[{v0:.2f},{v1:.2f}]')
