#!/usr/bin/env python3
"""Paint an airline livery onto a hull's UV atlas, using geometry-derived bands.

    python tools/paint_livery.py --family a330 --airline CCA
    python tools/paint_livery.py --family a330 --airline CCA --calibrate-only

Geometry is calibrated per airframe: the fuselage barrel is sampled near the
centreline (so wings/T-tails cannot skew it), the fin is located by its own
bounding box, then colours are painted by (x, y, z). The UV→3D raster is cached
per family, so painting 125 airlines is cheap after the first one.
"""
import argparse
import io
import json
import os
import struct
import sys

import numpy as np
import trimesh
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PALETTE_FILE = os.path.join(ROOT, 'data', 'airlines.json')
# Two producers write logos, so each gets its own subdirectory:
#   simple/ — white silhouettes from tools/build_airline_logos.py
#   color/  — full-colour marks from tools/download_airline_logos.py
# Colour wins when both exist. The bare LOGO_DIR stays last so a tree baked by an
# older version of these scripts keeps working.
LOGO_DIR = os.path.join(ROOT, 'assets', 'logos')
LOGO_SEARCH_DIRS = [
    os.path.join(LOGO_DIR, 'color'),
    os.path.join(LOGO_DIR, 'simple'),
    LOGO_DIR,
]
CACHE_DIR = os.path.join(ROOT, '.livery-cache')
_LOGO_CACHE = {}


def load_logo(code):
    """Real airline mark as an RGBA array, or None when we have no logo."""
    code = code.upper()
    if code in _LOGO_CACHE:
        return _LOGO_CACHE[code]
    path = next(
        (p for p in (os.path.join(d, f'{code}.png') for d in LOGO_SEARCH_DIRS)
         if os.path.exists(p)),
        None,
    )
    if path is None:
        _LOGO_CACHE[code] = None
        return None
    im = Image.open(path).convert('RGBA')
    arr = np.asarray(im, np.float32) / 255.0
    _LOGO_CACHE[code] = arr
    return arr
FONT_CANDIDATES = [
    r'C:\Windows\Fonts\arialbd.ttf',
    r'C:\Windows\Fonts\segoeuib.ttf',
    r'C:\Windows\Fonts\bahnschrift.ttf',
]


def load_palettes():
    with open(PALETTE_FILE, encoding='utf8') as fh:
        raw = json.load(fh)
    return {k: (v['tail'], v['accent'], v.get('title') or k) for k, v in raw.items()}


def hex_rgb(value):
    v = value.lstrip('#')
    return tuple(int(v[i:i + 2], 16) / 255 for i in (0, 2, 4))


def load_font(size):
    for path in FONT_CANDIDATES:
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def read_glb(buf):
    magic, _ver, total = struct.unpack('<III', buf[:12])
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


def load_hull(path):
    """Load a hull with UVs aligned to the merged vertex order.

    ``trimesh.load(..., force='mesh')`` concatenates multi-primitive GLBs but
    can pair TEXCOORD_0 from the wrong primitive, which silently moves the fin
    island (observed on dash8/do328/erj/l410/sf34).  Rebuild from the scene
    graph so every primitive keeps its own UV accessor; single-primitive hulls
    keep the old fast path.
    """
    scene = trimesh.load(path, force='scene', process=False)
    geometries = getattr(scene, 'geometry', None) or {}
    if len(geometries) <= 1:
        return trimesh.load(path, force='mesh', process=False)
    vertices, faces, uvs, offset = [], [], [], 0
    for _parent, _node, data in scene.graph.to_edgelist():
        geom = geometries[data['geometry']]
        # Some FR24 hulls carry Path3D decorations (curves) next to the mesh.
        # They have no faces/UVs and must not be merged into the hull.
        if not isinstance(geom, trimesh.Trimesh):
            continue
        if geom.visual is None or geom.visual.uv is None:
            return trimesh.load(path, force='mesh', process=False)
        transform = np.asarray(data['matrix'], dtype=float)
        vertices.append(trimesh.transform_points(geom.vertices, transform))
        faces.append(geom.faces + offset)
        uvs.append(geom.visual.uv)
        offset += len(geom.vertices)
    if not vertices:
        return trimesh.load(path, force='mesh', process=False)
    mesh = trimesh.Trimesh(
        vertices=np.vstack(vertices), faces=np.vstack(faces), process=False
    )
    mesh.visual = trimesh.visual.TextureVisuals(uv=np.vstack(uvs))
    return mesh


