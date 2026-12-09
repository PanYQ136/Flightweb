# 涂装全量体检（FSLTL-Liveries / 项目两套模块）
# 只读检查，不修改源包。默认静默输出，无任何弹窗。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\audit-liveries.ps1 [-Zip <path>] [-OutDir <dir>] [-Type B789]

param(
  [string]$Zip = '',
  [string]$OutDir = '',
  [string]$Type = 'B789'
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
if (-not $Zip) { throw 'pass -Zip <livery zip>' }
if (-not (Test-Path $Zip)) { throw "zip not found: $Zip" }
if (-not $OutDir) { $OutDir = Split-Path -Parent $Zip }
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Force -Path $OutDir | Out-Null }

$z = [IO.Compression.ZipFile]::OpenRead($Zip)
try {
  # ---- 1. 全机型套件清点（只读目录，不解压） ----
  $all = @{}
  foreach ($e in $z.Entries) {
    if ($e.FullName.EndsWith('/')) { continue }
    $parts = $e.FullName.Split('/')
    if ($parts.Count -lt 2) { continue }
    $pack = $parts[0]
    if ($pack -notlike 'FSLTL_*') { continue }
    if (-not $all.ContainsKey($pack)) { $all[$pack] = @{ tex = 0; model = 0; cfg = 0; files = 0; bytes = 0 } }
    $s = $all[$pack]
    $s.files++
    if ($e.FullName -match '_T\.(PNG|png)\.(DDS|dds)$') { $s.tex++; $s.bytes += $e.Length }
    if ($e.FullName -match '/model\.') { $s.model++ }
    if ($e.FullName -match 'texture\.cfg$|model\.cfg$') { $s.cfg++ }
  }

  # ---- 2. 目标机型逐套 + DDS 头校验 ----
  $rows = @()
  $badMagic = @()
  foreach ($pack in ($all.Keys | Where-Object { $_ -like "FSLTL_${Type}_*" } | Sort-Object)) {
    $s = $all[$pack]
    $code = $pack.Substring(("FSLTL_${Type}_").Length)
    $rows += [pscustomobject]@{
      pack   = $pack
      code   = $code
      files  = $s.files
      tex    = $s.tex
      model  = $s.model
      cfg    = $s.cfg
      texMB  = [math]::Round($s.bytes / 1MB, 1)
      status = if ($s.tex -ge 1 -and $s.model -ge 1 -and $s.cfg -ge 2) { 'ok' } else { 'incomplete' }
    }
  }
  foreach ($e in $z.Entries) {
    if ($e.FullName -notlike "FSLTL_${Type}_*") { continue }
    if ($e.FullName -notmatch '_T\.(PNG|png)\.(DDS|dds)$') { continue }
    $st = $e.Open()
    $buf = New-Object byte[] 4
    [void]$st.Read($buf, 0, 4)
    $st.Close()
    if ([Text.Encoding]::ASCII.GetString($buf) -ne 'DDS ') { $badMagic += $e.FullName }
  }

  $summary = [pscustomobject]@{
    generatedAt = (Get-Date).ToString('s')
    zip         = $Zip
    type        = $Type
    allPacks    = $all.Count
    typePacks   = $rows.Count
    ok          = @($rows | Where-Object status -eq 'ok').Count
    incomplete  = @($rows | Where-Object status -ne 'ok').Count
    badDdsMagic = $badMagic.Count
    texTotalMB  = [math]::Round((($rows | Measure-Object texMB -Sum).Sum), 1)
  }

  $rows | Export-Csv (Join-Path $OutDir "livery-$($Type.ToLower())-audit.csv") -NoTypeInformation -Encoding UTF8
  [pscustomobject]@{ summary = $summary; badMagic = $badMagic; packs = $rows } |
    ConvertTo-Json -Depth 5 | Set-Content (Join-Path $OutDir 'livery-audit.json') -Encoding UTF8

  $summary | ConvertTo-Json -Compress
}
finally { $z.Dispose() }
