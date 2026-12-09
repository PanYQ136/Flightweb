"""在指定图集窗口内检出字标（暗像素）外接框，并就地水平镜像该框，修正镜像反读。

用法：python tools/mirror-text.py CODE x0 y0 x1 y1 [阈值] [CODE ...]
"""
import importlib.util, io, os, sys
import numpy as np
from PIL import Image

spec = importlib.util.spec_from_file_location('fx', r'D:\FlightWeb\flight-web\tools\bake-b789-engines.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

D = r'D:\FlightWeb\flight-web\public\models\liveries\b789'


def run(code, x0, y0, x1, y1, thr, bright=False):
    path = os.path.join(D, code + '.glb')
    js, bin_ = fx.load_glb(path)
    d = js['images'][0]
    bv = js['bufferViews'][d['bufferView']]
    o = bv.get('byteOffset', 0)
    raw = bytes(bin_[o:o + bv['byteLength']])
    img = Image.open(io.BytesIO(raw)).convert('RGB')
    a = np.array(img)
    win = a[y0:y1, x0:x1].astype(float)
    lum = win.mean(axis=2)
    med = np.median(lum)
    mask = (lum > med + thr) if bright else (lum < med - thr)
    ys, xs = np.where(mask)
    if len(xs) < 30:
        print(f'{code} ({x0},{y0},{x1},{y1}) 未检出字标')
        return
    bx0, bx1 = x0 + xs.min(), x0 + xs.max() + 1
    by0, by1 = y0 + ys.min(), y0 + ys.max() + 1
    sub = a[by0:by1, bx0:bx1]
    a[by0:by1, bx0:bx1] = sub[:, ::-1]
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
    print(f'{code} 镜像框 ({bx0},{by0})-({bx1},{by1}) {bx1-bx0}x{by1-by0}')


args = sys.argv[1:]
code = args[0]
rect = list(map(int, args[1:5]))
thr = int(args[5]) if len(args) > 5 else 18
bright = len(args) > 6 and args[6] == 'bright'
run(code, *rect, thr, bright)