def calibrate(mesh):
    """Fuselage centreline/radius + fin bbox, measured from this hull's vertices."""
    v = mesh.vertices
    lo, hi = v.min(0), v.max(0)
    L, H, S = hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]
    barrel = (
        (np.abs(v[:, 2]) < 0.07 * S)
        & (v[:, 0] > lo[0] + 0.18 * L)
        & (v[:, 0] < lo[0] + 0.82 * L)
    )
    if barrel.sum() < 40:
        barrel = (np.abs(v[:, 2]) < 0.12 * S) & (v[:, 0] > lo[0] + 0.15 * L)
    ys = v[barrel, 1]
    fus_lo, fus_hi = float(np.percentile(ys, 2)), float(np.percentile(ys, 98))
    cy = (fus_lo + fus_hi) / 2
    R = max((fus_hi - fus_lo) / 2, 0.02 * H)
    fin_sel = (
        (v[:, 0] > lo[0] + 0.68 * L)
        & (v[:, 1] > fus_hi + 0.15 * R)
    )
    # Some hangar hulls (A320/A380/Bell206) put only the fin TIP above the
    # barrel percentile, so the strict selection collapses to a thin sliver
    # and the logo shrinks to invisibility. If the measured fin is implausibly
    # short relative to the fuselage radius, relax to the rear 40% of the hull
    # and allow vertices down to the barrel top; measured CSL fins are all
    # >= 1.4x R, so this branch cannot fire on the validated CSL families.
    if fin_sel.sum() > 20:
        probe_h = float(v[fin_sel, 1].max() - v[fin_sel, 1].min())
        if probe_h < 0.8 * R:
            relaxed = (
                (v[:, 0] > lo[0] + 0.60 * L)
                & (v[:, 1] > fus_hi - 0.30 * R)
            )
            if relaxed.sum() > 20:
                fin_sel = relaxed
    if fin_sel.sum() > 20:
        fin = {
            'x0': float(v[fin_sel, 0].min()), 'x1': float(v[fin_sel, 0].max()),
            'y0': float(v[fin_sel, 1].min()), 'y1': float(v[fin_sel, 1].max()),
        }
    else:
        fin = {'x0': lo[0] + 0.75 * L, 'x1': hi[0], 'y0': fus_hi, 'y1': hi[1]}

    # Leading/trailing edge of the swept fin, sampled at 9 heights. Mapping a
    # logo to these chords (instead of the bbox) keeps it on the fin surface.
    n = 9
    chords = []
    fy0, fy1 = fin['y0'], fin['y1']
    span = max(fy1 - fy0, 1e-3)
    for k in range(n):
        lo_y = fy0 + span * k / n - span * 0.08
        hi_y = fy0 + span * (k + 1) / n + span * 0.08
        sel = fin_sel & (v[:, 1] >= lo_y) & (v[:, 1] <= hi_y)
        if sel.sum() > 6:
            chords.append((float(v[sel, 0].min()), float(v[sel, 0].max())))
        else:
            chords.append(None)
    for k in range(n):
        if chords[k] is not None:
            continue
        before = next((chords[j] for j in range(k - 1, -1, -1) if chords[j]), None)
        after = next((chords[j] for j in range(k + 1, n) if chords[j]), None)
        if before and after:
            t = (k - next(j for j in range(k - 1, -1, -1) if chords[j])) / (
                next(j for j in range(k + 1, n) if chords[j]) - next(j for j in range(k - 1, -1, -1) if chords[j])
            )
            chords[k] = (before[0] * (1 - t) + after[0] * t, before[1] * (1 - t) + after[1] * t)
        elif before:
            chords[k] = before
        elif after:
            chords[k] = after
        else:
            chords[k] = (fin['x0'], fin['x1'])

    return {'lo': lo, 'L': L, 'S': S, 'R': R, 'cy': cy,
            'fus_lo': fus_lo, 'fus_hi': fus_hi, 'fin': fin, 'chords': chords}


