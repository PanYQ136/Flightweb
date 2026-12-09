param(
  [string]$LiveriesZip = 'D:\FlightWeb\FSLTL-Liveries\Liveries-1.7.0.zip',
  [string]$FullZip = 'D:\System\文档\Doubao\fsltl\FSLTL-full-1.7.0.zip',
  [string]$OutDir = 'D:\System\文档\Doubao\flight-web-fix-20261129'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Resolve-ZipPath([string]$baseDir, [string]$uri) {
  if ([string]::IsNullOrWhiteSpace($uri)) { return $null }
  if ($uri -match '^(data:|https?:)') { return $null }
  $uri = $uri -replace '\\','/'
  $parts = New-Object System.Collections.Generic.List[string]
  if ($baseDir) { foreach ($p in ($baseDir -split '/')) { if ($p) { $parts.Add($p) } } }
  foreach ($p in ($uri -split '/')) {
    if ($p -eq '' -or $p -eq '.') { continue }
    if ($p -eq '..') { if ($parts.Count -gt 0) { $parts.RemoveAt($parts.Count-1) }; continue }
    $parts.Add($p)
  }
  return ($parts -join '/')
}

$script:readErrors = New-Object System.Collections.Generic.List[string]
function Read-DdsHeader($entry) {
  try {
    $s = $entry.Open()
  } catch {
    $script:readErrors.Add("$($entry.FullName) :: $($_.Exception.InnerException.Message)")
    return @{ ok=$false; magic='ERR'; w=0; h=0; fourcc='' }
  }
  try {
    $buf = New-Object byte[] 148
    $n = $s.Read($buf, 0, 148)
    if ($n -lt 128) { return @{ ok=$false; magic='SHORT'; w=0; h=0 } }
    $magic = [Text.Encoding]::ASCII.GetString($buf, 0, 4)
    $h = [BitConverter]::ToUInt32($buf, 12)
    $w = [BitConverter]::ToUInt32($buf, 16)
    $fourcc = [Text.Encoding]::ASCII.GetString($buf, 84, 4)
    return @{ ok=($magic -eq 'DDS '); magic=$magic.Trim(); w=$w; h=$h; fourcc=$fourcc.Trim() }
  } catch {
    $script:readErrors.Add("$($entry.FullName) :: $($_.Exception.Message)")
    return @{ ok=$false; magic='ERR'; w=0; h=0; fourcc='' }
  } finally { $s.Dispose() }
}

# ---------- 1. FSLTL-Liveries ----------
Write-Output '=== 扫描 Liveries ==='
$zl = [IO.Compression.ZipFile]::OpenRead($LiveriesZip)
$sets = @{}
$allNames = New-Object System.Collections.Generic.HashSet[string]
foreach ($e in $zl.Entries) { [void]$allNames.Add($e.FullName) }
foreach ($e in $zl.Entries) {
  if ($e.FullName -notmatch '^([^/]+)/') { continue }
  $root = $Matches[1]
  if ($root -notmatch '^FSLTL_') { continue }
  if (-not $sets.ContainsKey($root)) {
    $sets[$root] = [pscustomobject]@{
      set=$root; type=($root -split '_')[1]; code=(($root -split '_')[2..99] -join '_')
      dds=New-Object System.Collections.Generic.List[object]
      hasGltf=$false; hasTextureCfg=$false; hasModelCfg=$false; entries=0
    }
  }
  $s = $sets[$root]; $s.entries++
  $ext = [IO.Path]::GetExtension($e.FullName).ToLower()
  if ($ext -eq '.dds') { $s.dds.Add($e) }
  elseif ($ext -eq '.gltf') { $s.hasGltf = $true }
  elseif ($e.Name -ieq 'texture.cfg') { $s.hasTextureCfg = $true }
  elseif ($e.Name -ieq 'model.cfg') { $s.hasModelCfg = $true }
}

$liveryRows = New-Object System.Collections.Generic.List[object]
$ddsCache = @{}
foreach ($key in ($sets.Keys | Sort-Object)) {
  $s = $sets[$key]
  $main = $s.dds | Where-Object { $_.Name -notmatch '(_M|_N|_C)\.dds$' } | Sort-Object Length -Descending | Select-Object -First 1
  if (-not $main) { $main = $s.dds | Sort-Object Length -Descending | Select-Object -First 1 }
  $hdr = @{ ok=$false; magic='NONE'; w=0; h=0; fourcc='' }
  if ($main) {
    $ck = "$($main.FullName)|$($main.Length)"
    if (-not $ddsCache.ContainsKey($ck)) { $ddsCache[$ck] = Read-DdsHeader $main }
    $hdr = $ddsCache[$ck]
  }
  $liveryRows.Add([pscustomobject]@{
    set=$s.set; type=$s.type; code=$s.code; dds=$s.dds.Count; entries=$s.entries
    mainDds = if ($main) { $main.Name } else { '' }
    magic=$hdr.magic; ok=$hdr.ok; w=$hdr.w; h=$hdr.h; fourcc=$hdr.fourcc
    hasGltf=$s.hasGltf; textureCfg=$s.hasTextureCfg; modelCfg=$s.hasModelCfg
  })
}
# 引用校验：texture.cfg 指向的贴图是否存在（抽样全查：遍历 entry 文本）
$cfgMissing = New-Object System.Collections.Generic.List[string]
$cfgChecked = 0
foreach ($e in $zl.Entries) {
  if ($e.Name -ine 'texture.cfg') { continue }
  $cfgChecked++
  $dir = ($e.FullName -replace '/[^/]+$','')
  try {
    $st = $e.Open()
    $sr = New-Object IO.StreamReader($st)
    try { $txt = $sr.ReadToEnd() } finally { $sr.Dispose() }
  } catch {
    $script:readErrors.Add("$($e.FullName) :: $($_.Exception.InnerException.Message)")
    continue
  }
  foreach ($m in [regex]::Matches($txt, '(?m)^\s*fallback\.\d+\s*=\s*(.+?)\s*$')) {
    $target = Resolve-ZipPath $dir $m.Groups[1].Value
    if ($target -and -not $allNames.Contains($target)) { $cfgMissing.Add("$($e.FullName) -> $target") }
  }
}
$zl.Dispose()

$typeSummary = $liveryRows | Group-Object type | ForEach-Object {
  [pscustomobject]@{
    type=$_.Name; sets=$_.Count
    badMagic=($_.Group | Where-Object { -not $_.ok }).Count
    noDds=($_.Group | Where-Object { $_.dds -eq 0 }).Count
    noModel=($_.Group | Where-Object { -not $_.hasGltf }).Count
    noTexCfg=($_.Group | Where-Object { -not $_.textureCfg }).Count
  }
} | Sort-Object type

Write-Output ("套装=" + $liveryRows.Count + "  机型=" + $typeSummary.Count +
  "  非法DDS=" + (($liveryRows | Where-Object { -not $_.ok }).Count) +
  "  缺DDS=" + (($liveryRows | Where-Object { $_.dds -eq 0 }).Count) +
  "  缺model=" + (($liveryRows | Where-Object { -not $_.hasGltf }).Count) +
  "  texture.cfg缺失引用=" + $cfgMissing.Count)

# ---------- 2. FSLTL-full 机模 ----------
Write-Output '=== 扫描机模包 ==='
$zf = [IO.Compression.ZipFile]::OpenRead($FullZip)
$fullNames = New-Object System.Collections.Generic.HashSet[string]
foreach ($e in $zf.Entries) { [void]$fullNames.Add($e.FullName) }
$modelDirs = @{}
foreach ($e in $zf.Entries) {
  if ($e.FullName -notmatch '^(SimObjects/Airplanes/[^/]+)/') { continue }
  if ($e.Name -notlike '*.gltf') { continue }
  $d = $Matches[1]
  if (-not $modelDirs.ContainsKey($d)) {
    $modelDirs[$d] = [pscustomobject]@{ dir=$d; gltf=New-Object System.Collections.Generic.List[object]; bin=0; tex=0; bigTex=0 }
  }
  $modelDirs[$d].gltf.Add($e)
}
foreach ($e in $zf.Entries) {
  if ($e.FullName -notmatch '^(SimObjects/Airplanes/[^/]+)/') { continue }
  $d = $Matches[1]
  if (-not $modelDirs.ContainsKey($d)) { continue }
  $ext = [IO.Path]::GetExtension($e.FullName).ToLower()
  if ($ext -eq '.bin') { $modelDirs[$d].bin++ }
  if ($ext -eq '.dds' -or $ext -eq '.png' -or $ext -eq '.jpg') { $modelDirs[$d].tex++; if ($e.Length -gt 1MB) { $modelDirs[$d].bigTex++ } }
}
$modelRows = New-Object System.Collections.Generic.List[object]
foreach ($k in ($modelDirs.Keys | Sort-Object)) {
  $m = $modelDirs[$k]
  $badJson = 0; $missingUri = New-Object System.Collections.Generic.List[string]; $totalUri = 0
  foreach ($g in $m.gltf) {
    $sr = New-Object IO.StreamReader($g.Open())
    try { $txt = $sr.ReadToEnd() } finally { $sr.Dispose() }
    try { $json = $txt | ConvertFrom-Json } catch { $badJson++; continue }
    $baseDir = ($g.FullName -replace '/[^/]+$','')
    foreach ($coll in @('buffers','images')) {
      $arr = $json.$coll
      if (-not $arr) { continue }
      foreach ($it in $arr) {
        if (-not $it.uri) { continue }
        $totalUri++
        $target = Resolve-ZipPath $baseDir $it.uri
        if ($target -and -not $fullNames.Contains($target)) { $missingUri.Add("$($g.FullName) -> $($it.uri)") }
      }
    }
  }
  $modelRows.Add([pscustomobject]@{
    dir=$k; type=(($k -split '/')[-1]); gltf=$m.gltf.Count; bin=$m.bin; tex=$m.tex; bigTex=$m.bigTex
    badJson=$badJson; uri=$totalUri; missingUri=$missingUri.Count
  })
}
$zf.Dispose()

Write-Output ("机模目录=" + $modelRows.Count + "  非法gltf=" + (($modelRows | Measure-Object badJson -Sum).Sum) +
  "  缺失引用=" + (($modelRows | Measure-Object missingUri -Sum).Sum) + "  无贴图型号=" + (($modelRows | Where-Object { $_.tex -eq 0 }).Count))

# ---------- 输出 ----------
$report = [pscustomobject]@{
  generatedAt = (Get-Date).ToString('s')
  liveries = [pscustomobject]@{
    totalSets=$liveryRows.Count; types=$typeSummary.Count
    badMagic=@($liveryRows | Where-Object { -not $_.ok })
    noDds=@($liveryRows | Where-Object { $_.dds -eq 0 })
    noModel=@($liveryRows | Where-Object { -not $_.hasGltf })
    noTextureCfg=@($liveryRows | Where-Object { -not $_.textureCfg })
    cfgMissingFallback=$cfgMissing
    readErrors=$script:readErrors
    typeSummary=$typeSummary
    rows=$liveryRows
  }
  models = [pscustomobject]@{
    totalDirs=$modelRows.Count
    badJson=@($modelRows | Where-Object { $_.badJson -gt 0 })
    missingUri=@($modelRows | Where-Object { $_.missingUri -gt 0 })
    noTexture=@($modelRows | Where-Object { $_.tex -eq 0 })
    rows=$modelRows
  }
}
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir | Out-Null }
$jsonPath = Join-Path $OutDir 'source-assets-audit.json'
[IO.File]::WriteAllText($jsonPath, ($report | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
Write-Output ("报告: " + $jsonPath)
$typeSummary | Format-Table -AutoSize | Out-String -Width 200
$modelRows | Where-Object { $_.badJson -gt 0 -or $_.missingUri -gt 0 -or $_.tex -eq 0 } | Format-Table -AutoSize | Out-String -Width 200
