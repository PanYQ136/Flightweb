param(
  [string]$ProjectRoot = 'D:\FlightWeb\flight-web\public\models\liveries',
  [string]$Zip = 'D:\FlightWeb\FSLTL-Liveries\Liveries-1.7.0.zip',
  [string]$OutDir = 'D:\System\文档\Doubao\flight-web-fix-20261129'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

# 项目家族 -> FSLTL 机型（一对多）
$map = @{
  'a318'=@('A318'); 'a319'=@('A319'); 'a320'=@('A320'); 'a320csl'=@('A320'); 'a321'=@('A321');
  'a330'=@('A332','A333'); 'a332'=@('A332'); 'a333'=@('A333');
  'a340'=@('A342','A343','A345','A346'); 'a342'=@('A342'); 'a343'=@('A343'); 'a345'=@('A345'); 'a346'=@('A346');
  'a350'=@('A359','A35K'); 'a359'=@('A359'); 'a35k'=@('A35K');
  'a380'=@('A388'); 'a388'=@('A388');
  'at42'=@('AT45'); 'at72'=@('AT75','AT76'); 'atr72'=@('AT75','AT76');
  'b733'=@('B733'); 'b734'=@('B734'); 'b736'=@('B736'); 'b737'=@('B737'); 'b737csl'=@('B737');
  'b738'=@('B738'); 'b739'=@('B739'); 'b744'=@('B744'); 'b747'=@('B744','B748'); 'b748'=@('B748'); 'b74f'=@('B744F');
  'b752'=@('B752'); 'b753'=@('B753'); 'b757'=@('B752','B753');
  'b762'=@('B762'); 'b763'=@('B763'); 'b764'=@('B764'); 'b767'=@('B763','B764');
  'b772'=@('B772'); 'b773'=@('B773'); 'b777'=@('B772','B777F','B77W','B77L'); 'b77l'=@('B77L'); 'b77w'=@('B77W');
  'b787'=@('B788','B789','B78X'); 'b788'=@('B788'); 'b789'=@('B789');
  'crj'=@('CRJ7','CRJ9','CRJX'); 'crj2'=@('CRJ2'); 'crj7'=@('CRJ7'); 'crj9'=@('CRJ9'); 'crjx'=@('CRJX');
  'e170'=@('E170'); 'e190'=@('E190'); 'e195'=@('E195'); 'ejet'=@('E170','E190','E195'); 'erj'=@('E170','E190');
  'md11'=@('MD11F'); 'md83'=@('MD83'); 'md90'=@('MD90'); 'sf34'=@('SF34'); 'f70'=@('F70'); 'f100'=@('F100')
}

# 源包：type -> set(code)
$z = [IO.Compression.ZipFile]::OpenRead($Zip)
$src = @{}
foreach ($e in $z.Entries) {
  if ($e.FullName -notmatch '^FSLTL_([A-Za-z0-9]+)_([^/]+)/') { continue }
  $t = $Matches[1].ToUpper(); $c = $Matches[2].ToUpper()
  if (-not $src.ContainsKey($t)) { $src[$t] = New-Object System.Collections.Generic.HashSet[string] }
  [void]$src[$t].Add($c)
}
$z.Dispose()

$rows = New-Object System.Collections.Generic.List[object]
$coveredTypes = New-Object System.Collections.Generic.HashSet[string]

foreach ($fam in (Get-ChildItem $ProjectRoot -Directory | Select-Object -ExpandProperty Name | Sort-Object)) {
  $glbs = Get-ChildItem (Join-Path $ProjectRoot $fam) -Filter *.glb -File
  $types = if ($map.ContainsKey($fam)) { $map[$fam] } else { @($fam.ToUpper()) }
  foreach ($g in $glbs) {
    $code = $g.BaseName.ToUpper()
    $matchedType = $null
    foreach ($t in $types) { if ($src.ContainsKey($t) -and $src[$t].Contains($code)) { $matchedType = $t; break } }
    if (-not $matchedType -and $types.Count -ge 1) { $matchedType = $types[0] }
    foreach ($t in $types) { [void]$coveredTypes.Add($t) }
    $rows.Add([pscustomobject]@{
      family = $fam; type = $matchedType; code = $code
      far = $true; near = [bool]($matchedType -and $src.ContainsKey($matchedType) -and $src[$matchedType].Contains($code))
      bytes = $g.Length
    })
  }
}

# 源包中项目没有的组合
foreach ($t in ($src.Keys | Sort-Object)) {
  if ($coveredTypes.Contains($t)) { continue }
  foreach ($c in ($src[$t] | Sort-Object)) {
    $rows.Add([pscustomobject]@{ family = ''; type = $t; code = $c; far = $false; near = $true; bytes = 0 })
  }
}

# 去重：同 type + code 只留一行
$dedup = $rows | Group-Object { "$($_.type)|$($_.code)" } | ForEach-Object {
  $g = $_.Group
  $first = $g[0]
  [pscustomobject]@{
    type = $first.type; code = $first.code
    family = (($g | Where-Object { $_.family } | Select-Object -First 1).family)
    far = [bool]($g | Where-Object { $_.far })
    near = [bool]($g | Where-Object { $_.near })
    dup = ([bool]($g | Where-Object { $_.far }) -and [bool]($g | Where-Object { $_.near }))
    bytes = ($g | Measure-Object bytes -Sum).Sum
  }
}

$stats = [pscustomobject]@{
  generatedAt = (Get-Date).ToString('s')
  rawRows = $rows.Count
  uniqueCombos = $dedup.Count
  both = @($dedup | Where-Object { $_.dup }).Count
  farOnly = @($dedup | Where-Object { $_.far -and -not $_.near }).Count
  nearOnly = @($dedup | Where-Object { -not $_.far -and $_.near }).Count
  nearTotal = @($dedup | Where-Object { $_.near }).Count
  farTotal = @($dedup | Where-Object { $_.far }).Count
  dupBytes = ($dedup | Where-Object { $_.dup } | Measure-Object bytes -Sum).Sum
}
$stats | ConvertTo-Json | Out-String | Write-Output

$csv = $dedup | Sort-Object type, code | ConvertTo-Csv -NoTypeInformation
[IO.File]::WriteAllLines((Join-Path $OutDir 'livery-dedup.csv'), $csv, (New-Object System.Text.UTF8Encoding($false)))
$json = [pscustomobject]@{ stats = $stats; items = @($dedup | Sort-Object type, code) }
[IO.File]::WriteAllText((Join-Path $OutDir 'livery-dedup.json'), ($json | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
Write-Output ("输出: " + (Join-Path $OutDir 'livery-dedup.csv'))
