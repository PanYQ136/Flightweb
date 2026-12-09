param(
  [string]$ReleaseJson = 'D:\System\文档\Doubao\fsltl\_releases\release-1.7.0.json',
  [string]$OutDir = 'D:\System\文档\Doubao\fsltl\liveries-parts',
  [int]$Throttle = 4
)
$ErrorActionPreference = 'Continue'
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
$log = Join-Path $OutDir 'redownload-parts.log'
Set-Content -Path $log -Value '' -Encoding UTF8
$rel = Get-Content $ReleaseJson -Raw | ConvertFrom-Json
$bad = @('part04','part07','part08','part09','part10','part11','part12','part13','part14','part15')
$targets = $rel | Where-Object {
  if ($_.name -notlike 'Liveries.zip.sf-part*') { return $false }
  $n = ($_.name -replace 'Liveries\.zip\.sf-','')
  return ($bad -contains $n)
}

function Write-Log([string]$msg) {
  $line = "[{0}] {1}" -f (Get-Date).ToString('HH:mm:ss'), $msg
  Add-Content -Path $log -Value $line -Encoding UTF8
  Write-Output $line
}

Write-Log ("start parts=" + $targets.Count + " throttle=" + $Throttle)

$targets | ForEach-Object -Parallel {
  $a = $_
  $dir = $using:OutDir
  $env:HTTP_PROXY = 'http://127.0.0.1:7890'
  $env:HTTPS_PROXY = 'http://127.0.0.1:7890'
  $final = Join-Path $dir $a.name
  $tmp = $final + '.tmp'
  $want = ($a.digest -replace '^sha256:','')
  $ok = $false
  $try = 0
  for ($try = 1; $try -le 3 -and -not $ok; $try++) {
    if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
    & curl.exe -sS -L --retry 2 --retry-delay 2 --connect-timeout 20 --speed-limit 1024 --speed-time 60 -o $tmp $a.browser_download_url 2>$null
    if ((Test-Path $tmp) -and ((Get-Item $tmp).Length -eq $a.size)) {
      $have = (Get-FileHash $tmp -Algorithm SHA256).Hash.ToLower()
      if ($have -eq $want) {
        Move-Item $tmp $final -Force
        $ok = $true
      }
    }
    if (-not $ok) { Start-Sleep -Seconds (3 * $try) }
  }
  $gotBytes = 0
  if (Test-Path $final) { $gotBytes = (Get-Item $final).Length }
  [pscustomobject]@{ name=$a.name; ok=$ok; bytes=$gotBytes; try=$try }
} -ThrottleLimit $Throttle | ForEach-Object {
  Write-Log ("part " + $_.name + " ok=" + $_.ok + " bytes=" + $_.bytes + " try=" + $_.try)
}

$allOk = $true
foreach ($t in $targets) {
  $f = Join-Path $OutDir $t.name
  if (-not (Test-Path $f)) { Write-Log ("MISSING " + $t.name); $allOk = $false; continue }
  $want = ($t.digest -replace '^sha256:','')
  $have = (Get-FileHash $f -Algorithm SHA256).Hash.ToLower()
  if ($have -ne $want -or (Get-Item $f).Length -ne $t.size) { Write-Log ("BAD " + $t.name); $allOk = $false }
}
Write-Log ("done allOk=" + $allOk)
if (-not $allOk) { exit 2 }
