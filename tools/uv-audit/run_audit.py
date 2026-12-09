# -*- coding: utf-8 -*-
"""FSLTL 涂装 UV 批量审计：抽取 → 转 PNG → Blender 左右舷渲染 + UV 朝向统计 → GLB。

单个机型跑完即清理临时目录，只保留：
  out/<AIRCRAFT>/L.png, R.png, model.glb, meta.json
"""
import argparse
import json
import os
import shutil
import struct
import subprocess
import sys
import time
import zipfile
from pathlib import Path

ZIP = Path(r"D:\FlightWeb\FSLTL-Liveries\Liveries-1.7.0.zip")
WORK = Path(r"D:\FlightWeb\work\uv-audit-tmp")
OUT = Path(r"D:\FlightWeb\out\fsltl-uv-audit")
BLENDER = Path(r"D:\Blender292\blender.exe")
TEXCONV = Path(r"D:\App\DirectXTex\texconv.exe")
GLB_TOOL = Path(r"D:\FlightWeb\tools\make_png_glb.py")
RENDER_SCRIPT = Path(r"D:\FlightWeb\tools\uv-audit\blender_side_render.py")
PY = sys.executable
PREF_AIRLINES = ("_CCA", "_CES", "_CSN", "_CHH", "_CSZ", "_CQH", "_CXA", "_CBJ", "_CSH", "_CGH")


def dds_size(p):
    try:
        with open(p, "rb") as fh:
            head = fh.read(20)
        if head[:4] != b"DDS ":
            return None
        h, w = struct.unpack_from("<II", head, 12)
        return w, h
    except Exception:
        return None


def glb_stats(p):
    b = p.read_bytes()
    if b[:4] != b"glTF":
        return {"ok": False}
    total = struct.unpack_from("<I", b, 8)[0]
    ln, ty = struct.unpack_from("<II", b, 12)
    j = json.loads(b[20:20 + ln].decode("utf8").rstrip("\x00"))
    return {
        "ok": True,
        "bytes": len(b),
        "meshes": len(j.get("meshes", [])),
        "materials": len(j.get("materials", [])),
        "images": len(j.get("images", [])),
        "nodes": len(j.get("nodes", [])),
        "anims": len(j.get("animations", [])),
    }



def strip_invisible(gltf_path):
    """删掉使用 Invisible 材质的图元（MSFS 用它们做遮挡/切割体，Web 端会变成白块）。"""
    j = json.loads(gltf_path.read_text(encoding="utf-8-sig"))
    bad = {i for i, m in enumerate(j.get("materials", []))
           if "invisible" in (m.get("name") or "").lower()}
    if not bad:
        return 0
    removed = 0
    new_meshes = []
    remap = {}
    for i, mesh in enumerate(j.get("meshes", [])):
        keep = [pr for pr in mesh.get("primitives", []) if pr.get("material") not in bad]
        removed += len(mesh.get("primitives", [])) - len(keep)
        if keep:
            remap[i] = len(new_meshes)
            mesh["primitives"] = keep
            new_meshes.append(mesh)
    j["meshes"] = new_meshes
    for node in j.get("nodes", []):
        if "mesh" in node:
            if node["mesh"] in remap:
                node["mesh"] = remap[node["mesh"]]
            else:
                node.pop("mesh", None)
    gltf_path.write_text(json.dumps(j, ensure_ascii=False), encoding="utf-8")
    return removed


def pick_livery(tops, base):
    cands = [t for t in tops if t.startswith(base + "_") and "/" not in t]
    if not cands:
        return None
    for pref in PREF_AIRLINES:
        for t in cands:
            if pref in t:
                return t
    return sorted(cands)[0]


def build_index(z):
    tops = {}
    for i in z.infolist():
        top = i.filename.split("/")[0]
        tops.setdefault(top, []).append(i)
    bases = []
    for t, items in tops.items():
        gltfs = [i for i in items if i.filename.lower().endswith(".gltf")]
        if gltfs:
            bases.append(t)
    return tops, sorted(bases)


def pick_model(items, tex_name=""):
    """优先挑与涂装贴图同发动机/翼尖变体的模型目录（model.GE vs model.PW 等）。"""
    gltfs = [i for i in items if i.filename.lower().endswith(".gltf")]
    lod0 = [i for i in gltfs if "LOD0" in i.filename.upper() or "LOD_0" in i.filename.upper()]
    pool = lod0 or gltfs
    tn = (tex_name or "").upper()

    def score(i):
        folder = Path(i.filename).parent.name.upper()
        tok = folder.split(".")[-1] if "." in folder else ""
        hit = 1 if tok and tok in tn else 0
        return (hit, i.file_size)

    return max(pool, key=score)


def pick_livery_tex(items):
    dds = [i for i in items if i.filename.lower().endswith(".dds")]
    t = [i for i in dds if "_T." in i.filename.upper() or "_T.PNG" in i.filename.upper()]
    pool = t or dds
    return max(pool, key=lambda i: i.file_size) if pool else None


def extract(entries, dst_root, z):
    n = 0
    for i in entries:
        dst = dst_root / i.filename
        dst.parent.mkdir(parents=True, exist_ok=True)
        with z.open(i) as src, open(dst, "wb") as fh:
            fh.write(src.read())
        n += 1
    return n


def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, errors="ignore", **kw)
    return r


