#!/usr/bin/env python3
"""Restore legacy aircraft GLB textures to their highest-resolution source.

Keeps the current (normalized) geometry/materials and only swaps the embedded
image payloads, choosing the largest matching image among all source copies.
"""
import json, struct, os, sys, glob, shutil
from io import BytesIO
from PIL import Image

def load_glb(path):
    d = open(path, "rb").read()
    if d[:4] != b"glTF":
        raise ValueError("not GLB: " + path)
    off = 12
    jl, jt = struct.unpack_from("<II", d, off); off += 8
    js = json.loads(d[off:off+jl]); off += jl
    bl, bt = struct.unpack_from("<II", d, off); off += 8
    bn = d[off:off+bl]
    return js, bn

def tex_source(tex):
    if "source" in tex:
        return tex["source"]
    for v in (tex.get("extensions") or {}).values():
        if isinstance(v, dict) and "source" in v:
            return v["source"]
    return None

def image_list(js, bn, base_dir):
    """Return list of dicts: idx,name,mime,data,w,h,bv."""
    out = []
    imgs = js.get("images") or []
    if isinstance(imgs, dict):  # glTF 1.0 / KHR_binary_glTF
        buffers = js.get("buffers") or []
        bufdata = []
        for b in buffers:
            uri = b.get("uri", "")
            if uri.startswith("data:"):
                import base64
                bufdata.append(base64.b64decode(uri.split(",", 1)[1]))
            elif uri:
                bufdata.append(open(os.path.join(base_dir, uri), "rb").read())
            else:
                bufdata.append(b"")
        for i, (name, im) in enumerate(imgs.items()):
            ext = (im.get("extensions") or {}).get("KHR_binary_glTF") or {}
            bvname = ext.get("bufferView")
            data = b""
            if bvname:
                bv = js["bufferViews"][bvname]
                data = bufdata[bv.get("buffer", 0)][bv.get("byteOffset", 0):bv.get("byteOffset", 0)+bv["byteLength"]]
            w, h = ext.get("width", 0), ext.get("height", 0)
            if data and not (w and h):
                try:
                    g = Image.open(BytesIO(data)); w, h = g.size
                except Exception:
                    pass
            out.append(dict(idx=i, name=name, mime=ext.get("mimeType", im.get("mimeType", "")), data=data, w=w, h=h, bv=None))
        return out
    for i, im in enumerate(imgs):
        if not isinstance(im, dict):
            continue
        bv = im.get("bufferView")
        data = b""
        if isinstance(bv, int):
            v = js["bufferViews"][bv]
            data = bn[v.get("byteOffset", 0):v.get("byteOffset", 0)+v["byteLength"]]
        w = h = 0
        try:
            g = Image.open(BytesIO(data)); w, h = g.size
        except Exception:
            pass
        out.append(dict(idx=i, name=im.get("name", ""), mime=im.get("mimeType", ""), data=data, w=w, h=h, bv=bv))
    return out

def mat_map(js):
    """material name -> baseColor image index; and image -> set(material names)."""
    by_name = {}
    img_mats = {}
    textures = js.get("textures") or []
    for m in js.get("materials") or []:
        name = m.get("name") or ""
        bct = ((m.get("pbrMetallicRoughness") or {}).get("baseColorTexture") or {}).get("index")
        if bct is None or bct >= len(textures):
            continue
        si = tex_source(textures[bct])
        if si is None:
            continue
        by_name.setdefault(name, si)
        img_mats.setdefault(si, set()).add(name)
    return by_name, img_mats

def pick(cur, cur_mats, sources, cur_count):
    """Pick highest-area image among those that genuinely match this texture."""
    cands = []
    cname = (cur["name"] or "").lower()
    for si, src in enumerate(sources):
        for im in src["images"]:
            if not im["data"]:
                continue
            area = im["w"] * im["h"]
            score = 0
            if cname and im["name"].lower() == cname:
                score = 3
            else:
                for mn in cur_mats:
                    if src["mat_by_name"].get(mn) == im["idx"]:
                        score = max(score, 2); break
            if score:
                cands.append((score, area, si, im))
    if cands:
        cands.sort(key=lambda x: (x[0], x[1]), reverse=True)
        return cands[0][1], cands[0][0], cands[0][2], cands[0][3]
    # Only a genuine single-texture model may fall back to the source baseColor.
    if cur_count == 1 and sources:
        src = sources[0]
        base = [im for im in src["images"] if im["data"] and im["idx"] in set(src["mat_by_name"].values())]
        if base:
            im = max(base, key=lambda x: x["w"]*x["h"])
            return im["w"]*im["h"], 1, 0, im
    return None

