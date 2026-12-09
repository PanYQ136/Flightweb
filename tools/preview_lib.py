#!/usr/bin/env python
"""多材质 GLB 离线预览：支持贴图材质与纯色材质。

用法: python tools/preview_lib.py <glb> <out.png> [--side right|left] [--size WxH] [--zoom K]
"""
import io
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, __file__.rsplit('\\', 1)[0])
from render_glb_preview import accessor, load_glb  # noqa: E402


def load_image(js, bin_, image_id):
    img = js['images'][image_id]
    bv = js['bufferViews'][img['bufferView']]
    o = bv.get('byteOffset', 0)
    return np.asarray(Image.open(io.BytesIO(bin_[o:o + bv['byteLength']])).convert('RGB'), dtype=np.float32) / 255.0


def build_batches(js, bin_):
    out = []
    for prim in js['meshes'][0]['primitives']:
        P = accessor(js, bin_, prim['attributes']['POSITION']).astype(np.float64)
        attrs = prim['attributes']
        UV = accessor(js, bin_, attrs['TEXCOORD_0']).astype(np.float64) if 'TEXCOORD_0' in attrs else None
        if 'indices' in prim:
            F = accessor(js, bin_, prim['indices']).reshape(-1, 3).astype(np.int64)
        else:
            F = np.arange(len(P)).reshape(-1, 3)
        mat = js['materials'][prim.get('material', 0)]
        pbr = mat.get('pbrMetallicRoughness', {})
        factor = np.array(pbr.get('baseColorFactor', [1, 1, 1, 1])[:3], dtype=np.float64)
        tex = None
        if 'baseColorTexture' in pbr:
            tid = pbr['baseColorTexture']['index']
            tex = load_image(js, bin_, js['textures'][tid]['source'])
        out.append((P, F, UV, tex, factor))
    return out


CULL_SIGN = 1.0


def render(js, bin_, side='right', size=(900, 600), zoom=1.0, fov=32.0):
    batches = build_batches(js, bin_)
    sign = 1.0 if side == 'right' else -1.0
    eye = np.array([6.0, 1.0, sign * 150.0 * zoom])
    target = np.array([4.0, 1.0, 0.0])
    fwd = target - eye
    fwd /= np.linalg.norm(fwd)
    right = np.cross(fwd, np.array([0.0, 1.0, 0.0]))
    right /= np.linalg.norm(right)
    up = np.cross(right, fwd)

    W, H = size
    f = (H / 2) / np.tan(np.radians(fov) / 2)
    color = np.zeros((H, W, 3), dtype=np.float32)
    zbuf = np.full((H, W), np.inf, dtype=np.float32)
    light = np.array([0.35, 0.75, 0.55])
    light /= np.linalg.norm(light)

    for P, F, UV, tex, factor in batches:
        rel = P - eye
        cam = np.stack([rel @ right, rel @ up, rel @ fwd], axis=1)
        sx = W / 2 + cam[:, 0] / np.maximum(cam[:, 2], 1e-6) * f
        sy = H / 2 - cam[:, 1] / np.maximum(cam[:, 2], 1e-6) * f
        tri = P[F]
        n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        ln = np.linalg.norm(n, axis=1)
        ln[ln == 0] = 1
        n = n / ln[:, None]
        shade = np.clip(np.abs(n @ light), 0, 1) * 0.75 + 0.35
        # 背面剔除：法线背离相机的面不画，避免内外壳 z-fighting
        view = eye - tri.mean(axis=1)
        facing = np.einsum('ij,ij->i', n, view) * CULL_SIGN > 0
        if CULL_SIGN == 0.0:
            facing[:] = True
        th, tw = (tex.shape[0], tex.shape[1]) if tex is not None else (1, 1)

        for i in range(len(F)):
            if not facing[i]:
                continue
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
            if tex is not None:
                uu = (UV[a, 0] * w0 / z0 + UV[b, 0] * w1 / z1 + UV[c, 0] * w2 / z2) * zz
                vv = (UV[a, 1] * w0 / z0 + UV[b, 1] * w1 / z1 + UV[c, 1] * w2 / z2) * zz
                px = np.clip((uu % 1.0) * (tw - 1), 0, tw - 1).astype(np.int32)
                py = np.clip(((1.0 - vv) % 1.0) * (th - 1), 0, th - 1).astype(np.int32)
                col = tex[py, px] * factor * shade[i]
            else:
                col = np.empty((ys.shape[0], xs.shape[0], 3), dtype=np.float32)
                col[:] = factor * shade[i]
            yy, xx = np.nonzero(mask)
            gy, gx = ys[yy, 0].astype(np.int32), xs[xx].astype(np.int32)
            closer = zz[yy, xx] < zbuf[gy, gx]
            zbuf[gy[closer], gx[closer]] = zz[yy, xx][closer]
            color[gy[closer], gx[closer]] = col[yy, xx][closer]

    return Image.fromarray((np.clip(color, 0, 1) * 255).astype(np.uint8))


def main():
    glb, out = sys.argv[1], sys.argv[2]
    side, size, zoom = 'right', (1100, 700), 1.0
    args = sys.argv[3:]
    for i, a in enumerate(args):
        if a == '--side':
            side = args[i + 1]
        elif a == '--size':
            w, h = args[i + 1].split('x')
            size = (int(w), int(h))
        elif a == '--zoom':
            zoom = float(args[i + 1])
        elif a == '--nocull':
            globals()['CULL_SIGN'] = 0.0
    js, bin_ = load_glb(glb)
    render(js, bin_, side, size, zoom).save(out)
    print('saved', out)


if __name__ == '__main__':
    main()
