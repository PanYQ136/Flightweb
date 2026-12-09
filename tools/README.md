# Tools

CLI scripts for fetching, rendering, and reprojecting geospatial imagery. All tools read the Google Maps API key from `.env` automatically.

Output paths are per-tool (P3-11 口径修正): imagery tools default to `output/`
(gitignored); logo tools write `assets/logos/{simple,color}/`; livery tools write
`public/models/liveries/<family>/`; manifest regeneration writes
`src/domain/liveryManifest.js`. Each section below states its own destination.

When invoking these tools from a separate project, set `FLIGHT_WEB_PROJECT_ROOT`
to this repository's absolute directory (see `scripts/project-root.mjs`).
Environment files, dependencies and relative output paths resolve there; bundled
rendering HTML stays with the tool. Without it, paths resolve from the location
of the tool file itself.

## Prerequisites

- Node.js >= 20.11 (`package.json` `engines` — `build-livery-manifest.mjs` uses
  `import.meta.dirname`)
- `sharp` and `puppeteer-core` (devDependencies — `npm install`)
- Chrome for the rendering tools: resolved from `CHROME_PATH`, else the puppeteer
  download cache, else system Chrome/Edge (`scripts/chrome-exec.mjs`)
- Google Maps API key in `.env` as `GOOGLE_MAPS_API_KEY` (or
  `GOOGLE_MAPS_SERVER_API_KEY` for server-side keys)
- APIs enabled on your Google Cloud project: **Map Tiles API**, **Street View Static API**
- Python 3.10+ with `pip install -r tools/requirements.txt`
---

## sat-ortho.mjs

Stitches satellite tiles from the Map Tiles API into a single ortho image centered on a lat/lon.

```sh
# 2K ortho at zoom 21 (~6.4 cm/pixel, ~132m coverage)
node tools/sat-ortho.mjs --lat 30.266476 --lon -97.73719

# Zoom 20 for wider coverage (~264m), or zoom 22 for max detail (~3.7 cm/pixel)
node tools/sat-ortho.mjs --lat 30.266476 --lon -97.73719 --zoom 20 --size 2048
node tools/sat-ortho.mjs --lat 30.266476 --lon -97.73719 --zoom 22 --size 2048
```

| Option | Default | Description |
|--------|---------|-------------|
| `--lat` | — | Center latitude (required) |
| `--lon` | — | Center longitude (required) |
| `--zoom` | 21 | Tile zoom level (max typically 22) |
| `--size` | 2048 | Output square size in pixels |

Reports GSD, ground coverage, and NW/SE corner coordinates for georeferencing.

---

## streetview-headings.mjs

Fetches 8 Street View static images (one per compass heading) at a location, with optional first-order neighbor traversal.

```sh
# 8 images at the intersection
node tools/streetview-headings.mjs --lat 30.266476 --lon -97.73719

# Include all first-order neighbor locations (auto-deduped)
node tools/streetview-headings.mjs --lat 30.266476 --lon -97.73719 --neighbors

# Custom FOV and pitch
node tools/streetview-headings.mjs --lat 30.266476 --lon -97.73719 --fov 120 --pitch -10
```

| Option | Default | Description |
|--------|---------|-------------|
| `--lat` | — | Latitude (required) |
| `--lon` | — | Longitude (required) |
| `--fov` | 90 | Field of view in degrees (10-120) |
| `--pitch` | 0 | Camera pitch (-90 to 90) |
| `--size` | 640x640 | Image size (max 640 per axis) |
| `--step` | 45 | Heading step in degrees |
| `--neighbors` | off | Also fetch images from nearby Street View locations |

The `--neighbors` flag queries Google's panorama metadata for linked locations, deduplicates them by pano ID via the metadata API, and fetches 8 heading images from each unique neighbor within 15m.

---

## streetview-panorama.mjs

Fetches and stitches a full equirectangular panorama from the Map Tiles API (Street View tiles endpoint).

```sh
# Default zoom 3 → 4096x2048 panorama
node tools/streetview-panorama.mjs --lat 30.266476 --lon -97.73719

# Max resolution (zoom 5 → up to 16384x8192)
node tools/streetview-panorama.mjs --lat 30.266476 --lon -97.73719 --zoom 5
```

| Option | Default | Description |
|--------|---------|-------------|
| `--lat` | — | Latitude (required) |
| `--lon` | — | Longitude (required) |
| `--zoom` | 3 | Tile zoom 0-5 (higher = larger pano) |
| `--radius` | 50 | Search radius in meters for nearest panorama |

Output is a standard equirectangular JPEG suitable as input for `pano-pinhole.mjs`.