def rebuild(js, bn, replacements):
    """replacements: image_idx -> (data, mime). Rebuild bufferViews and BIN."""
    bvs = js.get("bufferViews") or []
    old = []
    for v in bvs:
        old.append(bn[v.get("byteOffset", 0):v.get("byteOffset", 0)+v["byteLength"]])
    newdata = []
    for idx, (data, mime) in replacements.items():
        newdata.append((idx, data, mime))
    # append bufferViews for replaced images
    for idx, data, mime in newdata:
        js["bufferViews"].append({"buffer": 0, "byteOffset": 0, "byteLength": len(data)})
        js["images"][idx]["bufferView"] = len(js["bufferViews"]) - 1
        js["images"][idx]["mimeType"] = mime
    # rebuild bin
    out = bytearray()
    for i, v in enumerate(js["bufferViews"]):
        if i < len(old):
            data = old[i]
        else:
            data = newdata[i-len(old)][1]
        while len(out) % 4:
            out.append(0)
        v["byteOffset"] = len(out)
        v["byteLength"] = len(data)
        out.extend(data)
    while len(out) % 4:
        out.append(0)
    js["buffers"][0]["byteLength"] = len(out)
    # fix texture extensions for replaced images
    replaced = set(replacements)
    for tex in js.get("textures") or []:
        si = tex_source(tex)
        if si in replaced:
            tex["source"] = si
            ext = tex.get("extensions") or {}
            ext.pop("EXT_texture_webp", None)
            ext.pop("EXT_texture_avif", None)
            if ext:
                tex["extensions"] = ext
            else:
                tex.pop("extensions", None)
    used = js.get("extensionsUsed") or []
    still = any((t.get("extensions") or {}).get("EXT_texture_webp") for t in js.get("textures") or [])
    if not still and "EXT_texture_webp" in used:
        used.remove("EXT_texture_webp")
    js["extensionsUsed"] = used
    # serialize
    jb = json.dumps(js, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    bb = bytes(out)
    total = 12 + 8 + len(jb) + 8 + len(bb)
    outb = bytearray()
    outb += struct.pack("<III", 0x46546C67, 2, total)
    outb += struct.pack("<II", len(jb), 0x4E4F534A) + jb
    outb += struct.pack("<II", len(bb), 0x004E4942) + bb
    return bytes(outb), js

def main():
    manifest = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    result = []
    for item in manifest:
        target = item["target"]
        sources = item["sources"]
        js, bn = load_glb(target)
        cur_imgs = image_list(js, bn, os.path.dirname(target))
        loaded = []
        for sp in sources:
            try:
                sj, sb = load_glb(sp)
                loaded.append(dict(path=sp, images=image_list(sj, sb, os.path.dirname(sp)), mat_by_name=mat_map(sj)[0]))
            except Exception as e:
                result.append({"target": target, "source": sp, "error": str(e)})
        cur_map, cur_imgmats = mat_map(js)
        reps = {}
        for im in cur_imgs:
            cand = pick(im, cur_imgmats.get(im["idx"], set()), loaded, len(cur_imgs))
            if not cand:
                continue
            area, score, si, srcim = cand
            if area <= im["w"] * im["h"]:
                continue
            reps[im["idx"]] = (srcim["data"], srcim["mime"] or "image/png")
            result.append({"target": target, "image": im["idx"], "from": cur["path"] if False else "", "old": f'{im["w"]}x{im["h"]}',
                           "new": f'{srcim["w"]}x{srcim["h"]}', "source": loaded[si]["path"], "score": score})
        if not reps:
            result.append({"target": target, "skip": "no larger source"})
            continue
        out, newjs = rebuild(js, bn, reps)
        tmp = target + ".tmp"
        open(tmp, "wb").write(out)
        # validate
        vj, vb = load_glb(tmp)
        vimgs = image_list(vj, vb, os.path.dirname(tmp))
        print(f'{os.path.basename(target)}: {len(reps)} textures -> {[(x["w"],x["h"]) for x in vimgs]}')
        if item.get("apply"):
            shutil.move(tmp, target)
        else:
            os.remove(tmp)
    print(json.dumps(result, ensure_ascii=False, indent=1))

if __name__ == "__main__":
    main()