def process(aircraft, z, tops, args):
    t0 = time.time()
    outdir = OUT / aircraft
    meta_path = outdir / "meta.json"
    if meta_path.exists() and not args.force:
        return {"aircraft": aircraft, "status": "SKIP"}

    base_items = tops[aircraft]
    livery_top = pick_livery(list(tops.keys()), aircraft)
    _lv = pick_livery(list(tops.keys()), aircraft)
    _tex = pick_livery_tex(tops[_lv]) if _lv else None
    model = pick_model(base_items, Path(_tex.filename).name if _tex else "")
    model_name = Path(model.filename).name
    model_dir_in_zip = str(Path(model.filename).parent)

    tmp = WORK / aircraft
    if tmp.exists():
        shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True, exist_ok=True)

    # 基础包：模型目录同类文件 + 该机型所有 TEXTURE* 里的 dds/json/cfg
    base_ext = (".gltf", ".bin", ".xml", ".cfg", ".dds", ".json", ".png")
    base_entries = []
    for i in base_items:
        low = i.filename.lower()
        if not low.endswith(base_ext):
            continue
        if low.endswith(".gltf") and i.filename != model.filename:
            continue
        if "TEXTURE" in i.filename.upper() or str(Path(i.filename).parent) == model_dir_in_zip:
            base_entries.append(i)
    livery_entries = []
    livery_tex = None
    if livery_top:
        livery_entries = [i for i in tops[livery_top] if i.filename.lower().endswith((".dds", ".cfg"))]
        livery_tex = pick_livery_tex(tops[livery_top])

    n = extract(base_entries + livery_entries, tmp, z)
    gltf_path = tmp / model.filename
    pngdir = tmp / "_png"
    pngdir.mkdir(exist_ok=True)

    # 需要转换的贴图 = gltf images
    j = json.loads(gltf_path.read_text(encoding="utf-8-sig", errors="ignore"))
    uris = [im.get("uri", "") for im in j.get("images", [])]
    strip_invisible(gltf_path)
    t_uri = next((u for u in uris if "_T." in u.upper() or "_T.PNG" in u.upper()), None)

    dds_paths = []
    missing = []
    for u in uris:
        if not u:
            continue
        cands = list(tmp.rglob(Path(u).name))
        if cands:
            dds_paths.append(cands[0])
        else:
            missing.append(u)

    # 涂装层替换：livery T 覆盖基础 T
    livery_png_src = None
    if livery_tex is not None:
        livery_dds = tmp / livery_tex.filename
        if livery_dds.exists():
            livery_png_src = livery_dds

    to_convert = list(dds_paths)
    if livery_png_src and livery_png_src not in to_convert:
        to_convert.append(livery_png_src)

    if to_convert:
        big = []
        small = []
        for p in to_convert:
            wh = dds_size(p)
            if wh and max(wh) > 2048:
                big.append(str(p))
            else:
                small.append(str(p))
        for group, extra in ((big, ["-w", "2048", "-h", "2048"]), (small, [])):
            if not group:
                continue
            r = run([str(TEXCONV), "-y", "-o", str(pngdir), "-f", "rgba", "-ft", "png"] + extra + group)
            if r.returncode != 0 and "FAILED" in (r.stdout or ""):
                return {"aircraft": aircraft, "status": "FAIL_TEXCONV", "log": (r.stdout or "")[-400:]}

    # livery png 改名成 gltf 期望的名字
    if livery_png_src and t_uri:
        produced = pngdir / (livery_png_src.name + ".png")
        target = pngdir / (Path(t_uri).with_suffix("").name + ".png")
        if produced.exists():
            shutil.copyfile(produced, target)

    outdir.mkdir(parents=True, exist_ok=True)
    prefix = outdir / "side"
    uvjson = outdir / "uv.json"
    env = dict(os.environ, BLENDER_USER_CONFIG=r"D:\Blender292-user\config")
    r = run([str(BLENDER), "-b", "--python", str(RENDER_SCRIPT), "--",
             str(gltf_path), str(pngdir), str(prefix), str(uvjson)], env=env, timeout=600)
    if not uvjson.exists():
        return {"aircraft": aircraft, "status": "FAIL_RENDER", "log": (r.stdout or "")[-600:]}

    glb = outdir / "model.glb"
    r2 = run([PY, str(GLB_TOOL), str(gltf_path), str(pngdir), str(glb)])
    stats = glb_stats(glb) if glb.exists() else {"ok": False}

    uv = json.loads(uvjson.read_text(encoding="utf-8"))
    meta = {
        "aircraft": aircraft,
        "livery": livery_top,
        "model": model.filename,
        "files_extracted": n,
        "missing_textures": missing,
        "uv_neg_ratio": uv["uv"].get("neg_ratio"),
        "worst_objects": uv["uv"].get("worst_objects"),
        "render_errors": uv.get("errors"),
        "glb": stats,
        "sec": round(time.time() - t0, 1),
    }
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    uvjson.unlink(missing_ok=True)

    if args.keep_tmp:
        meta["tmp_kept"] = str(tmp)
    else:
        shutil.rmtree(tmp, ignore_errors=True)
    return {"aircraft": aircraft, "status": "OK", "uv_neg": meta["uv_neg_ratio"],
            "glb_mb": round(stats.get("bytes", 0) / 1048576, 1), "sec": meta["sec"]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*", default=None)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--keep-tmp", action="store_true")
    args = ap.parse_args()

    OUT.mkdir(parents=True, exist_ok=True)
    WORK.mkdir(parents=True, exist_ok=True)
    z = zipfile.ZipFile(ZIP)
    tops, bases = build_index(z)
    todo = bases if not args.only else [b for b in bases if b in set(args.only)]
    if args.limit:
        todo = todo[: args.limit]

    log_path = OUT / "run-log.jsonl"
    for i, ac in enumerate(todo, 1):
        try:
            rec = process(ac, z, tops, args)
        except Exception as e:
            rec = {"aircraft": ac, "status": "EXC", "error": repr(e)}
        rec["i"] = i
        rec["n"] = len(todo)
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
        print(json.dumps(rec, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