---

## pano-pinhole.mjs

Reprojects an equirectangular panorama into pinhole (perspective) camera views. Uses inverse mapping with bilinear interpolation — every output pixel is sampled from the panorama, so there are no holes.

```sh
# Single view: looking west, 90 deg FOV, 1920x1080
node tools/pano-pinhole.mjs --input output/panorama_30.266476_-97.73719.jpg --heading 270 --hfov 90

# All 8 compass headings from one panorama
node tools/pano-pinhole.mjs --input output/panorama_30.266476_-97.73719.jpg --all --hfov 90

# 2K output with narrow FOV
node tools/pano-pinhole.mjs --input output/panorama_30.266476_-97.73719.jpg --heading 180 --hfov 60 --width 2560 --height 1440

# Specify focal length instead of FOV
node tools/pano-pinhole.mjs --input output/panorama_30.266476_-97.73719.jpg --heading 90 --focal 2000

# 12 views at 30-degree steps
node tools/pano-pinhole.mjs --input output/panorama_30.266476_-97.73719.jpg --all --step 30 --hfov 90
```

| Option | Default | Description |
|--------|---------|-------------|
| `--input` | — | Equirectangular panorama JPEG (required) |
| `--heading` | 0 | Compass heading (0=N, 90=E, 180=S, 270=W) |
| `--pitch` | 0 | Pitch in degrees (positive=up) |
| `--roll` | 0 | Roll in degrees (positive=clockwise) |
| `--hfov` | 90 | Horizontal field of view in degrees |
| `--focal` | — | Focal length in pixels (overrides `--hfov`) |
| `--width` | 1920 | Output width |
| `--height` | 1080 | Output height |
| `--all` | off | Render all compass headings (ignores `--heading`) |
| `--step` | 45 | Heading step for `--all` mode |

Reports horizontal, vertical, and diagonal FOV plus equivalent focal length.

---

## cesium-render.mjs

Renders a CesiumJS 3D view to JPEG via headless Chromium with Google Photorealistic 3D tiles. Requires SwiftShader (no GPU).

```sh
# Look-at mode: camera looks at a target point from above
node tools/cesium-render.mjs --lookat-lat 30.266476 --lookat-lon -97.73719 --heading 180 --pitch -30 --height 25

# Top-down view at 80m
node tools/cesium-render.mjs --lookat-lat 30.266476 --lookat-lon -97.73719 --pitch -90 --height 80 --fov 90

# 2K output
node tools/cesium-render.mjs --lookat-lat 30.266476 --lookat-lon -97.73719 --heading 180 --pitch -30 --height 25 --width 2560 --height-px 1440

# Direct mode: camera placed at coordinates
node tools/cesium-render.mjs --lat 30.266476 --lon -97.73719 --heading 270 --pitch -15 --height 8
```

| Option | Default | Description |
|--------|---------|-------------|
| `--lat/--lon` | — | Camera position (direct mode) |
| `--lookat-lat/--lookat-lon` | — | Target to look at (lookat mode) |
| `--heading` | 0 | Compass heading |
| `--pitch` | -10 | Camera pitch (must be negative in lookat mode) |
| `--height` | 8 | Meters above ground |
| `--fov` | 60 | Vertical field of view |
| `--width` | 1280 | Image width |
| `--height-px` | 720 | Image height |
| `--sse` | 2 | Screen-space error (lower = sharper, slower) |
| `--timeout` | 30 | Max wait in seconds |

Uses progressive SSE refinement and automatic ground-height sampling. Street-level views are limited by Google's photogrammetry tile resolution.

---

## build-model-assets.mjs

Regenerates `src/domain/modelAssets.generated.js` from
`data/model-assets.json`.

```sh
node tools/build-model-assets.mjs
node tools/build-model-assets.mjs --check
```

The JSON registry is the single source of truth for model family URLs and
`bellyM` / `radiusM` / `label`. The generator validates the schema, rejects
duplicate URLs and unknown fields, and emits a frozen `MODEL_ASSETS` table.
`--check` only verifies that the generated file is current; CI / `npm test`
uses it to catch hand edits.

---

## build-livery-manifest.mjs

Regenerates `src/domain/liveryManifest.js` from what is actually on disk.

```sh
node tools/build-livery-manifest.mjs
```

Scans `public/models/liveries/<family>/*.glb` and rewrites the manifest keyed by
family. Files under 1 KB are skipped with a warning. A livery that is listed but
missing would 404 at runtime and demote the contact to a 2D icon, so the list is
always derived, never hand-edited.

---

## build-livery-glb.mjs

