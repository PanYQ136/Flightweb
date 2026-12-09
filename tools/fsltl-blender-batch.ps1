# 用 Blender 官方导出器重导 FSLTL 机模（标准 glTF 2.0）
#
# 为什么走这条：MSFS 官方 Blender 插件（Asobo Multi-Exporter）
#   ① 官方声明只支持 Blender 3.3 / 3.6 / 4.2 / 4.5 LTS，本机是 5.3，装不上；
#   ② 官方文档明确"不能导入用 Package Builder 编译过的 glTF"，而 FSLTL 的 LOD0 正是编译产物。
#   所以同类文件只能：先修到 Blender 能读 → 用 Blender 官方 glTF 导出器（Khronos glTF-Blender-IO）
#   写成标准 glTF 2.0（零扩展、标准属性、动画全保留）。
#
# 用法：
#   pwsh -File tools\fsltl-blender-batch.ps1 -Only a320
#   pwsh -File tools\fsltl-blender-batch.ps1 -All
#
# 前置：D:\FlightWeb\03-生产源料\fsltl-posesrc\FSLTL_<机型>\...\*_LOD0.gltf 已就位（由 tools\fsltl_remote_lod0.py 从远程分片包按需抽取）；贴图 *_T.PNG.DDS 同目录。

param(
    [string]$Only = '',
    [switch]$All
)

$ErrorActionPreference = 'Stop'
$root      = 'D:\FlightWeb\flight-web'
$blender   = 'D:\App\blender.exe'
$bpyScript = Join-Path $root 'tools\fsltl_blender_reexport.py'
$work      = 'D:\FlightWeb\03-生产源料\fsltl-work\bl'
$outRoot   = Join-Path $root 'public\models\fsltl'
$texconv   = 'D:\App\DirectXTex\texconv.exe'
$node      = 'C:\Program Files\nodejs\node.exe'

New-Item -ItemType Directory -Path $work -Force | Out-Null

# 机型 -> 源 gltf 的映射（按需补充；未列出的机型跳过）
$sources = @{
    'a320' = 'D:\FlightWeb\03-生产源料\fsltl-posesrc\FSLTL_A320\model.CFM\FAIB_A320_CFM_LOD0.gltf'
}

$targets = if ($Only) { @($Only) } else { $sources.Keys }
if (-not $All -and -not $Only) { $targets = @('a320') }   # 默认只跑验证机型

foreach ($f in $targets) {
    if (-not $sources.ContainsKey($f)) { Write-Host "[skip] $f 未配置源路径"; continue }
    $src = $sources[$f]
    if (-not (Test-Path $src)) { Write-Host "[skip] $f 源不存在: $src"; continue }

    $tmp = Join-Path $work $f
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    Write-Host "=== $f ==="

    # 1) 最小合规化：只为让 Blender 能导入（VEC4 NORMAL / 非标准 COLOR_0 / MSFT_texture_dds 会被这里清掉）
    $inGlb = Join-Path $tmp "$f`_in.glb"
    & $node (Join-Path $root 'tools\fsltl-normalize.mjs') $src $inGlb --tex-color "$f`_T.png" --flipu
    if ($LASTEXITCODE -ne 0) { Write-Host "[fail] normalize $f"; continue }

    # 2) 底图 DDS → PNG（Blender 读不了 DDS，缺失会退化成 4x4 占位）
    $dds = Get-ChildItem (Split-Path $src) -Filter '*_T.PNG.DDS' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $dds) { $dds = Get-ChildItem (Join-Path (Split-Path $src) '..\TEXTURE') -Filter '*_T.PNG.DDS' -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if ($dds) {
        & $texconv -f R8G8B8A8_UNORM -ft png -o $tmp -y $dds.FullName | Out-Null
        $png = Get-ChildItem $tmp -Filter '*.PNG.png' | Select-Object -First 1
        if ($png) { Copy-Item $png.FullName (Join-Path $tmp "$f`_T.png") -Force }
    } else {
        Write-Host "[warn] $f 未找到 *_T.PNG.DDS"
    }

    # 3) Blender 官方导出器重导（零扩展、标准属性、17 条动画）
    $outGlb = Join-Path $tmp "$f`_std.glb"
    & $blender --background --factory-startup --python $bpyScript -- $inGlb $outGlb 2>&1 |
        Select-String -Pattern 'IMPORT_OK|WARN_PLACEHOLDER|EXPORT_OK|Error' | ForEach-Object { $_.Line }
    if (-not (Test-Path $outGlb)) { Write-Host "[fail] blender export $f"; continue }

    # 4) 落地到工程
    $dstDir = Join-Path $outRoot $f
    New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
    Copy-Item $outGlb (Join-Path $dstDir "$f`_std.glb") -Force
    Write-Host "[ok] $f -> $dstDir\$f`_std.glb  $([math]::Round((Get-Item $outGlb).Length/1MB,2))MB"
}

Write-Host 'done.'
