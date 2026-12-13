#!/usr/bin/env python3
"""Batch-paint every airline in data/airlines.json onto every CSL hull.

    python tools/paint_all.py --size 768
    python tools/paint_all.py --families a330,b777 --force
    python tools/paint_all.py --limit 2            # smoke test
"""
import argparse
import os
import sys
import time

import trimesh

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import paint_livery as P  # noqa: E402

FAMILIES = [
    'a310', 'a330', 'a340', 'b717', 'b757', 'b767', 'b777',
    'bae146', 'crj', 'dash8', 'do328', 'ejet', 'erj', 'l410', 'sf34',
]


BASE_FAMILIES = [
    'a320', 'a350', 'a380', 'b737', 'b787', 'atr72',
    'c172', 'citation2', 'bell206', 'ask21', 'f15', 'mq9',
    # b747 / airplane.glb has no UVs — cannot be painted (documented skip).
]

# Family key → hull filename when they differ (MODEL_ASSETS uses b789.glb).
BASE_HULL_ALIASES = {'b787': 'b789'}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--families', default=','.join(FAMILIES))
    ap.add_argument('--models', choices=['csl', 'base'], default='csl',
                    help='hull directory: public/models/csl or public/models')
    ap.add_argument('--size', type=int, default=768)
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--limit', type=int, default=0)
    args = ap.parse_args()

    palettes = P.load_palettes()
    families = [f.strip() for f in args.families.split(',') if f.strip()]
    started = time.time()
    total = 0

    for family in families:
        hull_dir = os.path.join(P.ROOT, 'public', 'models',
                                'csl' if args.models == 'csl' else '')
        hull_name = BASE_HULL_ALIASES.get(family, family) if args.models == 'base' else family
        base = os.path.join(hull_dir, f'{hull_name}.glb')
        if not os.path.exists(base):
            print(f'skip {family}: no hull ({base})', flush=True)
            continue
        mesh = P.load_hull(base)
        if mesh.visual.uv is None:
            print(f'skip {family}: no UVs', flush=True)
            continue
        calib = P.calibrate(mesh)
        pos, mask = P.cached_positions(mesh, args.size, family)
        fin_uv = P.fin_uv_mask(mesh, calib, args.size)
        made = 0
        for code, palette in palettes.items():
            out = os.path.join(P.ROOT, 'public', 'models', 'liveries', family, f'{code}.glb')
            if os.path.exists(out) and not args.force:
                continue
            if args.limit and made >= args.limit:
                break
            atlas = P.paint(mesh, palette, calib, pos, mask, args.size, code, fin_uv)
            P.bake(base, atlas, out)
            made += 1
        total += made
        print(f'{family}: {made} liveries ({time.time() - started:.0f}s)', flush=True)

    print(f'done {total} liveries in {time.time() - started:.0f}s')
    print('next: node tools/build-livery-manifest.mjs')


if __name__ == '__main__':
    main()
