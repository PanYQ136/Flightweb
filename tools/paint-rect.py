"""把指定图集矩形涂纯色（定位可见舷/岛用）。用法: paint-rect.py CODE x0 y0 x1 y1 R G B"""
import importlib.util, io, os, sys
from PIL import Image

spec = importlib.util.spec_from_file_location('fx', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'bake-b789-engines.py'))
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

code, x0, y0, x1, y1 = sys.argv[1], *map(int, sys.argv[2:6])
rgb = tuple(int(v) for v in sys.argv[6:9])
p = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'public', 'models', 'liveries', 'b789', code + '.glb')
js, bin_ = fx.load_glb(p)
d = js['images'][0]
bv = js['bufferViews'][d['bufferView']]
o = bv.get('byteOffset', 0)
im = Image.open(io.BytesIO(bytes(bin_[o:o + bv['byteLength']]))).convert('RGBA')
im.paste(rgb + (255,), (x0, y0, x1, y1))
buf = io.BytesIO(); im.save(buf, format='PNG'); data = buf.getvalue()
while len(bin_) % 4: bin_.append(0)
bv['byteOffset'] = len(bin_); bv['byteLength'] = len(data); bin_.extend(data)
fx.write_glb(p, js, bin_)
print('painted', code, (x0, y0, x1, y1), rgb)
