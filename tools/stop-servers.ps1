# tools/stop-servers.ps1 —— 仅停止本工程 4312/4314/4320 监听进程
# 使用纪律：跑门禁前不要执行；仅在收工或用户要求释放资源时执行。
# 只停 ProcessName 含 node 的进程；端口被非 node 占用时跳过并打印，不强杀。
$ports = 4312,4314,4320
foreach ($p in $ports) {
  $conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -match 'node') {
      Write-Host "Stopping port $p PID $($proc.Id)"
      Stop-Process -Id $proc.Id -Force
    } else {
      Write-Host "Skip port $p (owner not node: $($proc.ProcessName))"
    }
  }
}