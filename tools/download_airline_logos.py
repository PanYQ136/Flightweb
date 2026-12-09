#!/usr/bin/env python3
"""Download real, colour airline logos by ICAO callsign prefix.

    python tools/download_airline_logos.py

Source: spydogenesis/airlines-logo via jsDelivr (PNG, 200x200_v2, keyed by IATA).
Output: assets/logos/color/<ICAO>.png — consumed by tools/paint_livery.py.
Kept in its own subdirectory so it never overwrites the simple-icons marks that
tools/build_airline_logos.py writes to assets/logos/simple/.
"""
import io
import os
import sys
import urllib.request

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, 'assets', 'logos', 'color')
# Pinned to a commit SHA, not @latest: upstream has no semver tags, and an
# unpinned source silently changes the baked liveries between runs.
REV = '8c5f1ae3d25538bd1b649a7ad85b902528c612b6'
URL = (f'https://cdn.jsdelivr.net/gh/spydogenesis/airlines-logo@{REV}/'
       'airlines-logo/200x200_v2/{iata}.png')


def fetch(url, retries=3):
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'gev-logos'})
            with urllib.request.urlopen(req, timeout=45) as r:
                return r.read()
        except Exception:
            if i == retries - 1:
                raise


def main():
    sys.path.insert(0, os.path.join(ROOT, 'src', 'data'))
    # Registry is ESM; read the generated palette data plus a small IATA map.
    import json

    registry = {}
    js = os.path.join(ROOT, 'src', 'data', 'airlineRegistry.js')
    with open(js, encoding='utf8') as fh:
        text = fh.read()
    import re
    # Entries are A('CES', 'MU', ...) wrapped across lines, so anchor on the
    # call instead of on a ": A('...')" single-line shape (that matched 108/125).
    for m in re.finditer(r"A\(\s*'([A-Z]{3})'\s*,\s*'([A-Z0-9]{2})'", text):
        registry[m.group(1)] = m.group(2)

    os.makedirs(OUT, exist_ok=True)
    ok, missing = 0, []
    for icao, iata in sorted(registry.items()):
        try:
            raw = fetch(URL.format(iata=iata))
            im = Image.open(io.BytesIO(raw)).convert('RGBA')
            # Some source images have an opaque white canvas; drop it so the
            # mark can be composited over the tail/fuselage colour.
            px = im.load()
            w, h = im.size
            for y in range(h):
                for x in range(w):
                    r, g, b, a = px[x, y]
                    if a == 255 and r > 245 and g > 245 and b > 245:
                        px[x, y] = (r, g, b, 0)
            im.save(os.path.join(OUT, f'{icao}.png'))
            ok += 1
        except Exception:  # noqa: BLE001 - skip missing airline
            missing.append(f'{icao}/{iata}')
    print(f'real logos downloaded: {ok}, missing: {len(missing)}')
    if missing:
        print('missing:', ' '.join(missing))


if __name__ == '__main__':
    main()