def rasterise(mesh, size):
    v, f, uv = mesh.vertices, mesh.faces, mesh.visual.uv
    pos = np.zeros((size, size, 3), np.float32)
    mask = np.zeros((size, size), bool)
    px = uv.copy()
    px[:, 0] *= size - 1
    px[:, 1] = (1.0 - uv[:, 1]) * (size - 1)
    for tri in f:
        p = px[tri]
        x0, x1 = max(0, int(np.floor(p[:, 0].min()))), min(size - 1, int(np.ceil(p[:, 0].max())))
        y0, y1 = max(0, int(np.floor(p[:, 1].min()))), min(size - 1, int(np.ceil(p[:, 1].max())))
        if x1 < x0 or y1 < y0:
            continue
        gx, gy = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        ax, ay, bx, by, cx, cy = p[0, 0], p[0, 1], p[1, 0], p[1, 1], p[2, 0], p[2, 1]
        d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
        if abs(d) < 1e-9:
            continue
        w0 = ((by - cy) * (gx - cx) + (cx - bx) * (gy - cy)) / d
        w1 = ((cy - ay) * (gx - cx) + (ax - cx) * (gy - cy)) / d
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -0.002) & (w1 >= -0.002) & (w2 >= -0.002)
        if not inside.any():
            continue
        world = (w0[..., None] * v[tri[0]] + w1[..., None] * v[tri[1]] + w2[..., None] * v[tri[2]])
        pos[gy[inside], gx[inside]] = world[inside]
        mask[gy[inside], gx[inside]] = True
    return pos, mask


def cached_positions(mesh, size, family):
    os.makedirs(CACHE_DIR, exist_ok=True)
    path = os.path.join(CACHE_DIR, f'{family}_{size}.npz')
    if os.path.exists(path):
        data = np.load(path)
        if data['pos'].shape[0] == size:
            return data['pos'], data['mask']
    pos, mask = rasterise(mesh, size)
    np.savez_compressed(path, pos=pos, mask=mask)
    return pos, mask


def text_mask(text, width, height, font):
    canvas = Image.new('L', (width, height), 0)
    draw = ImageDraw.Draw(canvas)
    bbox = draw.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    draw.text(((width - tw) / 2 - bbox[0], (height - th) / 2 - bbox[1]), text, 255, font=font)
    return np.asarray(canvas, np.float32) / 255.0


def fin_uv_mask(mesh, calib, size):
    """UV pixels covered by tail triangles, independent of overlapping islands.

    The global ``pos`` raster keeps only the last triangle at a shared UV pixel.
    On a few regional hulls the fin island overlaps another island, so the
    per-pixel ``is_fin`` test loses most of the tail. Painting directly from
    fin-only triangles keeps the tail colour on the surface even when the
    atlas is shared.
    """
    v, f, uv = mesh.vertices, mesh.faces, mesh.visual.uv
    lo, L = calib['lo'], calib['L']
    R, fus_hi, fin = calib['R'], calib['fus_hi'], calib['fin']
    is_fin_v = (
        (v[:, 0] > fin['x0'] - 0.02 * L)
        & (v[:, 1] > fus_hi + 0.05 * R)
        & (np.abs(v[:, 2]) < 0.30 * calib['S'])
    )
    keep = is_fin_v[f].all(axis=1)
    if not keep.any():
        return None
    px = uv.copy()
    px[:, 0] *= size - 1
    px[:, 1] = (1.0 - uv[:, 1]) * (size - 1)
    canvas = Image.new('L', (size, size), 0)
    draw = ImageDraw.Draw(canvas)
    for tri in f[keep]:
        draw.polygon(
            [(float(px[i, 0]), float(px[i, 1])) for i in tri],
            fill=255,
            outline=255,
        )
    return np.asarray(canvas) > 0