Bakes an airline livery into a GLB: same mesh, swapped base-colour atlas.

```sh
node tools/build-livery-glb.mjs \
  --base public/models/a320.glb \
  --atlas art/a320/CCA.png \
  --out  public/models/liveries/a320/CCA.glb
```

| Option | Default | Description |
|--------|---------|-------------|
| `--base` | — | Source hull GLB (required) |
| `--atlas` | — | PNG to embed as the base-colour texture (required) |
| `--out` | — | Destination GLB, directory created if needed (required) |

The GLB is rebuilt rather than patched in place: replacing an image changes the
BIN length and therefore every following `bufferView` offset. glTF 2.0 only.

---

## net_route_audit.mjs

Probes every upstream host twice — direct and through the local proxy — and sorts
them into ADD / KEEP_PROXY / BOTH_OK / BOTH_ERR. Hosts that answer direct but fail
through the proxy are the "fake down" ones: they belong in `NO_PROXY`.

```sh
# Scan (hosts auto-extracted from server code + start-dev.cmd NO_PROXY)
node tools/net_route_audit.mjs

# Scan and merge the ADD group into start-dev.cmd (add-only, never deletes)
node tools/net_route_audit.mjs --sync

node tools/net_route_audit.mjs --hosts a.com,b.com --proxy http://127.0.0.1:7890 --json
```

| Option | Default | Description |
|--------|---------|-------------|
| `--sync` | off | Merge ADD hosts into `start-dev.cmd`'s `set "NO_PROXY=..."` |
| `--hosts` | auto | Comma-separated host list to probe |
| `--urls` | — | JSON file mapping host → probe URL |
| `--proxy` | `http://127.0.0.1:7890` | Proxy to compare against |
| `--timeout` | 10000 | Per-probe timeout in ms |
| `--json` | off | Machine-readable output |

Exit code 2 means at least one host failed both ways. `--sync` rewrites the
`NO_PROXY` line in place; if `start-dev.cmd` is absent it reports the ADD set and
leaves the tree untouched instead of failing.

---

## import_csl.py

Imports a Bluebell/SDRangel CSL airframe as a project-native GLB.

```sh
python tools/import_csl.py A332 a330
```

| Argument | Description |
|----------|-------------|
| type | Upstream airframe code (e.g. `A332`) |
| family | Project family name; output is `public/models/csl/<family>.glb` |

Does the five steps every airframe needs: fetch glTF + shared `.bin`, drop the
missing livery texture reference, rotate to project convention (Y-up, nose -X),
centre the bbox, measure belly/radius/trail anchor. Paths resolve from the repo
root via `__file__`, not the cwd. Upstream ships geometry only, so imported
models get a neutral base colour — liveries come from `bake_csl_liveries.py`.
Requires `numpy` and `trimesh`.

Pass `--subdir types` when the hull is type-specific: `aircraftType.js` points
type entries at `public/models/csl/types/`, while family entries use the flat
`csl/` directory. Without the flag both land in `csl/` and the type entries 404.

```sh
python tools/import_csl.py A318 a318 --subdir types
```

---

## bake_csl_liveries.py

Bakes per-airline liveries for imported CSL hulls.

```sh
python tools/bake_csl_liveries.py --csl-root /path/to/Bluebell --dry-run
python tools/bake_csl_liveries.py --csl-root /path/to/Bluebell --force
```

| Option | Default | Description |
|--------|---------|-------------|
| `--csl-root` | — | Bluebell package root, the dir holding `BB_Airbus` … (required) |
| `--models` | `public/models/csl` | Hull directory |
| `--out` | `public/models/liveries` | Output directory |
| `--force` | off | Re-bake existing GLBs |
| `--dry-run` | off | Report what would be written |

Run `build-livery-manifest.mjs` afterwards so the runtime list matches the disk.

---

## build_airline_logos.py

Downloads monochrome airline marks from simple-icons and rasterises them.

```sh
python tools/build_airline_logos.py
```

Output `assets/logos/simple/<ICAO>.png` — 512² transparent, white silhouette.
The CDN is pinned to `simple-icons@16.38.0`: that package renames and drops marks
between majors, so `@latest` would let baked output drift with no code change.
`paint_livery.py` recolours these to the airline accent for the fin.

Coverage (P1-12): the ICAO set is derived from `src/domain/airlineRegistry.js`
(all 125 operators), with `LOGO_TITLES` acting only as simple-icons title
aliases. The legacy FlightMap tree's flat `public/logos/airlines/*.png`
(70×70) is **not** an input to this pipeline and is kept there as archive only.

---

## download_airline_logos.py

