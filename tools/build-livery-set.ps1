# build-livery-set.ps1 —— 用 palette.json 批量喷绘 FSLTL B789 近景涂装，并生成前端清单。
# 静默执行，无弹窗。可重复运行（幂等覆盖）。
# 用法：pwsh -NoProfile -File tools\build-livery-set.ps1 -Palette <palette.json> [-Only CCA,CES]

param(
  [Parameter(Mandatory = $true)][string]$Palette,
  [string]$Base = 'public\models\fsltl\b789\b789-wide.glb',
  [string]$OutDir = 'public\models\fsltl\b789\liveries',
  [string]$Manifest = 'src\layers\flights\assets\b789LiveryManifest.js',
  [string]$Skip = '',
  [string]$Only = ''
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Palette)) { throw "palette not found: $Palette" }
if (-not (Test-Path $Base)) { throw "base model not found: $Base" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$all = Get-Content $Palette -Raw | ConvertFrom-Json
$codes = $all.PSObject.Properties.Name | Sort-Object
if ($Only) { $codes = $Only.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $codes -contains $_ } }
if ($Skip) { $skipList = $Skip.Split(',') | ForEach-Object { $_.Trim() }; $codes = $codes | Where-Object { $skipList -notcontains $_ } }

$done = 0
foreach ($c in $codes) {
  $out = Join-Path $OutDir "$c.glb"
  node tools\paint-near-livery.mjs $Base $out --palette $Palette --code $c | Out-Null
  if (-not (Test-Path $out)) { throw "paint failed: $c" }
  $done++
}

# 清单：CSN 用人工校准版，其余用批量喷绘版
$lines = @()
$lines += '/**'
$lines += ' * 近景 FSLTL B789 涂装清单（自动生成，勿手改）。'
$lines += ' * 生成器：tools\build-livery-set.ps1 + tools\extract-livery-palette.mjs'
$lines += ' * 口径：全部来自 FSLTL-Liveries 1.7.0 的同名涂装；顶点色喷绘，不跨模块借资产。'
$lines += ' */'
$lines += 'export const B789_LIVERIES = Object.freeze({'
if (Test-Path (Join-Path $OutDir 'CSN.glb')) {
  $lines += "  CSN: '/models/fsltl/b789/liveries/CSN.glb',"
} else {
  throw "CSN.glb missing in $OutDir; run without -Only/-Skip or include CSN explicitly"
}
$existing = Get-ChildItem $OutDir -Filter *.glb | Sort-Object Name
foreach ($f in $existing) {
  $code = [IO.Path]::GetFileNameWithoutExtension($f.Name)
  if ($code -eq 'CSN') { continue }
  $lines += "  ${code}: '/models/fsltl/b789/liveries/$code.glb',"
}
$lines += '});'
[IO.File]::WriteAllLines((Resolve-Path -LiteralPath (Split-Path -Parent $Manifest)).Path + '\' + (Split-Path -Leaf $Manifest), $lines, (New-Object System.Text.UTF8Encoding($false)))

Write-Output ("painted=" + $done + " total=" + $existing.Count)
