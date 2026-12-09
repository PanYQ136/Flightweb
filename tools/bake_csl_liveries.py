#!/usr/bin/env python3
"""Bake Bluebell CSL liveries into per-airline GLBs.

    python tools/bake_csl_liveries.py --csl-root "D:/CSL/Bluebell"

Input : a complete Bluebell package (OBJ + DDS/PNG textures), e.g.
        D:/CSL/Bluebell/BB_Airbus/A320/A320_AFR.dds
Output: public/models/liveries/<family>/<AIRLINE>.glb

Why this works: the glTF hulls in public/models/csl/ were converted from the
same OBJ files, so their UV layout matches these textures exactly. We only add
the image + sampler + texture and bind baseColorTexture — geometry, anchors and
measured belly/radius stay untouched.

Textures are NOT CC0: the Bluebell readme states the images are licensed
separately and may not be redistributed. Use them locally; do not republish the
baked GLBs.
"""
import argparse
import io
import json
import os
import struct
import sys

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# CSL type designator → project model family (only families we ship a hull for).
TYPE_TO_FAMILY = {
    'A310': 'a310',
    'A332': 'a330', 'A333': 'a330',
    'A343': 'a340',
    'B717': 'b717',
    'B752': 'b757',
    'B763': 'b767',
    'B772': 'b777',
    'B462': 'bae146', 'B463': 'bae146',
    'CRJ9': 'crj',
    'DH8D': 'dash8',
    'D328': 'do328',
    'E190': 'ejet',
    'E145': 'erj',
    'L410': 'l410',
    'SF34': 'sf34',
    # P3-10 备案：f100/f50/f70/sb20 在 public/models/csl/ 暂无底模，主循环按
    # missing_hull 计数跳过（不是缺陷）；补底模后无需改本表即可生效。
    'F100': 'f100', 'F50': 'f50', 'F70': 'f70', 'SB20': 'sb20',
}

SKIP_SUFFIXES = ('_LIT', '_NML', '_SPEC', '_NIGHT')


def read_glb(buf):
    magic, version, total = struct.unpack('<III', buf[:12])
    if magic != 0x46546C67:
        raise ValueError('not a GLB')
    offset, js, bin_ = 12, None, b''
    while offset < total:
        length, ctype = struct.unpack('<II', buf[offset:offset + 8])
        data = buf[offset + 8:offset + 8 + length]
        if ctype == 0x4E4F534A:
            js = json.loads(data.decode('utf8').rstrip('\x00 '))
        elif ctype == 0x004E4942:
            bin_ = data
        offset += 8 + length
    return js, bin_


def write_glb(js, bin_):
    jb = json.dumps(js, separators=(',', ':')).encode('utf8')
    jb += b' ' * ((4 - len(jb) % 4) % 4)
    bb = bin_ + b'\x00' * ((4 - len(bin_) % 4) % 4)
    out = struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(jb) + 8 + len(bb))
    out += struct.pack('<II', len(jb), 0x4E4F534A) + jb
    out += struct.pack('<II', len(bb), 0x004E4942) + bb
    return out


def to_png(path, max_size=1024):
    """DDS (DXT1/3/5) or PNG → PNG bytes, downscaled to the atlas budget."""
    im = Image.open(path)
    has_alpha = im.mode in ('RGBA', 'LA') or 'transparency' in im.info
    im = im.convert('RGBA' if has_alpha else 'RGB')
    if max(im.size) > max_size:
        scale = max_size / max(im.size)
        im = im.resize((max(1, int(im.width * scale)), max(1, int(im.height * scale))), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def bake(base_glb, png_bytes, out_path):
    with open(base_glb, 'rb') as fh:
        js, bin_ = read_glb(fh.read())

    pad = (4 - len(bin_) % 4) % 4
    if pad:
        bin_ += b'\x00' * pad
    view_index = len(js.setdefault('bufferViews', []))
    js['bufferViews'].append({'buffer': 0, 'byteOffset': len(bin_), 'byteLength': len(png_bytes)})
    bin_ += png_bytes
    if len(bin_) % 4:
        bin_ += b'\x00' * ((4 - len(bin_) % 4) % 4)
    js.setdefault('buffers', [{}])[0]['byteLength'] = len(bin_)

    js['images'] = [{'bufferView': view_index, 'mimeType': 'image/png'}]
    js['samplers'] = [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497}]
    js['textures'] = [{'sampler': 0, 'source': 0}]

    for mat in js.get('materials', []):
        pbr = mat.setdefault('pbrMetallicRoughness', {})
        pbr['baseColorTexture'] = {'index': 0}
        pbr['baseColorFactor'] = [1.0, 1.0, 1.0, 1.0]
        # Bluebell materials often carry a white emissiveFactor. Without an
        # emissive texture that makes the whole hull self-lit; livery baking
        # must keep the paint lit by the scene, not by itself.
        mat['emissiveFactor'] = [0.0, 0.0, 0.0]

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, 'wb') as fh:
        fh.write(write_glb(js, bin_))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--csl-root', required=True, help='Bluebell package root (contains BB_Airbus, ...)')
    ap.add_argument('--models', default=os.path.join(ROOT, 'public', 'models', 'csl'))
    ap.add_argument('--out', default=os.path.join(ROOT, 'public', 'models', 'liveries'))
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    root = args.csl_root
    if not os.path.isdir(root):
        sys.exit(f'not a directory: {root}')

    made = skipped = missing_hull = 0
    for bb in sorted(os.listdir(root)):
        bb_dir = os.path.join(root, bb)
        if not (bb.startswith('BB_') and os.path.isdir(bb_dir)):
            continue
        for type_code in sorted(os.listdir(bb_dir)):
            family = TYPE_TO_FAMILY.get(type_code.upper())
            if not family:
                continue
            base = os.path.join(args.models, f'{family}.glb')
            if not os.path.exists(base):
                missing_hull += 1
                continue
            tdir = os.path.join(bb_dir, type_code)
            if not os.path.isdir(tdir):
                continue
            for name in sorted(os.listdir(tdir)):
                stem, ext = os.path.splitext(name)
                if ext.lower() not in ('.dds', '.png'):
                    continue
                if any(stem.upper().endswith(s) for s in SKIP_SUFFIXES):
                    continue
                parts = stem.split('_')
                if len(parts) != 2:
                    continue
                airline = parts[1].upper()
                if len(airline) != 3:
                    continue
                out_path = os.path.join(args.out, family, f'{airline}.glb')
                if os.path.exists(out_path) and not args.force:
                    skipped += 1
                    continue
                if args.dry_run:
                    print(f'would bake {family}/{airline} from {name}')
                    made += 1
                    continue
                try:
                    png = to_png(os.path.join(tdir, name))
                    bake(base, png, out_path)
                    made += 1
                except Exception as exc:  # noqa: BLE001 - one bad texture must not stop the batch
                    print(f'skip {name}: {type(exc).__name__} {exc}')

    print(f'baked {made}, skipped {skipped}, types without a hull {missing_hull}')
    if made and not args.dry_run:
        print('next: node tools/build-livery-manifest.mjs')


if __name__ == '__main__':
    main()