def paint(mesh, palette, calib, pos, mask, size, airline=None, fin_uv=None):
    tail, accent, title = palette
    tail_c, accent_c = np.array(hex_rgb(tail)), np.array(hex_rgb(accent))
    lo, L = calib['lo'], calib['L']
    cy, R, fus_hi, fin = calib['cy'], calib['R'], calib['fus_hi'], calib['fin']
    x, y, z = pos[..., 0], pos[..., 1], pos[..., 2]

    albedo = np.full((size, size, 3), (0.94, 0.95, 0.96), np.float32)
    # Fin frame: x normalised by the measured chord at that height. Using the
    # bbox instead clips a swept tail into a thin crescent.
    fh = max(fin['y1'] - fin['y0'], 1e-3)
    n = len(calib['chords'])
    vt = np.clip((y - fin['y0']) / fh, 0.0, 1.0)
    t = vt * (n - 1)
    k = np.clip(t.astype(int), 0, n - 2)
    f = t - k
    ch = np.array(calib['chords'], np.float32)
    x_lo = ch[k, 0] * (1 - f) + ch[k + 1, 0] * f
    x_hi = ch[k, 1] * (1 - f) + ch[k + 1, 1] * f
    chord = np.maximum(x_hi - x_lo, 1e-3)
    u = (x - x_lo) / chord
    v = 1.0 - vt
    # Paint the whole measured fin, not just its centre chord — the centre
    # chord is a thin strip and leaves the tail half white.
    S = calib['S']
    is_fin = (
        (x > fin['x0'] - 0.02 * L)
        & (y > fus_hi + 0.05 * R)
        & (np.abs(z) < 0.30 * S)
    )

    is_hull = np.abs(z) < 1.25 * R
    is_belly = is_hull & (y < cy - 0.35 * R)
    is_wing = np.abs(z) > 2.1 * R
    is_engine = (
        (np.abs(z) > 1.5 * R) & (np.abs(z) < 3.6 * R)
        & (y < cy - 0.15 * R) & (x < lo[0] + 0.55 * L)
    )
    albedo[is_wing] = (0.72, 0.75, 0.79)
    albedo[is_engine] = (0.88, 0.89, 0.91)
    albedo[is_belly] = (0.78, 0.80, 0.83)
    albedo[is_fin] = tail_c
    if fin_uv is not None:
        albedo[fin_uv] = tail_c

    side = is_hull & (np.abs(z) > 0.55 * R)
    band = side & (y > cy + 0.10 * R) & (y < cy + 0.28 * R)
    albedo[band] = accent_c
    ring = is_engine & (x < lo[0] + 0.18 * L) & (y < cy - 0.5 * R)
    albedo[ring] = tail_c

    # Fin emblem at the fin's actual chord centre for that height.
    ey = fin['y0'] + 0.55 * (fin['y1'] - fin['y0'])
    band_fin = is_fin & (np.abs(y - ey) < 0.22 * max(fin['y1'] - fin['y0'], 1.0))
    ex = float(x[band_fin].mean()) if band_fin.any() else (fin['x0'] + fin['x1']) / 2
    r = max(0.32 * (fin['y1'] - fin['y0']), 0.5 * R)
    logo = load_logo(airline) if airline else None
    if logo is not None:
        # Isotropic placement in world metres. Normalising x by chord and y by
        # fin height independently stretched round logos into ellipses.
        fin_px = x[is_fin]
        fin_py = y[is_fin]
        fcx = float(np.median(fin_px)) if fin_px.size else ex
        fcy = float(np.median(fin_py)) if fin_py.size else ey
        ch_w = np.array([c[1] - c[0] for c in calib['chords']], np.float32)
        positive = ch_w[ch_w > 0]
        median_chord = float(np.median(positive)) if positive.size else 2 * r
        fin_h = max(fin['y1'] - fin['y0'], 1e-3)
        mark = max(min(0.55 * fin_h, 0.92 * median_chord), 0.5 * R)
        ul = (x - fcx) / mark + 0.5
        vl = (fcy - y) / mark + 0.5
        inside = (
            is_fin & (ul >= 0) & (ul <= 1) & (vl >= 0) & (vl <= 1)
            & (y >= fin['y0']) & (y <= fin['y1'])
        )
        if inside.any():
            lh, lw = logo.shape[:2]
            ix = np.clip((ul[inside] * (lw - 1)).astype(int), 0, lw - 1)
            iy = np.clip((vl[inside] * (lh - 1)).astype(int), 0, lh - 1)
            alpha = (logo[iy, ix, 3] * 0.95)[..., None]
            albedo[inside] = albedo[inside] * (1 - alpha) + accent_c * alpha
    else:
        disc = is_fin & ((x - ex) ** 2 + (y - ey) ** 2 < r * r)
        core = is_fin & ((x - ex) ** 2 + (y - ey) ** 2 < (r * 0.55) ** 2)
        albedo[disc] = accent_c
        albedo[core] = (0.94, 0.95, 0.96)

    # A small ICAO code placard at the fin root. Several airlines share the
    # same brand palette and group logo (AirAsia affiliates, holding companies,
    # placeholder marks), so the tail alone can bake byte-identical atlases.
    # The code is a real fleet identifier and keeps every livery distinct
    # without inventing a fake tail pattern.
    if airline:
        code_mask = text_mask(airline.upper(), 512, 128, load_font(92))
        c_u0, c_u1 = 0.16, 0.84
        c_v0, c_v1 = 0.74, 0.97
        code_region = (
            is_fin & (u >= c_u0) & (u <= c_u1) & (v >= c_v0) & (v <= c_v1)
        )
        if code_region.any():
            cu = (u[code_region] - c_u0) / (c_u1 - c_u0)
            cv = (v[code_region] - c_v0) / (c_v1 - c_v0)
            ch, cw = code_mask.shape[:2]
            ix = np.clip((cu * (cw - 1)).astype(int), 0, cw - 1)
            iy = np.clip((cv * (ch - 1)).astype(int), 0, ch - 1)
            alpha = code_mask[iy, ix][..., None] * 0.92
            tail_lum = float(np.dot(tail_c, (0.2126, 0.7152, 0.0722)))
            ink = np.array((0.10, 0.11, 0.12)) if tail_lum > 0.62 else np.array((0.97, 0.98, 0.99))
            albedo[code_region] = albedo[code_region] * (1 - alpha) + ink * alpha

    # Registration under the wing as a second, geometry-independent code
    # carrier. On a few short-tail hulls (B717/B777) the fin-root strip is too
    # thin for the ICAO placard, so group affiliates with the same logo/palette
    # would still bake identical atlases.
    if airline:
        wing_code = text_mask(airline.upper(), 512, 96, load_font(64))
        w_x0, w_x1 = lo[0] + 0.40 * L, lo[0] + 0.55 * L
        w_z0, w_z1 = 2.15 * R, 3.35 * R
        wing_region = (
            is_wing & (z >= w_z0) & (z <= w_z1)
            & (x >= w_x0) & (x <= w_x1)
        )
        if wing_region.any():
            wx = (x[wing_region] - w_x0) / (w_x1 - w_x0)
            wz = (z[wing_region] - w_z0) / (w_z1 - w_z0)
            wh, ww = wing_code.shape[:2]
            ix = np.clip((wx * (ww - 1)).astype(int), 0, ww - 1)
            iy = np.clip((wz * (wh - 1)).astype(int), 0, wh - 1)
            alpha = wing_code[iy, ix][..., None] * 0.85
            albedo[wing_region] = albedo[wing_region] * (1 - alpha) + np.array((0.08, 0.09, 0.10)) * alpha

    # The low-poly fin only offers a narrow strip, so also place the brand mark
    # on the broad aft fuselage where it stays recognisable at normal zoom.
    if logo is not None and airline:
        lh, lw = logo.shape[:2]
        # Real fleet marks on a narrowbody/widebody fuselage are roughly half
        # the hull diameter tall (A330: ~3 m on a 6.1 m barrel). The old 0.75R
        # was closer to a small placard than a livery.
        sy0, sy1 = cy + 0.05 * R, cy + 1.00 * R
        # Preserve the mark's aspect ratio in world metres, otherwise a square
        # logo smears into a thin stripe along the long fuselage strip.
        side = sy1 - sy0
        cx0 = lo[0] + 0.24 * L
        sx0, sx1 = cx0 - side / 2, cx0 + side / 2
        side_logo = (
            is_hull & (np.abs(z) > 0.30 * R)
            & (x >= sx0) & (x <= sx1) & (y >= sy0) & (y <= sy1) & ~is_fin
        )
        if side_logo.any():
            us = (x[side_logo] - sx0) / (sx1 - sx0)
            vs = (sy1 - y[side_logo]) / (sy1 - sy0)
            ix = np.clip((us * (lw - 1)).astype(int), 0, lw - 1)
            iy = np.clip((vs * (lh - 1)).astype(int), 0, lh - 1)
            alpha = (logo[iy, ix, 3] * 0.98)[..., None]
            albedo[side_logo] = albedo[side_logo] * (1 - alpha) + accent_c * alpha

    # Titles on the forward fuselage. These atlas strips run right-to-left.
    title_lo = cy + 0.45 * R
    title_hi = max(fus_hi - 0.10 * R, title_lo + 0.35 * R)
    title_w_m = 0.28 * L
    title_h_m = title_hi - title_lo
    tw = 2048
    th = max(64, int(round(tw * title_h_m / max(title_w_m, 1e-3))))
    glyph_src = text_mask(title, tw, th, load_font(max(48, int(th * 0.62))))[:, ::-1]
    side_mask = is_hull & (np.abs(z) > 0.70 * R) & (y > title_lo) & (y < title_hi) & ~is_fin
    u = 1.0 - (x - (lo[0] + 0.34 * L)) / (0.28 * L)
    v = (title_hi - y) / (title_hi - title_lo)
    ix = np.clip((u * (tw - 1)).astype(int), 0, tw - 1)
    iy = np.clip((v * (th - 1)).astype(int), 0, th - 1)
    glyph = glyph_src[iy, ix]
    albedo[side_mask] = (
        albedo[side_mask] * (1 - glyph[side_mask, None])
        + tail_c * glyph[side_mask, None]
    )

    rgb = (np.clip(albedo, 0, 1) * 255).astype(np.uint8)
    rgb[~mask] = (245, 246, 248)
    return Image.fromarray(rgb, 'RGB')


