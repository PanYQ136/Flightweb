#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按机型从 FSLTL Liveries 1.7.0 远程分片包中只取 LOD0 glTF+BIN。

用法: python fsltl_remote_lod0.py --out D:\\... <FAMILY ...>
FAMILY 形如 a320，匹配 zip 内 FSLTL_A320。
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.environ.get("FSLTL_TOOLS", r"D:\FlightWeb\04-工具链\tools"))
import fsltl_remote_zip as rz  # noqa: E402

RE = re.compile(r"^(FSLTL_[A-Z0-9_]+)/(model[^/]*)/(.+LOD0)\.gltf$", re.I)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("families", nargs="+")
    args = ap.parse_args()

    want = {f"FSLTL_{f.upper()}" for f in args.families}
    zf, reader = rz.open_zip()
    infos = zf.infolist()
    by_name = {i.filename: i for i in infos}

    hits = {}
    for i in infos:
        m = RE.match(i.filename)
        if m and m.group(1) in want:
            hits.setdefault((m.group(1), m.group(2)), []).append(i)

    out_json = {}
    for (fam, model_dir), items in sorted(hits.items()):
        dest = os.path.join(args.out, fam, model_dir)
        os.makedirs(dest, exist_ok=True)
        got = []
        for info in items:
            data = zf.read(info)
            path = os.path.join(dest, os.path.basename(info.filename))
            with open(path, "wb") as fh:
                fh.write(data)
            got.append(os.path.basename(path))
            # 同目录的 .bin
            try:
                doc = json.loads(data.decode("utf-8"))
            except Exception:
                continue
            for buf in doc.get("buffers", []):
                uri = buf.get("uri")
                if not uri or uri.startswith("data:"):
                    continue
                sib = info.filename.rsplit("/", 1)[0] + "/" + uri
                si = by_name.get(sib)
                if si and os.path.basename(sib) not in got:
                    with open(os.path.join(dest, os.path.basename(sib)), "wb") as fh:
                        fh.write(zf.read(si))
                    got.append(os.path.basename(sib))
        out_json[f"{fam}/{model_dir}"] = got
        print(f"OK {fam}/{model_dir} {len(got)} files -> {dest}")
    print(json.dumps({"count": len(out_json)}, ensure_ascii=False))
    print(f"# requests={reader.requests} bytes={reader.bytes/1048576:.1f}MB", file=sys.stderr)


if __name__ == "__main__":
    main()
