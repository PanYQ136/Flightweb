"""导出各 B789 GLB 内嵌图集 PNG。用法: python tools/dump-atlas.py [CODE ...]"""
import importlib.util, io, os, sys
from PIL import Image

spec = importlib.util.spec_from_file_location('fx', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'bake-b789-engines.py'))
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

D = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'public', 'models', 'liveries', 'b789')
OUT = r'D:\System\文档\Doubao\flight-web-fix-20261129\atlas-dump'
os.makedirs(OUT, exist_ok=True)
for code in (sys.argv[1:] or ['BAW', 'CSN', 'QTR', 'UAL', 'SVA', 'HVN']):
    js, bin_ = fx.load_glb(os.path.join(D, code + '.glb'))
    img_def = js['images'][0]
    bv = js['bufferViews'][img_def['bufferView']]
    o = bv.get('byteOffset', 0)
    im = Image.open(io.BytesIO(bytes(bin_[o:o + bv['byteLength']]))).convert('RGBA')
    p = os.path.join(OUT, code + '.png')
    im.save(p)
    print(code, im.size, os.path.getsize(p))
