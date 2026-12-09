"""按记录回放/撤销图集翻转，用于把 UAL 恢复到已知状态。"""
import importlib.util
import io
import sys

import numpy as np
from PIL import Image

spec = importlib.util.spec_from_file_location('fx', r'D:\FlightWeb\flight-web\tools\bake-b789-engines.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

PATH = r'D:\FlightWeb\flight-web\public\models\liveries\b789\UAL.glb'


def op_rect(im, box):
    im.paste(im.crop(box).transpose(Image.FLIP_LEFT_RIGHT), box)


def op_row(im, a, b):
    W, H = im.size
    y0, y1 = int(H * a), int(H * b)
    im.paste(im.crop((0, y0, W, y1)).transpose(Image.FLIP_LEFT_RIGHT), (0, y0))


js, bin_ = fx.load_glb(PATH)
img = js['images'][0]
bv = js['bufferViews'][img['bufferView']]
o = bv.get('byteOffset', 0)
im = Image.open(io.BytesIO(bytes(bin_[o:o + bv['byteLength']]))).convert('RGB')

for name in sys.argv[1:]:
    if name.startswith('rect'):
        box = tuple(int(v) for v in name.split(':')[1].split(','))
        op_rect(im, box)
    elif name.startswith('row'):
        a, b = (float(v) for v in name.split(':')[1].split(','))
        op_row(im, a, b)
    print('applied', name)

buf = io.BytesIO()
im.save(buf, format='PNG')
data = buf.getvalue()
while len(bin_) % 4:
    bin_.append(0)
bv['byteOffset'] = len(bin_)
bv['byteLength'] = len(data)
bin_.extend(data)
fx.write_glb(PATH, js, bin_)
print('written')
