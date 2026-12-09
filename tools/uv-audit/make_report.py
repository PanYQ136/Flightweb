# -*- coding: utf-8 -*-
"""把 out/fsltl-uv-audit/<机型>/side_*.png 拼成六向对照表 + 汇总 MD/CSV。"""
import json
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(r"D:\FlightWeb\out\fsltl-uv-audit")
VIEWS = ["px", "nx", "py", "ny", "pz", "nz"]
TILE_W, TILE_H = 500, 230
PER_SHEET = 6

metas = []
for d in sorted(OUT.iterdir()):
    if not d.is_dir():
        continue
    mp = d / "meta.json"
    if mp.exists():
        metas.append(json.loads(mp.read_text(encoding="utf-8")))
metas.sort(key=lambda m: m["aircraft"])

csv = OUT / "summary.csv"
with open(csv, "w", encoding="utf-8-sig") as fh:
    fh.write("aircraft,livery,uv_neg_ratio,glb_MB,glb_meshes,glb_images,sec,missing\n")
    for m in metas:
        fh.write("%s,%s,%s,%.1f,%s,%s,%s,%s\n" % (
            m["aircraft"], m.get("livery") or "", m.get("uv_neg_ratio"),
            m["glb"].get("bytes", 0) / 1048576, m["glb"].get("meshes"),
            m["glb"].get("images"), m.get("sec"), ";".join(m.get("missing_textures") or [])))

sheets = []
for si in range(0, len(metas), PER_SHEET):
    chunk = metas[si: si + PER_SHEET]
    W, H = TILE_W * 3, (TILE_H + 22) * 2 * len(chunk) + 28
    sheet = Image.new("RGB", (W, H), (24, 26, 30))
    draw = ImageDraw.Draw(sheet)
    draw.text((8, 8), "FSLTL 涂装 UV 六向目检 %d-%d / %d" % (si + 1, si + len(chunk), len(metas)),
              fill=(235, 235, 235))
    for r, m in enumerate(chunk):
        y0 = 28 + r * (TILE_H + 22) * 2
        draw.text((8, y0), "%s  %s  uv_neg=%s" % (m["aircraft"], (m.get("livery") or "").replace("FSLTL_", ""),
                                                  m.get("uv_neg_ratio")), fill=(255, 220, 120))
        for k, v in enumerate(VIEWS):
            p = OUT / m["aircraft"] / ("side_%s.png" % v)
            if not p.exists():
                continue
            im = Image.open(p).convert("RGB")
            im.thumbnail((TILE_W - 4, TILE_H - 4))
            cx = (k % 3) * TILE_W
            cy = y0 + 18 + (k // 3) * TILE_H
            sheet.paste(im, (cx + 2, cy))
            draw.text((cx + 6, cy + 2), v, fill=(120, 200, 255))
    p = OUT / ("contact_%02d.png" % (si // PER_SHEET + 1))
    sheet.save(p, optimize=True)
    sheets.append(p)

def sat_ratio(name):
    from PIL import Image
    p = OUT / name / "side_px.png"
    if not p.exists():
        return None
    im = Image.open(p).convert("RGB").resize((250, 105))
    px = list(im.getdata())
    n = 0
    for r, g, b in px:
        mx, mn = max(r, g, b), min(r, g, b)
        if mx > 60 and (mx - mn) / mx > 0.25:
            n += 1
    return round(n / len(px) * 100, 2)


for m in metas:
    m["sat"] = sat_ratio(m["aircraft"])

neg = sorted((m.get("uv_neg_ratio") or 0) for m in metas)
md = OUT / "UV审计汇总.md"
lines = [
    "# FSLTL 75 机型涂装 UV 审计",
    "",
    "## 覆盖",
    "- 机型：%d 个，每型抽 1 套涂装（优先国航/东航/南航等中国航司）" % len(metas),
    "- 每型产物：六向正交图 side_px/nx/py/ny/pz/nz.png、model.glb、meta.json",
    "- 链路：zip 抽取 → texconv DDS→PNG → msfs2blend 导入 Blender 2.92 → 剪影自动取景 + Cycles 六向出图 + UV 绕向统计 → GLB 打包 → 临时目录即时删除",
    "",
    "## 口径",
    "- `uv_neg`：全部三角形中 UV 面积为负的比例。源 UV 正常时约 0.2~0.5（部分 UV 岛天然反向）；接近 1.0 说明整块 UV 镜像。",
    "- 文字是否镜像以六向图目检为准，uv_neg 只作结构性预警。",
    "",
    "## 汇总",
    "- uv_neg：min %.3f / 中位 %.3f / max %.3f" % (neg[0], neg[len(neg) // 2], neg[-1]),
    "- GLB 打包失败：%d" % sum(1 for m in metas if not m["glb"].get("ok")),
    "- 疑似未套上涂装（彩色像素<0.5%%）：%s" % (", ".join(m["aircraft"] for m in metas if (m.get("sat") or 0) < 0.5) or "无"),
    "- 体积：%.0f MB" % (sum(f.stat().st_size for f in OUT.rglob("*") if f.is_file()) / 1048576),
    "",
    "## 明细",
    "| 机型 | 涂装 | uv_neg | 彩色% | GLB MB | 网格 | 贴图 |",
    "|---|---|---|---|---|---|---|",
]
for m in metas:
    lines.append("| %s | %s | %s | %s | %.1f | %s | %s |" % (
        m["aircraft"], (m.get("livery") or "").replace("FSLTL_", ""), m.get("uv_neg_ratio"), m.get("sat"),
        m["glb"].get("bytes", 0) / 1048576, m["glb"].get("meshes"), m["glb"].get("images")))
md.write_text("\n".join(lines), encoding="utf-8")
print(json.dumps({"metas": len(metas), "sheets": [str(p) for p in sheets]}, ensure_ascii=False))
