"""在图集里原地左右翻转指定矩形，用于修正镜像行里反读的字标。

GLB 里的 PNG 长度会变，所以把新图追加到 BIN 末尾并改写 image 的 bufferView。
"""
import argparse
import importlib.util
import io
import os

from PIL import Image

spec = importlib.util.spec_from_file_location('fx', r'D:\FlightWeb\flight-web\tools\fix-b789-engines.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

LIVERY_DIR = r'D:\FlightWeb\flight-web\public\models\liveries\b789'

# {航司: [(x0, y0, x1, y1), ...]}，坐标按各图集自身分辨率
RAW = r'D:\FlightWeb\flight-web\public\models\liveries\b789'

RECTS = {
}
ROWS = {
    'UAL': [(0.34, 0.51)],
}

ROWS = {
}


def patch(code):
    path = os.path.join(LIVERY_DIR, code + '.glb')
    js, bin_ = fx.load_glb(path)
    img_def = js['images'][0]
    bv = js['bufferViews'][img_def['bufferView']]
    o = bv.get('byteOffset', 0)
    im = Image.open(io.BytesIO(bytes(bin_[o:o + bv['byteLength']]))).convert('RGBA')
    W, H = im.size
    for x0, y0, x1, y1 in RECTS.get(code, []):
        sx0, sx1 = int(x0 * W / 2048), int(x1 * W / 2048)
        sy0, sy1 = int(y0 * H / 2048), int(y1 * H / 2048)
        im.paste(im.crop((sx0, sy0, sx1, sy1)).transpose(Image.FLIP_LEFT_RIGHT), (sx0, sy0, sx1, sy1))
    for a, b in ROWS.get(code, []):
        y0, y1 = int(H * a), int(H * b)
        im.paste(im.crop((0, y0, W, y1)).transpose(Image.FLIP_LEFT_RIGHT), (0, y0))
    buf = io.BytesIO()
    im.save(buf, format='PNG')
    data = buf.getvalue()
    while len(bin_) % 4:
        bin_.append(0)
    new_off = len(bin_)
    bin_.extend(data)
    bv['byteOffset'] = new_off
    bv['byteLength'] = len(data)
    fx.write_glb(path, js, bin_)
    print(code, 'atlas patched', len(data))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('codes', nargs='*', default=list(RECTS))
    args = ap.parse_args()
    for c in args.codes or list(RECTS):
        patch(c)
