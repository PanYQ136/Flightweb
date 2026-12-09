"""把机翼下 / 短舱后悬挂的孤立小三角（风扇叶片 / 反推碎片，共约 440 面）从机身
图集里剥出来，改用中性浅灰材质，避免各家图集在这些面上采样出黑块 / 彩色锯齿。

选区按面心坐标：y < -6.6，|z| > 8.0，x < 4.5（底模固有几何，HVN 对照组同样存在）。
只处理 material 0 的机身 primitive，已拆出的 cowl/lip/fairing primitive 保持不变。

用法: python tools/fix-b789-stray.py [BAW CSN ...]
"""
import argparse
import importlib.util
import os

import numpy as np

spec = importlib.util.spec_from_file_location('fx', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'bake-b789-engines.py'))
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LIVERY_DIR = os.path.join(ROOT, 'public', 'models', 'liveries', 'b789')

STRAY_COLOR = [0.78, 0.79, 0.80, 1.0]


def stray_mask(P, F):
    c = P[F].mean(axis=1)
    return (c[:, 1] < -5.5) & (np.abs(c[:, 2]) > 8.0) & (c[:, 0] < 4.5)


def fix_one(code):
    path = os.path.join(LIVERY_DIR, code + '.glb')
    js, bin_ = fx.load_glb(path)
    stray_mat = {
        'name': 'b789_stray_teeth',
        'pbrMetallicRoughness': {
            'baseColorFactor': STRAY_COLOR,
            'metallicFactor': 0.05,
            'roughnessFactor': 0.7,
        },
        'doubleSided': True,
    }
    js['materials'].append(stray_mat)
    stray_mat_id = len(js['materials']) - 1

    new_prims = []
    total_stray = 0
    for prim in js['meshes'][0]['primitives']:
        if prim.get('material', 0) != 0:
            new_prims.append(prim)
            continue
        attrs = dict(prim['attributes'])
        P = fx.accessor(js, bin_, attrs['POSITION']).astype(np.float64)
        F = fx.accessor(js, bin_, prim['indices']).reshape(-1, 3).astype(np.int64)
        m = stray_mask(P, F)
        total_stray += int(m.sum())
        if not m.any():
            new_prims.append(prim)
            continue
        _, body_acc = fx.add_primitive_data(js, bin_, F[~m].ravel())
        _, stray_acc = fx.add_primitive_data(js, bin_, F[m].ravel())
        body = {'attributes': attrs, 'indices': body_acc, 'mode': 4, 'material': 0}
        stray = {'attributes': attrs, 'indices': stray_acc, 'mode': 4, 'material': stray_mat_id}
        new_prims.extend([body, stray])

    js['meshes'][0]['primitives'] = new_prims
    fx.write_glb(path, js, bin_)
    print(f'{code}: 悬挂齿 {total_stray} 面 → {os.path.getsize(path)} bytes')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('codes', nargs='*', default=['BAW', 'CSN', 'QTR', 'UAL', 'SVA', 'HVN'])
    args = ap.parse_args()
    for c in args.codes:
        fix_one(c)


if __name__ == '__main__':
    main()
