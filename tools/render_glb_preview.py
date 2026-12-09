#!/usr/bin/env python
"""离线 GLB 预览渲染（不依赖 Cesium/浏览器），用于快速核对 UV 贴图问题。

用法: python tools/render_glb_preview.py <glb> <out.png> [--side right|left] [--size 900x600]
"""
import io
import json
import struct
import sys

import numpy as np
from PIL import Image, ImageDraw


def load_glb(path):
    buf = open(path, 'rb').read()
    assert buf[:4] == b'glTF'
    off, js, bin_ = 12, None, None
    while off < len(buf):
        ln, ct = struct.unpack('<II', buf[off:off + 8])
        d = buf[off + 8:off + 8 + ln]
        if ct == 0x4E4F534A:
            js = json.loads(d.decode('utf8').rstrip('\x00 '))
        elif ct == 0x004E4942:
            bin_ = d
        off += 8 + ln
    return js, bin_


def accessor(js, bin_, idx):
    a = js['accessors'][idx]
    bv = js['bufferViews'][a['bufferView']]
    off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
    comp = {'VEC3': 3, 'VEC2': 2, 'SCALAR': 1, 'VEC4': 4}[a['type']]
    dt = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}[a['componentType']]
    return np.frombuffer(bin_, dtype=dt, count=a['count'] * comp, offset=off).reshape(a['count'], comp)


def load_texture(js, bin_):
    img = js['images'][0]
    bv = js['bufferViews'][img['bufferView']]
    o = bv.get('byteOffset', 0)
    return np.asarray(Image.open(io.BytesIO(bin_[o:o + bv['byteLength']])).convert('RGB'), dtype=np.float32) / 255.0


def render(js, bin_, side='right', size=(900, 600), cam_dist=150.0, fov=32.0):
    prim = js['meshes'][0]['primitives'][0]
    P = accessor(js, bin_, prim['attributes']['POSITION']).astype(np.float64)
    UV = accessor(js, bin_, prim['attributes']['TEXCOORD_0']).astype(np.float64)
    if 'indices' in prim:
        F = accessor(js, bin_, prim['indices']).reshape(-1, 3).astype(np.int64)
    else:
        F = np.arange(len(P)).reshape(-1, 3)
    tex = load_texture(js, bin_)

    # 摄像机：模型 head=-X；right 侧看 +Z 方向，left 侧看 -Z 方向
    sign = 1.0 if side == 'right' else -1.0
    eye = np.array([6.0, 1.0, sign * cam_dist])
    target = np.array([4.0, 1.0, 0.0])
    fwd = target - eye
    fwd /= np.linalg.norm(fwd)
    up0 = np.array([0.0, 1.0, 0.0])
    right = np.cross(fwd, up0)
    right /= np.linalg.norm(right)
    up = np.cross(right, fwd)

    rel = P - eye
    cam = np.stack([rel @ right, rel @ up, rel @ fwd], axis=1)
    W, H = size
    f = (H / 2) / np.tan(np.radians(fov) / 2)
    sx = W / 2 + cam[:, 0] / np.maximum(cam[:, 2], 1e-6) * f
    sy = H / 2 - cam[:, 1] / np.maximum(cam[:, 2], 1e-6) * f

    color = np.zeros((H, W, 3), dtype=np.float32)
    zbuf = np.full((H, W), np.inf, dtype=np.float32)

    light = np.array([0.35, 0.75, 0.55])
    light /= np.linalg.norm(light)

    tri = P[F]                       # N,3,3
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    ln = np.linalg.norm(n, axis=1)
    ln[ln == 0] = 1
    n = n / ln[:, None]
    shade = np.clip(n @ light, 0, 1) * 0.75 + 0.35
    # 双面：背光面用翻转法线
    shade2 = np.clip(-(n @ light), 0, 1) * 0.75 + 0.35
    shade = np.maximum(shade, shade2)

    th, tw = tex.shape[:2]
    for i in range(len(F)):
        a, b, c = F[i]
        x0, y0, z0 = sx[a], sy[a], cam[a, 2]
        x1, y1, z1 = sx[b], sy[b], cam[b, 2]
        x2, y2, z2 = sx[c], sy[c], cam[c, 2]
        if min(z0, z1, z2) <= 0.5:
            continue
        xmin = max(int(np.floor(min(x0, x1, x2))), 0)
        xmax = min(int(np.ceil(max(x0, x1, x2))), W - 1)
        ymin = max(int(np.floor(min(y0, y1, y2))), 0)
        ymax = min(int(np.ceil(max(y0, y1, y2))), H - 1)
        if xmin > xmax or ymin > ymax:
            continue
        det = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(det) < 1e-9:
            continue
        xs = np.arange(xmin, xmax + 1) + 0.5
        ys = np.arange(ymin, ymax + 1)[:, None] + 0.5
        w0 = ((y1 - y2) * (xs - x2) + (x2 - x1) * (ys - y2)) / det
        w1 = ((y2 - y0) * (xs - x2) + (x0 - x2) * (ys - y2)) / det
        w2 = 1.0 - w0 - w1
        mask = (w0 >= -1e-6) & (w1 >= -1e-6) & (w2 >= -1e-6)
        if not mask.any():
            continue
        zz = 1.0 / (w0 / z0 + w1 / z1 + w2 / z2)
        uu = (UV[a, 0] * w0 / z0 + UV[b, 0] * w1 / z1 + UV[c, 0] * w2 / z2) * zz
        vv = (UV[a, 1] * w0 / z0 + UV[b, 1] * w1 / z1 + UV[c, 1] * w2 / z2) * zz
        px = np.clip((uu % 1.0) * (tw - 1), 0, tw - 1).astype(np.int32)
        py = np.clip(((1.0 - vv) % 1.0) * (th - 1), 0, th - 1).astype(np.int32)
        col = tex[py, px] * shade[i]
        yy, xx = np.nonzero(mask)
        gy, gx = ys[yy, 0].astype(np.int32), xs[xx].astype(np.int32)
        closer = zz[yy, xx] < zbuf[gy, gx]
        zbuf[gy[closer], gx[closer]] = zz[yy, xx][closer]
        color[gy[closer], gx[closer]] = col[yy, xx][closer]

    out = (np.clip(color, 0, 1) * 255).astype(np.uint8)
    return Image.fromarray(out)


def main():
    glb = sys.argv[1]
    out = sys.argv[2]
    side = 'right'
    size = (900, 600)
    args = sys.argv[3:]
    for i, a in enumerate(args):
        if a == '--side':
            side = args[i + 1]
        elif a == '--size':
            w, h = args[i + 1].split('x')
            size = (int(w), int(h))
    js, bin_ = load_glb(glb)
    img = render(js, bin_, side, size)
    img.save(out)
    print('saved', out)


if __name__ == '__main__':
    main()