Downloads full-colour airline logos keyed by IATA, writes them keyed by ICAO.

```sh
python tools/download_airline_logos.py
```

Output `assets/logos/color/<ICAO>.png`. The source
(`spydogenesis/airlines-logo`) is pinned to a commit SHA because upstream has no
semver tags. Opaque white canvas pixels are made transparent so the mark
composites over the tail/fuselage colour. Registry pairs are parsed from
`src/domain/airlineRegistry.js` — entries wrap across lines, so the regex anchors on
`A('ICAO', 'IATA', …` rather than on a single-line shape (which only matched
108 of 125 airlines).

---

## paint_livery.py

Paints one airline onto one hull and exports the atlas (and optionally a GLB).

```sh
python tools/paint_livery.py --family a320 --airline CCA
python tools/paint_livery.py --family a320 --airline CCA --preview out.png
python tools/paint_livery.py --family a320 --airline CCA --calibrate-only
```

| Option | Default | Description |
|--------|---------|-------------|
| `--family` | — | Hull family (required) |
| `--airline` | — | Airline ICAO code (required) |
| `--models` | `public/models/csl` | Hull directory |
| `--size` | 768 | Atlas size in pixels |
| `--preview` | — | Also write a preview image to this path |
| `--atlas` | — | Write the atlas PNG to this path |
| `--out` | — | Write the baked GLB to this path |
| `--calibrate-only` | off | Compute the fin/logo placement and stop |

Logos are looked up in `assets/logos/color`, then `assets/logos/simple`, then the
bare `assets/logos` directory (back-compat with trees built before the split).

---

## paint_all.py

Batch-paints every airline in `data/airlines.json` onto every CSL hull.

```sh
python tools/paint_all.py --size 768
python tools/paint_all.py --families a330,b777 --force
python tools/paint_all.py --limit 2          # smoke test
```

| Option | Default | Description |
|--------|---------|-------------|
| `--families` | all CSL families | Comma-separated family list |
| `--models` | `csl` | `csl` (`public/models/csl`) or `base` (`public/models`) |
| `--size` | 768 | Atlas size in pixels |
| `--force` | off | Re-bake existing liveries |
| `--limit` | 0 (all) | Stop after N hulls, for smoke tests |

`b747` / `airplane.glb` has no UVs and is skipped by design.

---

## normalize_glb.py

Normalizes an external `.glb` into the project convention (Y-up, nose -X,
bbox-centred, metres) and prints the `MODEL_ASSETS` numbers, without leaving the
frame to hand-measure.

```sh
python tools/normalize_glb.py \
  --in art/fr24/a320.glb --out public/models/fr24/a320.glb \
  --source z-up --length-m 37.57 --label "Airbus A320" --json art/fr24/a320.json
```

| Option | Default | Description |
|--------|---------|-------------|
| `--in` | — | Source `.glb` (required). `.gltf` is rejected on purpose — pack it with gltf-pipeline first |
| `--out` | — | Destination `.glb` (required); parent directory is created |
| `--source` | `z-up` | Source frame: `z-up` (FlightGear/Bluebell: X span, Y up, Z length), `y-up` (nose +X), `y-up-negx` (already project frame, for a re-centre/re-scale pass) |
| `--yaw-deg` | 0 | Extra yaw about Y after the source rotation, for models that are off by 90/180° |
| `--length-m` / `--span-m` | — | Uniformly scale so the X length / Z span matches real metres; mutually exclusive |
| `--label` | — | Type name carried into the meta block |
| `--json` | — | Also write the meta block (`url`, `bellyM`, `radiusM`, `dims`, counts) here |
| `--dry-run` | off | Measure and print, write nothing |

Rotation, centring and measurement are imported from `import_csl.py` rather than
re-derived, so imported and external models share exactly one frame. Textures
are kept as-is: replacing an image shifts every later `bufferView` offset, so
downscaling to 256 px WebP is a separate deliberate step. Prints `WARN` when the
post-rotation X length is shorter than the Z span (nose probably not on X).

Test it by re-normalizing a model that is already in convention — the printed
`bellyM`/`radiusM` should reproduce the values in `aircraftType.js`.

---

## import_textured_glb.py

Imports a Draco-compressed, multi-texture aircraft GLB into the project
convention. `normalize_glb.py` deliberately leaves images alone and assumes
trimesh can load the source as one mesh; this tool handles the two cases that
broke on the supplied A35K: `KHR_draco_mesh_compression` and five separate
external WebP images with a broken `05_Texture_Albedo` URI.