def bake(base_glb, png, out_path):
    with open(base_glb, 'rb') as fh:
        js, bin_ = read_glb(fh.read())
    buf = io.BytesIO()
    png.save(buf, format='PNG', optimize=False)
    data = buf.getvalue()
    pad = (4 - len(bin_) % 4) % 4
    bin_ += b'\x00' * pad
    view = len(js.setdefault('bufferViews', []))
    js['bufferViews'].append({'buffer': 0, 'byteOffset': len(bin_), 'byteLength': len(data)})
    bin_ += data
    bin_ += b'\x00' * ((4 - len(bin_) % 4) % 4)
    js.setdefault('buffers', [{}])[0]['byteLength'] = len(bin_)
    js['images'] = [{'bufferView': view, 'mimeType': 'image/png'}]
    js['samplers'] = [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497}]
    js['textures'] = [{'sampler': 0, 'source': 0}]
    for mat in js.get('materials', []):
        pbr = mat.setdefault('pbrMetallicRoughness', {})
        pbr['baseColorTexture'] = {'index': 0}
        pbr['baseColorFactor'] = [1.0, 1.0, 1.0, 1.0]
        # Bluebell hull materials carry a white emissiveFactor. Without an
        # emissive texture that makes the whole aircraft self-lit and washes
        # out the paint; keep livery albedo lit by the scene, not by itself.
        if 'emissiveTexture' not in mat:
            mat['emissiveFactor'] = [0.0, 0.0, 0.0]
    parent = os.path.dirname(out_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(out_path, 'wb') as fh:
        fh.write(write_glb(js, bin_))


def preview(mesh, atlas, out_path):
    v, f, uv = mesh.vertices, mesh.faces, mesh.visual.uv
    arr = np.asarray(atlas, np.float32) / 255.0
    h, w = arr.shape[:2]
    cols = []
    for tri in f:
        c = uv[tri].mean(0)
        px = int(np.clip(c[0] * (w - 1), 0, w - 1))
        py = int(np.clip((1 - c[1]) * (h - 1), 0, h - 1))
        cols.append(arr[py, px])
    cols = np.array(cols)
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    from matplotlib.collections import PolyCollection
    fig, axs = plt.subplots(1, 3, figsize=(16, 4.4), facecolor='white')
    for ax, (label, ia, ib) in zip(axs, [('side', 0, 1), ('top', 0, 2), ('front', 2, 1)]):
        tris = v[f][:, :, [ia, ib]]
        c2 = cols
        if label == 'side':
            order = np.argsort(v[f].mean(1)[:, 2])
            tris, c2 = tris[order], cols[order]
        ax.add_collection(PolyCollection(tris, facecolors=c2, edgecolors='none'))
        blo, bhi = tris.reshape(-1, 2).min(0), tris.reshape(-1, 2).max(0)
        pad = max(bhi - blo) * 0.04
        ax.set_xlim(blo[0] - pad, bhi[0] + pad)
        ax.set_ylim(blo[1] - pad, bhi[1] + pad)
        ax.set_aspect('equal')
        ax.set_title(label)
        ax.axis('off')
    fig.tight_layout()
    fig.savefig(out_path, dpi=120)
    plt.close(fig)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--family', required=True)
    ap.add_argument('--airline', required=True)
    ap.add_argument('--models', default=os.path.join(ROOT, 'public', 'models', 'csl'))
    ap.add_argument('--size', type=int, default=768)
    ap.add_argument('--preview')
    ap.add_argument('--atlas')
    ap.add_argument('--out')
    ap.add_argument('--calibrate-only', action='store_true')
    args = ap.parse_args()

    palette = load_palettes().get(args.airline.upper())
    if not palette:
        sys.exit(f'no palette for {args.airline}')
    base = os.path.join(args.models, f'{args.family}.glb')
    mesh = load_hull(base)
    if mesh.visual.uv is None:
        sys.exit(f'{base} has no UVs')
    calib = calibrate(mesh)
    print(
        f"calib {args.family}: R={calib['R']:.2f} cy={calib['cy']:.2f} "
        f"fus=[{calib['fus_lo']:.2f},{calib['fus_hi']:.2f}] "
        f"fin_x=[{calib['fin']['x0']:.1f},{calib['fin']['x1']:.1f}] "
        f"fin_y=[{calib['fin']['y0']:.1f},{calib['fin']['y1']:.1f}]"
    )
    if args.calibrate_only:
        return
    pos, mask = cached_positions(mesh, args.size, args.family)
    fin_uv = fin_uv_mask(mesh, calib, args.size)
    atlas = paint(mesh, palette, calib, pos, mask, args.size, args.airline, fin_uv)
    if args.atlas:
        atlas.save(args.atlas)
    out = args.out or os.path.join(ROOT, 'public', 'models', 'liveries', args.family, f'{args.airline.upper()}.glb')
    bake(base, atlas, out)
    if args.preview:
        preview(mesh, atlas, args.preview)


if __name__ == '__main__':
    main()
