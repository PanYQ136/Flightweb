param(
  [string]$LiveriesZip = 'D:\FlightWeb\FSLTL-Liveries\Liveries-1.7.0.zip',
  [string]$FullZip = 'D:\System\文档\Doubao\fsltl\FSLTL-full-1.7.0.zip',
  [string]$AuditJson = 'D:\System\文档\Doubao\flight-web-fix-20261129\source-assets-audit.json',
  [string]$OutJson = 'D:\System\文档\Doubao\flight-web-fix-20261129\source-assets-audit2.json'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$prev = Get-Content $AuditJson -Raw | ConvertFrom-Json
$badSets = New-Object System.Collections.Generic.HashSet[string]
foreach ($b in $prev.liveries.badMagic) { if ($b.set) { [void]$badSets.Add($b.set) } }

# ---------- A. 损坏区段定位 ----------
$zl = [IO.Compression.ZipFile]::OpenRead($LiveriesZip)
$offsetBuckets = @{}
$entryReadFail = @{}
$setTypes = @{}
$fileTypeFail = @{}
foreach ($e in $zl.Entries) {
  $root = ($e.FullName -split '/')[0]
  if (-not $badSets.Contains($root)) { continue }
  $bucketMb = [math]::Floor($e.Offset / 64MB) * 64
  $k = "$bucketMb"
  if (-not $offsetBuckets.ContainsKey($k)) { $offsetBuckets[$k] = 0 }
  $offsetBuckets[$k]++
  if (-not $setTypes.ContainsKey($root)) {
    $t = ($root -split '_')[1]
    $setTypes[$root] = $t
  }
}
# 对坏套逐一读取所有 entry 头部，判断是否整段不可读
$probe = @{}
foreach ($root in $badSets) {
  $probe[$root] = [pscustomobject]@{ set=$root; entries=0; readable=0; bad=0 }
}
foreach ($e in $zl.Entries) {
  $root = ($e.FullName -split '/')[0]
  if (-not $probe.ContainsKey($root)) { continue }
  $p = $probe[$root]; $p.entries++
  try {
    $s = $e.Open(); $buf = New-Object byte[] 16; $null = $s.Read($buf, 0, 16); $s.Dispose()
    $p.readable++
  } catch { $p.bad++ }
}
$zl.Dispose()

# ---------- B. 机模贴图引用复核（MSFS 虚拟 FS：按文件名在包内查找） ----------
$zf = [IO.Compression.ZipFile]::OpenRead($FullZip)
$byName = New-Object 'System.Collections.Generic.Dictionary[string,System.Collections.Generic.List[string]]' ([StringComparer]::OrdinalIgnoreCase)
$allNames = New-Object System.Collections.Generic.HashSet[string] ([StringComparer]::OrdinalIgnoreCase)
foreach ($e in $zf.Entries) {
  [void]$allNames.Add($e.FullName)
  $n = $e.Name
  if (-not $byName.ContainsKey($n)) { $byName[$n] = New-Object System.Collections.Generic.List[string] }
  $byName[$n].Add($e.FullName)
}
$modelRows = New-Object System.Collections.Generic.List[object]
$modelDirs = @{}
foreach ($e in $zf.Entries) {
  if ($e.FullName -notmatch '^(SimObjects/Airplanes/[^/]+)/') { continue }
  if ($e.Name -notlike '*.gltf') { continue }
  $d = $Matches[1]
  if (-not $modelDirs.ContainsKey($d)) { $modelDirs[$d] = New-Object System.Collections.Generic.List[object] }
  $modelDirs[$d].Add($e)
}
foreach ($d in ($modelDirs.Keys | Sort-Object)) {
  $imgs = 0; $miss = New-Object System.Collections.Generic.List[string]
  foreach ($g in $modelDirs[$d]) {
    try {
      $sr = New-Object IO.StreamReader($g.Open()); $txt = $sr.ReadToEnd(); $sr.Dispose()
      $json = $txt | ConvertFrom-Json
    } catch { continue }
    foreach ($it in $json.images) {
      if (-not $it.uri) { continue }
      $imgs++
      $base = [IO.Path]::GetFileName(($it.uri -replace '\\','/'))
      if (-not $byName.ContainsKey($base)) { $miss.Add($base) }
    }
  }
  $modelRows.Add([pscustomobject]@{
    type = (($d -split '/')[-1]); images = $imgs; missing = $miss.Count
    missingSample = (($miss | Select-Object -Unique | Select-Object -First 3) -join ';')
  })
}

# texture.cfg fallback 目录存在性（大小写不敏感）
$cfgBad = New-Object System.Collections.Generic.List[string]
$cfgTotal = 0
foreach ($e in $zf.Entries) {
  if ($e.Name -inotmatch '^texture\.cfg$') { continue }
  $cfgTotal++
  $dir = ($e.FullName -replace '/[^/]+$','')
  try {
    $sr = New-Object IO.StreamReader($e.Open()); $txt = $sr.ReadToEnd(); $sr.Dispose()
  } catch { $cfgBad.Add("READFAIL: $($e.FullName)"); continue }
  foreach ($m in [regex]::Matches($txt, '(?m)^\s*fallback\.\d+\s*=\s*(.+?)\s*$')) {
    $raw = ($m.Groups[1].Value -replace '\\','/').TrimEnd('/')
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($p in $dir.Split('/')) { if ($p) { $parts.Add($p) } }
    foreach ($p in $raw.Split('/')) {
      if ($p -eq '' -or $p -eq '.') { continue }
      if ($p -eq '..') { if ($parts.Count -gt 0) { $parts.RemoveAt($parts.Count-1) }; continue }
      $parts.Add($p)
    }
    $target = ($parts -join '/')
    $hit = $false
    foreach ($nm in $allNames) { if ($nm -eq $target -or $nm.StartsWith($target + '/', [StringComparison]::OrdinalIgnoreCase)) { $hit = $true; break } }
    if (-not $hit) { $cfgBad.Add("$($e.FullName) -> $target") }
  }
}
$zf.Dispose()

$report = [pscustomobject]@{
  generatedAt = (Get-Date).ToString('s')
  brokenLiverySets = @{
    total = $badSets.Count
    offsetBucketsMb = $offsetBuckets
    byType = (($setTypes.Values | Group-Object | Sort-Object Count -Descending | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ' ')
    fullyUnreadable = @($probe.Values | Where-Object { $_.bad -eq $_.entries }).Count
    partlyReadable = @($probe.Values | Where-Object { $_.bad -gt 0 -and $_.bad -lt $_.entries }).Count
    allReadable = @($probe.Values | Where-Object { $_.bad -eq 0 }).Count
    detail = @($probe.Values | Sort-Object set)
  }
  models = [pscustomobject]@{
    total = $modelRows.Count
    withMissingTex = @($modelRows | Where-Object { $_.missing -gt 0 })
    totalImages = ($modelRows | Measure-Object images -Sum).Sum
    totalMissing = ($modelRows | Measure-Object missing -Sum).Sum
    rows = $modelRows
  }
  textureCfg = [pscustomobject]@{ total = $cfgTotal; bad = @($cfgBad) }
}
[IO.File]::WriteAllText($OutJson, ($report | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))

Write-Output ("损坏套=" + $badSets.Count + "  全不可读=" + $report.brokenLiverySets.fullyUnreadable +
  "  部分可读=" + $report.brokenLiverySets.partlyReadable + "  全可读(主DDS例外)=" + $report.brokenLiverySets.allReadable)
Write-Output ("偏移桶(MB): " + (($offsetBuckets.GetEnumerator() | Sort-Object { [int]$_.Key } | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' '))
Write-Output ("机型分布: " + $report.brokenLiverySets.byType)
Write-Output ("机模: " + $modelRows.Count + " 型号 / 图引用 " + $report.models.totalImages + " / 按文件名缺失 " + $report.models.totalMissing)
$modelRows | Where-Object { $_.missing -gt 0 } | Format-Table -AutoSize | Out-String -Width 200
Write-Output ("texture.cfg=" + $cfgTotal + " 坏=" + $cfgBad.Count)
$cfgBad | Select-Object -First 10 | Out-String
Write-Output ("报告: " + $OutJson)
