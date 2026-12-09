"""B789 短舱重做：独立材质 + 自绘短舱贴图（进气唇口/面板线/后段），并把机翼下
整流片从机翼图集里剥出来，避免碎块。

背景：X-CSL 的 B789_fuse.obj 把短舱与整流片的 UV 摊在机翼贴图上（机翼一行一色 +
银色前缘锯齿），Cesium 里就出现蓝/银碎块，QTR 的 QATAR 字标还溢到短舱。

用法: python tools/bake-b789-engines.py [--all] [BAW CSN ...]
"""
import argparse
import io
import json
import os
import struct

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LIVERY_DIR = os.path.join(ROOT, 'public', 'models', 'liveries', 'b789')

COWL = {
    'BAW': [0.84, 0.85, 0.86],
    'CSN': [0.84, 0.85, 0.86],
    'UAL': [0.84, 0.85, 0.86],
    'QTR': [0.78, 0.79, 0.81],
    'ANA': [0.84, 0.85, 0.86],
    'HVN': [0.84, 0.85, 0.86],
    'SVA': [0.84, 0.85, 0.86],
}
LIP = [0.13, 0.14, 0.16, 1.0]
LIP_DEPTH = 0.45
FAIRING = [0.80, 0.81, 0.82, 1.0]


def load_glb(path):
    buf = open(path, 'rb').read()
    assert buf[:4] == b'glTF', path
    off, js, bin_ = 12, None, b''
    while off < len(buf):
        ln, ct = struct.unpack('<II', buf[off:off + 8])
        chunk = buf[off + 8:off + 8 + ln]
        if ct == 0x4E4F534A:
            js = json.loads(chunk.decode('utf8').rstrip('\x00 '))
        elif ct == 0x004E4942:
            bin_ = chunk
        off += 8 + ln
    return js, bytearray(bin_)


def accessor(js, bin_, idx):
    a = js['accessors'][idx]
    bv = js['bufferViews'][a['bufferView']]
    off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
    comp = {'VEC3': 3, 'VEC2': 2, 'SCALAR': 1, 'VEC4': 4}[a['type']]
    dt = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}[a['componentType']]
    return np.frombuffer(bytes(bin_), dtype=dt, count=a['count'] * comp, offset=off).reshape(a['count'], comp)


def component_labels(P, F):
    parent = list(range(len(P)))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb

    for f in F:
        union(int(f[0]), int(f[1]))
        union(int(f[1]), int(f[2]))
    return np.array([find(int(f[0])) for f in F])


def classify(P, F):
    """返回 (短舱面, 进气唇口面, 整流片面)。"""
    lab = component_labels(P, F)
    nacelle = np.zeros(len(F), dtype=bool)
    fairing = np.zeros(len(F), dtype=bool)
    for g in np.unique(lab):
        fs = np.where(lab == g)[0]
        vv = np.unique(F[fs])
        b0, b1 = P[vv].min(0), P[vv].max(0)
        if 200 <= len(fs) <= 260 and b0[1] < -5.0 and abs(b0[2]) > 7.0 and (b1[0] - b0[0]) < 5.0:
            nacelle[fs] = True
        elif 55 <= len(fs) <= 75 and -5.0 < b0[1] < -2.0 and 9.0 < abs(b0[2]) < 11.5:
            fairing[fs] = True
    if nacelle.sum() == 0:
        raise SystemExit('未识别到短舱面')

    vv = np.unique(F[nacelle])
    x_front = P[vv, 0].min()
    lip = np.zeros(len(F), dtype=bool)
    centroid_x = P[F[nacelle]].mean(axis=1)[:, 0]
    lip[np.where(nacelle)[0][centroid_x <= x_front + LIP_DEPTH]] = True
    return nacelle, lip, fairing


def make_cowl_texture(color, size=(512, 256)):
    W, H = size
    base = np.array(color, dtype=np.float32)
    img = np.ones((H, W, 3), dtype=np.float32) * base

    # 上亮下暗的柱面感
    vv = np.linspace(1.0, 0.88, H)[:, None, None]
    img *= vv

    # 进气唇口（u 前 5%）
    img[:, :int(W * 0.05)] = np.array([0.16, 0.17, 0.19])
    # 唇口后的高光窄带
    img[:, int(W * 0.05):int(W * 0.075)] *= 1.12
    # 中段面板线
    for u in (0.55, 0.78):
        x = int(W * u)
        img[:, x:x + 2] *= 0.86
    # 后段（反推/尾喷口附近）压暗
    img[:, int(W * 0.93):] *= 0.8

    return Image.fromarray((np.clip(img, 0, 1) * 255).astype(np.uint8))


def add_image(js, bin_, pil_image):
    buf = io.BytesIO()
    pil_image.save(buf, format='PNG')
    data = buf.getvalue()
    while len(bin_) % 4:
        bin_.append(0)
    off = len(bin_)
    bin_.extend(data)
    bv_id = len(js['bufferViews'])
    js['bufferViews'].append({'buffer': 0, 'byteOffset': off, 'byteLength': len(data)})
    img_id = len(js['images'])
    js['images'].append({'bufferView': bv_id, 'mimeType': 'image/png'})
    tex_id = len(js['textures'])
    js.setdefault('textures', []).append({'sampler': 0, 'source': img_id})
    js.setdefault('samplers', [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497}])
    return tex_id


