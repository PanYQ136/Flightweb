"""把 787-9 短舱从"机翼图集"里剥出来，改用独立材质，消除引擎乱贴图。

背景：X-CSL 的 B789_fuse.obj 把发动机短舱（左右各 228 面）的 UV 摊在机翼
贴图区上，机翼一行一色 + 银色前缘锯齿，于是在 Cesium 里短舱出现蓝/银碎块、
QATAR 字标溢出到引擎等错位。图集里没有可用的短舱岛（风扇盘属于 anim.obj），
且全图 UV 覆盖率约 76%，找不到足够大的空白矩形，所以在 GLB 内部给短舱拆
出独立材质：短舱主体=漆面白，进气唇口=深金属灰，吊挂随短舱漆面。

用法: python tools/fix-b789-engines.py [--all]
"""
import argparse
import json
import os
import struct
import sys

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LIVERY_DIR = os.path.join(ROOT, 'public', 'models', 'liveries', 'b789')

# 各家短舱漆色（BAW/UAL/CSN 白，QTR 略灰）
COWL = {
    'BAW': [0.84, 0.85, 0.86, 1.0],
    'CSN': [0.84, 0.85, 0.86, 1.0],
    'UAL': [0.84, 0.85, 0.86, 1.0],
    'QTR': [0.78, 0.79, 0.81, 1.0],
    'ANA': [0.84, 0.85, 0.86, 1.0],
    'HVN': [0.84, 0.85, 0.86, 1.0],
    'SVA': [0.84, 0.85, 0.86, 1.0],
}
LIP = [0.13, 0.14, 0.16, 1.0]
LIP_DEPTH = 0.45  # 进气唇口沿机身轴向的宽度（米）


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
    """按共享顶点做并查集，返回每个面的连通分量号。"""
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


def split_engine(P, F):
    """返回 (短舱面掩码, 进气唇口面掩码)。"""
    lab = component_labels(P, F)
    nacelle = np.zeros(len(F), dtype=bool)
    for g in np.unique(lab):
        fs = np.where(lab == g)[0]
        if not (200 <= len(fs) <= 260):
            continue
        vv = np.unique(F[fs])
        b0, b1 = P[vv].min(0), P[vv].max(0)
        if b0[1] < -5.0 and abs(b0[2]) > 7.0 and (b1[0] - b0[0]) < 5.0:
            nacelle[fs] = True
    if nacelle.sum() == 0:
        raise SystemExit('未识别到短舱面')

    vv = np.unique(F[nacelle])
    x_front = P[vv, 0].min()
    lip = np.zeros(len(F), dtype=bool)
    # 1) 进气唇口：最前端 0.45 m
    centroid_x = P[F[nacelle]].mean(axis=1)[:, 0]
    lip[np.where(nacelle)[0][centroid_x <= x_front + LIP_DEPTH]] = True
    return nacelle, lip


def add_primitive_data(js, bin_, indices):
    """追加一个 uint32 索引 bufferView + accessor，返回 (bufferViewId, accessorId)。"""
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
    P = accessor(js, bin_, prim['attributes']['POSITION']).astype(np.float64)
    F = accessor(js, bin_, prim['indices']).reshape(-1, 3).astype(np.int64)
    chars = accessor(js, bin_, prim['attributes']['TEXCOORD_0'])  # noqa: F841

    nacelle, lip = split_engine(P, F)
    body = np.where(~nacelle)[0]
    cowl = np.where(nacelle & ~lip)[0]

    _, body_acc = add_primitive_data(js, bin_, F[body].ravel())
    _, cowl_acc = add_primitive_data(js, bin_, F[cowl].ravel())
    _, lip_acc = add_primitive_data(js, bin_, F[lip].ravel())

    base_mat = dict(js['materials'][0])
    cowl_mat = {
        'name': 'b789_engine_cowl',
        'pbrMetallicRoughness': {
            'baseColorFactor': COWL.get(code, COWL['BAW']),
            'metallicFactor': 0.1,
            'roughnessFactor': 0.55,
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
    js['materials'] = [base_mat, cowl_mat, lip_mat]

    attrs = dict(prim['attributes'])
    js['meshes'][0]['primitives'] = [
        {'attributes': attrs, 'indices': body_acc, 'mode': 4, 'material': 0},
        {'attributes': attrs, 'indices': cowl_acc, 'mode': 4, 'material': 1},
        {'attributes': attrs, 'indices': lip_acc, 'mode': 4, 'material': 2},
    ]

    write_glb(path, js, bin_)
    print(f'{code}: 短舱 {int(nacelle.sum())} 面（唇口 {int(lip.sum())} 面）→ {os.path.getsize(path)} bytes')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--all', action='store_true', help='同时处理 ANA/HVN/SVA')
    ap.add_argument('codes', nargs='*', help='只处理指定航司，如 BAW CSN')
    args = ap.parse_args()
    codes = args.codes or ['BAW', 'CSN', 'QTR', 'UAL']
    if args.all:
        codes += ['ANA', 'HVN', 'SVA']
    for code in codes:
        fix_one(code)


if __name__ == '__main__':
    main()

