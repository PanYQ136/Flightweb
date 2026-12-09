param(
  [string]$Zip = 'D:\FlightWeb\FSLTL-Liveries\Liveries-1.7.0.zip',
  [string]$PartsDir = 'D:\System\文档\Doubao\fsltl\liveries-parts',
  [string]$ReleaseJson = 'D:\System\文档\Doubao\fsltl\_releases\release-1.7.0.json'
)
$ErrorActionPreference = 'Stop'
$PART = [long]536870912
$rel = Get-Content $ReleaseJson -Raw | ConvertFrom-Json
$parts = $rel | Where-Object { $_.name -like 'Liveries.zip.sf-part*' } | Sort-Object name
$idx = 0
$report = @()
$fs = [IO.File]::Open($Zip, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
try {
  foreach ($p in $parts) {
    $idx++
    $src = Join-Path $PartsDir $p.name
    if (-not (Test-Path $src)) { continue }   # 只覆盖已下载的分片
    $want = ($p.digest -replace '^sha256:','')
    $have = (Get-FileHash $src -Algorithm SHA256).Hash.ToLower()
    if ($have -ne $want) { throw ("分片校验失败: " + $p.name) }
    $fs.Position = [long](($idx - 1) * $PART)
    $in = [IO.File]::OpenRead($src)
    try { $in.CopyTo($fs, 4MB) } finally { $in.Dispose() }
    $report += [pscustomobject]@{ part=$p.name; written=$true; bytes=(Get-Item $src).Length }
  }
} finally { $fs.Dispose() }

# 回读校验 zip 内的分片区间
$fs2 = [IO.File]::OpenRead($Zip)
$verify = @()
$idx = 0
foreach ($p in $parts) {
  $idx++
  $src = Join-Path $PartsDir $p.name
  if (-not (Test-Path $src)) { continue }
  $want = ($p.digest -replace '^sha256:','')
  $len = (Get-Item $src).Length
  $fs2.Position = [long](($idx - 1) * $PART)
  $sha = [Security.Cryptography.SHA256]::Create()
  $buf = New-Object byte[] (4MB)
  $remain = [long]$len
  while ($remain -gt 0) {
    $n = $fs2.Read($buf, 0, [int][math]::Min([long]$buf.Length, $remain))
    if ($n -le 0) { break }
    $null = $sha.TransformBlock($buf, 0, $n, $buf, 0)
    $remain -= $n
  }
  $null = $sha.TransformFinalBlock($buf, 0, 0)
  $got = ([BitConverter]::ToString($sha.Hash) -replace '-','').ToLower()
  $sha.Dispose()
  $verify += [pscustomobject]@{ part=$p.name; match=($got -eq $want) }
}
$fs2.Dispose()
$verify | Format-Table -AutoSize | Out-String
Write-Output ('写回分片=' + $report.Count + '  回读匹配=' + (($verify | Where-Object { $_.match }).Count) + '/' + $verify.Count)
if (($verify | Where-Object { -not $_.match }).Count -gt 0) { exit 2 }