def add_float_accessor(js, bin_, array, comp, typ, target=None):
    while len(bin_) % 4:
        bin_.append(0)
    off = len(bin_)
    data = np.asarray(array, dtype=np.float32).tobytes()
    bin_.extend(data)
    bv = {'buffer': 0, 'byteOffset': off, 'byteLength': len(data)}
    if target:
        bv['target'] = target
    bv_id = len(js['bufferViews'])
    js['bufferViews'].append(bv)
    acc_id = len(js['accessors'])
    js['accessors'].append({'bufferView': bv_id, 'componentType': 5126, 'count': int(array.shape[0]), 'type': typ})
    return acc_id


def add_primitive_data(js, bin_, indices):
    while len(bin_) % 4:
        bin_.append(0)
    offset = len(bin_)
    data = np.asarray(indices, dtype=np.uint32)
    bin_.extend(data.tobytes())
    bv_id = len(js['bufferViews'])
    js['bufferViews'].append({'buffer': 0, 'byteOffset': offset, 'byteLength': data.nbytes, 'target': 34963})
    acc_id = len(js['accessors'])
    js['accessors'].append({'bufferView': bv_id, 'componentType': 5125, 'count': int(len(data)), 'type': 'SCALAR'})
    return bv_id, acc_id


def write_glb(path, js, bin_):
    js['buffers'][0]['byteLength'] = len(bin_)
    jsb = json.dumps(js, separators=(',', ':')).encode('utf8')
    while len(jsb) % 4:
        jsb += b' '
    while len(bin_) % 4:
        bin_.append(0)
    total = 12 + 8 + len(jsb) + 8 + len(bin_)
    with open(path, 'wb') as fh:
        fh.write(b'glTF')
        fh.write(struct.pack('<II', 2, total))
        fh.write(struct.pack('<II', len(jsb), 0x4E4F534A))
        fh.write(jsb)
        fh.write(struct.pack('<II', len(bin_), 0x004E4942))
        fh.write(bytes(bin_))


def fix_one(code):
    path = os.path.join(LIVERY_DIR, code + '.glb')
    js, bin_ = load_glb(path)
    prim = js['meshes'][0]['primitives'][0]
    attrs = dict(prim['attributes'])
    P = accessor(js, bin_, attrs['POSITION']).astype(np.float64)
    UV = accessor(js, bin_, attrs['TEXCOORD_0']).astype(np.float64)
    F = accessor(js, bin_, prim['indices']).reshape(-1, 3).astype(np.int64)

    nacelle, lip, fairing = classify(P, F)
    body = np.where(~nacelle & ~fairing)[0]
    cowl = np.where(nacelle & ~lip)[0]

    # 短舱 UV 重映射到自绘贴图
    nv = np.unique(F[nacelle])
    u0, u1 = UV[nv, 0].min(), UV[nv, 0].max()
    v0, v1 = UV[nv, 1].min(), UV[nv, 1].max()
    uv2 = UV.copy()
    uv2[nv, 0] = 0.02 + (UV[nv, 0] - u0) / max(u1 - u0, 1e-6) * 0.96
    uv2[nv, 1] = 0.03 + (UV[nv, 1] - v0) / max(v1 - v0, 1e-6) * 0.94
    uv2_acc = add_float_accessor(js, bin_, uv2, 2, 'VEC2')

    cowl_tex = add_image(js, bin_, make_cowl_texture(COWL.get(code, COWL['BAW'])))

    _, body_acc = add_primitive_data(js, bin_, F[body].ravel())
    _, cowl_acc = add_primitive_data(js, bin_, F[cowl].ravel())
    _, lip_acc = add_primitive_data(js, bin_, F[lip].ravel())
    _, fair_acc = add_primitive_data(js, bin_, F[np.where(fairing)[0]].ravel())

    base_mat = dict(js['materials'][0])
    cowl_mat = {
        'name': 'b789_engine_cowl',
        'pbrMetallicRoughness': {
            'baseColorTexture': {'index': cowl_tex},
            'baseColorFactor': [1.0, 1.0, 1.0, 1.0],
            'metallicFactor': 0.15,
            'roughnessFactor': 0.5,
        },
        'doubleSided': True,
    }
    lip_mat = {
        'name': 'b789_engine_inlet',
        'pbrMetallicRoughness': {
            'baseColorFactor': LIP,
            'metallicFactor': 0.65,
            'roughnessFactor': 0.3,
        },
        'doubleSided': True,
    }
    fair_mat = {
        'name': 'b789_wing_fairing',
        'pbrMetallicRoughness': {
            'baseColorFactor': FAIRING,
            'metallicFactor': 0.05,
            'roughnessFactor': 0.65,
        },
        'doubleSided': True,
    }
    js['materials'] = [base_mat, cowl_mat, lip_mat, fair_mat]

    cowl_attrs = dict(attrs)
    cowl_attrs['TEXCOORD_0'] = uv2_acc
    js['meshes'][0]['primitives'] = [
        {'attributes': attrs, 'indices': body_acc, 'mode': 4, 'material': 0},
        {'attributes': cowl_attrs, 'indices': cowl_acc, 'mode': 4, 'material': 1},
        {'attributes': attrs, 'indices': lip_acc, 'mode': 4, 'material': 2},
        {'attributes': attrs, 'indices': fair_acc, 'mode': 4, 'material': 3},
    ]

    write_glb(path, js, bin_)
    print(f'{code}: 短舱 {int(nacelle.sum())} 面 / 唇口 {int(lip.sum())} / 整流片 {int(fairing.sum())} → {os.path.getsize(path)}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--all', action='store_true')
    ap.add_argument('codes', nargs='*')
    args = ap.parse_args()
    codes = args.codes or ['BAW', 'CSN', 'QTR', 'UAL']
    if args.all:
        codes += ['ANA', 'HVN', 'SVA']
    for c in codes:
        fix_one(c)


if __name__ == '__main__':
    main()
