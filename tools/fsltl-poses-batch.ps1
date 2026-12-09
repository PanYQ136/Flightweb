# FSLTL 姿态表批量生成（2026-11-30，2026-12-07 迁到 D 盘）
# 从 FSLTL 源 zip 解压各机型 LOD0 glTF+BIN，调用 tools/bake-poses.mjs 生成 <family>.poses.json
# 依据：Cesium ModelNode 外部驱动（官方 API），glTF 内置动画不作为运行时数据源。
# 源包不在本地时，改用 tools\fsltl_remote_lod0.py 按机型远程抽取（GitHub 1.7.0 分片，Range 只取 LOD0）。
# 静默执行：pwsh -NoProfile -File tools/fsltl-poses-batch.ps1 [-Only a320] [-Zip <本地zip>]
param([string]$Only = '', [string]$Zip = 'D:\FlightWeb\03-生产源料\FSLTL-Liveries\FSLTL-full-1.7.0.zip')

$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$zipPath = $Zip
$repo    = 'D:\FlightWeb\flight-web'
$tmpRoot = 'D:\FlightWeb\03-生产源料\fsltl-work\posesrc'
$nearDir = Join-Path $repo 'public\models\fsltl'
New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null

$families = (Get-ChildItem $nearDir -Directory | Where-Object { $_.Name -ne 'tex' } | Select-Object -ExpandProperty Name | Sort-Object)
$zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  # 全部 LOD0 gltf 条目一次取出，避免反复扫描 zip 中央目录
  $entries = $zip.Entries | Where-Object { $_.Name -like '*LOD0.gltf' }

  $ok = 0; $skip = 0; $fail = 0
  foreach ($family in $families) {
    if ($Only -and $Only.ToLower() -ne $family) { continue }
    $prefix = "SimObjects/Airplanes/FSLTL_$family/"
    $hit = $entries | Where-Object { $_.FullName.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1
    if (-not $hit) { Write-Output ("[SKIP] {0,-6} 源包无此机型" -f $family); $skip++; continue }

    $dirPrefix = ($hit.FullName -replace '[^/]+$', '')
    $variant = ($dirPrefix -split '/')[-2]
    $outDir = Join-Path $tmpRoot "$family\$variant"
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null

    $need = $zip.Entries | Where-Object { $_.FullName.StartsWith($dirPrefix, [StringComparison]::OrdinalIgnoreCase) -and ($_.Name -match '\.(gltf|bin)$') }
    foreach ($n in $need) {
      $dest = Join-Path $outDir $n.Name
      if (-not (Test-Path $dest)) { [System.IO.Compression.ZipFileExtensions]::ExtractToFile($n, $dest, $true) }
    }

    $outJson = Join-Path $nearDir "$family\$family.poses.json"
    $res = & 'C:\Program Files\nodejs\node.exe' (Join-Path $repo 'tools\bake-poses.mjs') --src $outDir --out $outJson 2>&1
    if ($LASTEXITCODE -eq 0) {
      $line = ($res | Where-Object { $_ -match '动画' }) -join ' '
      $sizeKb = [math]::Round((Get-Item $outJson).Length / 1KB, 1)
      Write-Output ("[OK]   {0,-6} {1,-18} {2}  {3}KB" -f $family, $variant, $line, $sizeKb)
      $ok++
    } else {
      Write-Output ("[FAIL] {0,-6} {1}" -f $family, (($res | Select-Object -Last 1)))
      $fail++
    }
    Remove-Item $outDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  Write-Output "`n=== done  ok=$ok  skip=$skip  fail=$fail  total=$($families.Count) ==="
}
finally { $zip.Dispose() }