```sh
python tools/import_textured_glb.py \
  --in  D:/FlightWeb/AircraftAssets_Example_A35K/01_GLB/A35K_whitebase.glb \
  --out public/models/csl/types/a35k.glb \
  --livery-out public/models/liveries/a35k/QTR.glb \
  --texture-dir D:/FlightWeb/AircraftAssets_Example_A35K/03_Texture_Albedo/A35K \
  --source y-up-negx --length-m 73.799 --drop-mesh gear \
  --fix-fuselage-side-uv --max-texture 2048 \
  --whiten-fuselage-text D:/FlightWeb/AircraftAssets_Example_A35K/03_Texture_Albedo/A35K/layers/03_text_layer.png \
  --label "Airbus A350-1000" \
  --meta D:/System/文档/Doubao/实时航班-模型流程/evidence/a35k-meta.json
```

`--drop-mesh gear` is deliberate: the source asset's landing gear is extended,
while the app renders aircraft in flight. The two A35K art fixes are also
deliberate: the supplied `QATAR` lettering is mirrored on one side and
upside-down on the other, and the text layer is black rather than the airline's
white. `--fix-fuselage-side-uv` flips UVs per side; `--whiten-fuselage-text`
recolours the text through the supplied alpha mask. Both sides and a close-up
were rendered before the livery was registered.

| Option | Default | Description |
|--------|---------|-------------|
| `--in` | — | Source `.glb` (required) |
| `--out` | — | Neutral base GLB (required); no image references |
| `--livery-out` | — | Optional textured GLB; source images converted to embedded PNG |
| `--texture-dir` | — | Directory holding the source images; falls back to relative URIs, then searches the asset root by basename |
| `--source` | `y-up-negx` | Source frame: `z-up`, `y-up` (nose +X), `y-up-negx` (already project frame) |
| `--yaw-deg` | 0 | Extra yaw about Y after `--source` |
| `--length-m` / `--span-m` | — | Uniform scale to real metres; mutually exclusive |
| `--max-texture` | 0 | Downscale embedded textures to at most this many pixels per axis; 0 keeps original |
| `--drop-mesh` | — | Comma-separated mesh names omitted from both outputs (e.g. `gear` for a flying hull); node indices are remapped |
| `--fix-fuselage-side-uv` | off | A35K source-art workaround: V-flip UVs on `+Z` fuselage and U-flip on `-Z`, so the `QATAR` lettering reads upright on both sides |
| `--whiten-fuselage-text` | — | Alpha mask painted white over the fuselage albedo; used for the A35K `03_text_layer.png` |
| `--label` | — | Type name written into GLB asset extras and metadata |
| `--meta` | — | Write measured `bellyM`, `radiusM`, `anchor`, dimensions, counts here |
| `--dry-run` | off | Decode/measure and print, write nothing |

The transform is baked into POSITION/NORMAL data (not a root wrapper), and
Draco is removed from the output, matching the fleet's uncompressed-geometry
policy. Non-identity node transforms are rejected rather than silently ignored.
The tool uses `DracoPy` and Pillow; both are in `tools/requirements.txt`.

---

## validate-livery-glbs.mjs

Checks the GLBs on disk for the failures that only show up at runtime: truncated
file, bad version, missing `TEXCOORD_0`, and dangling texture references (the
last one makes Cesium throw in `getImageIdFromTexture`, so that livery can never
load). Writes `_logs/glb-validate.json` (that directory is gitignored).

```sh
node tools/validate-livery-glbs.mjs                 # every GLB under public/models
node tools/validate-livery-glbs.mjs --liveries      # liveries only
node tools/validate-livery-glbs.mjs --family=b777   # one family
```

Run it after `paint_all.py` / `build-livery-glb.mjs` and before
`build-livery-manifest.mjs`: the manifest only records what exists, not whether
what exists is usable.

---

## Typical Workflow

```sh
# 1. Get a satellite ortho of an intersection
node tools/sat-ortho.mjs --lat 30.266476 --lon -97.73719 --zoom 21

# 2. Fetch a 4K panorama at the same location
node tools/streetview-panorama.mjs --lat 30.266476 --lon -97.73719

# 3. Extract 8 pinhole views from the panorama
node tools/pano-pinhole.mjs --input output/panorama_30.266476_-97.73719.jpg --all --hfov 90

# 4. Also grab the Street View static API versions for comparison
node tools/streetview-headings.mjs --lat 30.266476 --lon -97.73719

# 5. Render a 3D view of the same location from above
node tools/cesium-render.mjs --lookat-lat 30.266476 --lookat-lon -97.73719 --pitch -90 --height 50 --fov 90 --width 2560 --height-px 1440
```
