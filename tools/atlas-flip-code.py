"""通用图集矩形/整行水平翻转，按机型代码处理内嵌图集。

用法: python tools/atlas-flip-code.py CODE rect:x0,y0,x1,y1 [rect:...|row:ratio0,ratio1 ...]
坐标为图集像素（1024/2048 原图基准；脚本按实际尺寸自适应）。
"""
import importlib.util
import io
import os
import sys

from PIL import Image

spec = importlib.util.spec_from_file_location('fx', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'bake-b789-engines.py'))
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
code = sys.argv[1]
ops = sys.argv[2:]
PATH = os.path.join(ROOT, 'public', 'models', 'liveries', 'b789', code + '.glb')


def main():
    js, bin_ = fx.load_glb(PATH)
    img = js['images'][0]
    bv = js['bufferViews'][img['bufferView']]
    o = bv.get('byteOffset', 0)
    im = Image.open(io.BytesIO(bytes(bin_[o:o + bv['byteLength']]))).convert('RGB')
    W, H = im.size

    for name in ops:
        if name.startswith('rect'):
            box = tuple(int(v) for v in name.split(':')[1].split(','))
            im.paste(im.crop(box).transpose(Image.FLIP_LEFT_RIGHT), box)
        elif name.startswith('row'):
            a, b = (float(v) for v in name.split(':')[1].split(','))
            y0, y1 = int(H * a), int(H * b)
            im.paste(im.crop((0, y0, W, y1)).transpose(Image.FLIP_LEFT_RIGHT), (0, y0))
        print('applied', code, name)

    buf = io.BytesIO(); im.save(buf, format='PNG'); data = buf.getvalue()
    while len(bin_) % 4:
        bin_.append(0)
    bv['byteOffset'] = len(bin_); bv['byteLength'] = len(data); bin_.extend(data)
    fx.write_glb(PATH, js, bin_)
    print('written', code)


if __name__ == '__main__':
    main()
