#!/usr/bin/env python3
"""Download real airline logos (simple-icons SVG via jsDelivr) and rasterise them.

    python tools/build_airline_logos.py

Output: assets/logos/simple/<AIRLINE_ICAO>.png — 512² transparent PNG, white
silhouette. The subdirectory keeps these marks separate from the colour logos
tools/download_airline_logos.py writes.
`paint_livery.py` recolours it to the airline accent and projects it onto the fin.

Source: https://cdn.jsdelivr.net/npm/simple-icons@16.38.0/icons/<slug>.svg
The icons are monochrome brand marks; no external image editor is required.
"""
import json
import os
import re
import sys
import urllib.request

from PIL import Image, ImageDraw
from svg.path import parse_path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, 'assets', 'logos', 'simple')
# Pinned: simple-icons renames and drops marks between majors, so @latest makes
# the baked output drift with no code change.
CDN = 'https://cdn.jsdelivr.net/npm/simple-icons@16.38.0/icons/{}.svg'
SIZE = 512

# ICAO callsign prefix → simple-icons title. Only unambiguous matches; fuzzy
# matches like "United" → "China United" are deliberately excluded.
LOGO_TITLES = {
    'ACA': 'Air Canada',
    'CCA': 'Air China',
    'AFR': 'Air France',
    'AIC': 'Air India',
    'AXM': 'AirAsia',
    'AIB': 'Airbus',
    'AAL': 'American Airlines',
    'BAW': 'British Airways',
    'BOE': 'Boeing',
    'CES': 'China Eastern Airlines',
    'CSN': 'China Southern Airlines',
    'DAL': 'Delta',
    'EZY': 'easyJet',
    'UAE': 'Emirates',
    'ETH': 'Ethiopian Airlines',
    'ETD': 'Etihad Airways',
    'FDX': 'FedEx',
    'IBE': 'Iberia',
    'IGO': 'IndiGo',
    'JAL': 'Japan Airlines',
    'JBU': 'JetBlue',
    'KLM': 'KLM',
    'LNI': 'Lion Air',
    'LOT': 'LOT Polish Airlines',
    'DLH': 'Lufthansa',
    'QTR': 'Qatar Airways',
    'RYR': 'Ryanair',
    'SBI': 'S7 Airlines',
    'SVA': 'Saudia',
    'SIA': 'Singapore Airlines',
    'SWA': 'Southwest Airlines',
    'THY': 'Turkish Airlines',
    'UAL': 'United Airlines',
    'UPS': 'UPS',
    'VIR': 'Virgin Atlantic',
    'WZZ': 'Wizz Air',
}


def slug(title):
    return re.sub(r'[^a-z0-9]', '', title.lower())


def fetch(url, retries=3):
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'gev-logos'})
            with urllib.request.urlopen(req, timeout=45) as r:
                return r.read().decode('utf8')
        except Exception:
            if i == retries - 1:
                raise


def rasterise(svg_text, size=SIZE):
    m = re.search(r'viewBox="0 0 ([\d.]+) ([\d.]+)"', svg_text)
    vb = (float(m.group(1)), float(m.group(2))) if m else (24.0, 24.0)
    d = re.search(r'<path[^>]*\bd="([^"]+)"', svg_text)
    if not d:
        raise ValueError('SVG has no <path>')
    path = parse_path(d.group(1))
    scale = size / max(vb)
    # Even-odd fill: simple-icons marks contain holes (e.g. the crane inside
    # Lufthansa's circle). Filling each subpath separately gives a solid disc.
    from PIL import ImageChops

    acc = Image.new('L', (size, size), 0)
    subpaths = []
    points = []
    for seg in path:
        if seg.__class__.__name__ == 'Move':
            if len(points) > 2:
                subpaths.append(points)
            points = []
        p = seg.point(0)
        points.append((float(p.real) * scale, float(p.imag) * scale))
        for i in range(1, 24):
            p = seg.point(i / 24)
            points.append((float(p.real) * scale, float(p.imag) * scale))
    if len(points) > 2:
        subpaths.append(points)

    for pts in subpaths:
        layer = Image.new('L', (size, size), 0)
        ImageDraw.Draw(layer).polygon(pts, fill=255)
        # Pillow's logical_xor requires 1-bit images; the luminance masks here
        # are 8-bit. Convert both operands, then return to L for putalpha().
        acc = ImageChops.logical_xor(acc.convert('1'), layer.convert('1')).convert('L')

    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    img.putalpha(acc)
    bbox = img.getbbox()
    if not bbox:
        raise ValueError('empty raster')
    return img.crop(bbox)


def registry_titles():
    """P1-12：覆盖率以 airlineRegistry.js 为唯一事实源（125 家），不再靠手写
    36 条字典漏掉其余航司。显式 LOGO_TITLES 仅作 simple-icons 标题别名覆盖。"""
    js = open(os.path.join(ROOT, 'src', 'data', 'airlineRegistry.js'),
              encoding='utf8').read()
    out = {}
    for m in re.finditer(r"([A-Z0-9]{3}): A\(\s*'([A-Z0-9]{3})',\s*'[^']*',\s*'([^']*)'", js):
        out[m.group(1)] = m.group(3)
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    titles = registry_titles()
    titles.update(LOGO_TITLES)  # 显式别名优先
    ok, fail = 0, []
    for code, title in titles.items():
        try:
            svg = fetch(CDN.format(slug(title)))
            img = rasterise(svg)
            img.save(os.path.join(OUT, f'{code}.png'))
            ok += 1
            print(f'{code}: {title} {img.size}')
        except Exception as exc:  # noqa: BLE001 - one bad icon must not stop the batch
            fail.append((code, title, str(exc)[:80]))
    print(f'logos ok {ok}, failed {len(fail)} (registry coverage {len(titles)})')
    for item in fail:
        print('  FAIL', item)
    print('logos written to', OUT)


if __name__ == '__main__':
    main()
