"""把图集按 NxN 分块涂成不同高饱和色，用于定位某块被哪块区域采样。"""
import importlib.util, io, os, sys
import numpy as np
from PIL import Image

spec = importlib.util.spec_from_file_location('fx', r'D:\FlightWeb\flight-web\tools\bake-b789-engines.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

D = r'D:\FlightWeb\flight-web\public\models\liveries\b789'
code = sys.argv[1]
N = int(sys.argv[2]) if len(sys.argv) > 2 else 4
COLORS = [(255,0,0),(0,255,0),(0,0,255),(255,255,0),(255,0,255),(0,255,255),
          (255,128,0),(128,0,255),(0,128,255),(128,255,0),(255,0,128),(0,255,128),
          (128,128,0),(0,128,128),(128,0,128),(64,64,64)]
path = os.path.join(D, code + '.glb')
js, bin_ = fx.load_glb(path)
d = js['images'][0]
bv = js['bufferViews'][d['bufferView']]; o = bv.get('byteOffset', 0)
img = Image.open(io.BytesIO(bytes(bin_[o:o + bv['byteLength']]))).convert('RGB')
a = np.array(img)
H, W = a.shape[:2]
bh, bw = H // N, W // N
for i in range(N):
    for j in range(N):
        c = COLORS[(i * N + j) % len(COLORS)]
        a[i*bh:(i+1)*bh, j*bw:(j+1)*bw] = c
        print(f'块(row{i},col{j}) px({j*bw},{i*bh})-({(j+1)*bw},{(i+1)*bh}) = {c}')
out = io.BytesIO(); Image.fromarray(a).save(out, format='PNG'); data = out.getvalue()
buf = bytearray(bin_[:o]) + bytearray(data) + bytearray(bin_[o + bv['byteLength']:])
diff = len(data) - bv['byteLength']
bv['byteLength'] = len(data)
for v in js['bufferViews']:
    if v is not bv and v.get('byteOffset', 0) > o:
        v['byteOffset'] = v['byteOffset'] + diff
fx.write_glb(path, js, buf)
print('done')
