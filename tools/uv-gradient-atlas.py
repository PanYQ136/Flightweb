"""把图集替换为 UV 渐变图（R=u, G=1-v），渲染后可按屏幕像素反解 UV。"""
import importlib.util, io, os, sys
import numpy as np
from PIL import Image

spec = importlib.util.spec_from_file_location('fx', r'D:\FlightWeb\flight-web\tools\bake-b789-engines.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

D = r'D:\FlightWeb\flight-web\public\models\liveries\b789'
src = sys.argv[1]
dst = sys.argv[2]
js, bin_ = fx.load_glb(src)
d = js['images'][0]
bv = js['bufferViews'][d['bufferView']]
o = bv.get('byteOffset', 0)
img = Image.open(io.BytesIO(bytes(bin_[o:o + bv['byteLength']])))
W, H = img.size
u = np.linspace(0, 255, W)[None, :].repeat(H, 0)
v = np.linspace(255, 0, H)[:, None].repeat(W, 1)
g = np.zeros((H, W, 3), np.uint8)
g[:, :, 0] = u.astype(np.uint8)
g[:, :, 1] = v.astype(np.uint8)
out = io.BytesIO(); Image.fromarray(g).save(out, format='PNG'); data = out.getvalue()
buf = bytearray(bin_[:o]) + bytearray(data) + bytearray(bin_[o + bv['byteLength']:])
diff = len(data) - bv['byteLength']
bv['byteLength'] = len(data)
for v2 in js['bufferViews']:
    if v2 is not bv and v2.get('byteOffset', 0) > o:
        v2['byteOffset'] = v2['byteOffset'] + diff
fx.write_glb(dst, js, buf)
print('wrote', dst, W, H)
