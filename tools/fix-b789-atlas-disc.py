"""把机身冠部误采样到的深色风扇盘图集岛重涂为邻近蒙皮色。

根因：底模机尾冠/垂尾根面 UV 落在图集右上角的引擎风扇盘岛内，
涂装图集该处是黑色风扇圆盘，渲染成"深色风扇盘碎片"。
做法：在右上角找最深的紧凑圆盘，取其外圈中位色填充圆盘区域。
用法：python tools/fix-b789-atlas-disc.py CODE [CODE ...]
"""
import importlib.util, io, os, sys
import numpy as np
from PIL import Image

spec = importlib.util.spec_from_file_location('fx', r'D:\FlightWeb\flight-web\tools\bake-b789-engines.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

D = r'D:\FlightWeb\flight-web\public\models\liveries\b789'


def process(code):
    path = os.path.join(D, code + '.glb')
    js, bin_ = fx.load_glb(path)
    d = js['images'][0]
    bv = js['bufferViews'][d['bufferView']]
    o = bv.get('byteOffset', 0)
    raw = bytes(bin_[o:o + bv['byteLength']])
    img = Image.open(io.BytesIO(raw)).convert('RGB')
    a = np.array(img)
    H, W = a.shape[:2]
    lum = a.mean(axis=2)

    region = np.zeros((H, W), bool)
    region[: int(H * 0.32), int(W * 0.82):] = True
    dark = (lum < 45) & region
    ys, xs = np.where(dark)
    if len(xs) < 500:
        print(f'{code}: 未找到深色盘，跳过')
        return
    cx, cy = xs.mean(), ys.mean()
    rw = (xs.max() - xs.min()) / 2
    rh = (ys.max() - ys.min()) / 2
    r = min((rw + rh) / 2 + 2, W * 0.09)
    if r < W * 0.012:
        print(f'{code}: 盘过小跳过 r={r:.0f}')
        return
    yy, xx = np.mgrid[0:H, 0:W]
    dist = np.hypot(xx - cx, yy - cy)
    ring = (dist > r + 2) & (dist < r + 10)
    fill = np.median(a[ring].reshape(-1, 3), axis=0)
    paint = dist <= r
    a[paint] = fill.astype(np.uint8)
    out = io.BytesIO()
    Image.fromarray(a).save(out, format='PNG')
    data = out.getvalue()
    buf = bytearray(bin_[:o]) + bytearray(data) + bytearray(bin_[o + bv['byteLength']:])
    diff = len(data) - bv['byteLength']
    bv['byteLength'] = len(data)
    for v in js['bufferViews']:
        if v is not bv and v.get('byteOffset', 0) > o:
            v['byteOffset'] = v['byteOffset'] + diff
    fx.write_glb(path, js, buf)
    print(f'{code}: 盘心=({cx:.0f},{cy:.0f}) r={r:.0f} 填充={fill.round().astype(int).tolist()} '
          f'像素={int(paint.sum())} png={len(raw)}->{len(data)}')


for c in sys.argv[1:]:
    process(c)
