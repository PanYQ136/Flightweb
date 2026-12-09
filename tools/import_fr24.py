#!/usr/bin/env python3
"""Import the missing aircraft types from Flightradar24's open-source models.

Source: https://github.com/Flightradar24/fr24-3d-models (GPLv2; GPL notice in
public/models/fr24/LICENSE). The upstream files are glTF 1.0 (most have a
binary KHR_binary_glTF payload even when named .glb), so they are first packed
to glTF 2.0 with the official Cesium `gltf-pipeline` CLI, then normalized with
`tools/normalize_glb.py` to the project frame (Y-up, nose -X, bbox-centred,
metres).

This does not download into the repository. Pass --cache to keep the upstream
copies somewhere such as D:\\System\\文档\\Doubao\\...\\fr24-source for audit.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public" / "models" / "fr24"
NORMALIZER = ROOT / "tools" / "normalize_glb.py"
BASE_URL = "https://raw.githubusercontent.com/Flightradar24/fr24-3d-models/master/models"
NPX = shutil.which("npx.cmd") or shutil.which("npx") or shutil.which("npx.exe")
if not NPX:
    raise SystemExit("npx not found on PATH; install Node.js >= 20")
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

# key, source filename, display label, scale kind/value. The scale value is the
# real-world overall length (or rotor span for the helicopter), metres.
SPECS = [
    ("a332", "a332.glb", "Airbus A330-200", "length", 58.82),
    ("a343", "a343.glb", "Airbus A340-300", "length", 63.69),
    ("a359", "a359.glb", "Airbus A350-900", "length", 66.80),
    ("an225", "an225.gltf", "Antonov An-225", "length", 84.00),
    ("b736", "b736.glb", "Boeing 737-600", "length", 31.24),
    ("b748", "b748.glb", "Boeing 747-8i", "length", 76.25),
    ("b752", "b752.glb", "Boeing 757-200", "length", 47.32),
    ("b753", "b753.glb", "Boeing 757-300", "length", 54.25),
    ("b762", "b762.glb", "Boeing 767-200", "length", 48.51),
    ("b763", "b763.glb", "Boeing 767-300", "length", 54.94),
    ("b764", "b764.glb", "Boeing 767-400", "length", 61.14),
    ("b772", "b772.glb", "Boeing 777-200", "length", 63.73),
    ("b789", "b789.glb", "Boeing 787-9", "length", 62.81),
    ("beluga", "beluga.glb", "Airbus A300-600ST Beluga", "length", 56.70),
    ("crj9", "crj900.glb", "Bombardier CRJ900", "length", 36.40),
    ("cs100", "cs100.glb", "Airbus A220-100", "length", 34.70),
    ("cs300", "cs300.glb", "Airbus A220-300", "length", 38.70),
    ("e190", "e190.glb", "Embraer E190", "length", 36.24),
    ("ec135", "heli.glb", "Airbus EC135", "span", 10.20),
    ("pa28", "pa28.glb", "Piper PA-28", "length", 7.60),
]


def fetch(url: str, dst: Path, retries: int = 5) -> bytes:
    last = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "gev-fr24-import"})
            with urllib.request.urlopen(req, timeout=120) as response:
                data = response.read()
            if len(data) < 32:
                raise ValueError(f"short response: {len(data)} bytes")
            dst.write_bytes(data)
            return data
        except Exception as exc:  # noqa: BLE001 - retry upstream flakes
            last = exc
            time.sleep(2 + attempt * 3)
    raise last


def run(cmd: list[str], cwd: Path = ROOT) -> None:
    print("+", " ".join(str(x) for x in cmd))
    proc = subprocess.run(cmd, cwd=cwd, text=True, creationflags=CREATE_NO_WINDOW)
    if proc.returncode != 0:
        raise SystemExit(f"command failed ({proc.returncode}): {cmd}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", default=str(Path(os.environ.get("TEMP", "/tmp")) / "fr24-3d-models"))
    parser.add_argument("--only", default=None, help="comma-separated model keys")
    parser.add_argument("--force", action="store_true", help="re-download and re-convert existing cache")
    args = parser.parse_args()

    cache = Path(args.cache).resolve()
    cache.mkdir(parents=True, exist_ok=True)
    PUBLIC.mkdir(parents=True, exist_ok=True)
    only = set(args.only.split(",")) if args.only else None
    report = {"source": "https://github.com/Flightradar24/fr24-3d-models",
              "license": "GPL-2.0-only (see public/models/fr24/LICENSE)",
              "imported": []}

    for key, filename, label, scale_kind, scale_value in SPECS:
        if only and key not in only:
            continue
        src = cache / filename
        if args.force or not src.exists() or src.stat().st_size < 32:
            print(f"download {filename}")
            fetch(f"{BASE_URL}/{filename}", src)
        sha = hashlib.sha256(src.read_bytes()).hexdigest()
        packed = cache / f"{key}-v2.glb"
        if args.force or not packed.exists() or packed.stat().st_size < 32:
            # gltf-pipeline accepts glTF 1.0 binary/text and writes glTF 2.0 GLB.
            run([NPX, "--yes", "gltf-pipeline", "-i", str(src), "-o", str(packed)])
        meta_path = cache / f"{key}.meta.json"
        out = PUBLIC / f"{key}.glb"
        cmd = [sys.executable, str(NORMALIZER), "--in", str(packed), "--out", str(out),
               "--source", "z-up", "--yaw-deg", "180", f"--{scale_kind}-m", str(scale_value),
               "--label", label, "--json", str(meta_path)]
        run(cmd)
        meta = json.loads(meta_path.read_text(encoding="utf8")) if meta_path.exists() else {}
        report["imported"].append({
            "key": key, "label": label, "sourceFile": filename,
            "sourceSha256": sha, "url": f"/models/fr24/{key}.glb",
            "scale": {scale_kind + "M": scale_value},
            "radiusM": meta.get("radiusM"), "bellyM": meta.get("bellyM"),
            "dims": meta.get("dims"), "verts": meta.get("verts"), "faces": meta.get("faces"),
        })
        print(f"OK {key}: radius={meta.get('radiusM')} belly={meta.get('bellyM')}")

    report_path = cache / "fr24-import.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf8")
    print(f"\nreport: {report_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
