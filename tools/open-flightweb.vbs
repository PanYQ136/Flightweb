' Live Flights launcher: check the fixed web port, start server if needed, then open.
'
' Normal operation shows no dialogs: the server runs hidden and the browser is
' the only visible window. A stale dist/ is noted in the launch log, not a dialog.
'
' Keep this file pure ASCII: wscript reads it as ANSI, so non-ASCII literals in
' the source would be misdecoded on this machine (GBK console) and arrive at
' runtime garbled.
Option Explicit

Dim fso, sh, root, DEFAULT_PORT
Dim target, targetPort, i, checkOnly, p
Dim ready

DEFAULT_PORT = 4325

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))

checkOnly = False
If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "/check" Then checkOnly = True
End If

' /stale: report whether dist/ lags src/ and exit. Exists so the 3A predicate
' can be verified without a modal dialog (same reasoning as /check).
If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "/stale" Then
    If Not fso.FileExists(root & "\dist\index.html") Then
      WScript.Echo "STALE (no dist/index.html at all)"
    Else
      Dim distT, commitT, dirtyT
      distT = DistStampText()
      commitT = Trim(RunGit( _
        "log -1 --format=%cd --date=format-local:%Y-%m-%d_%H:%M:%S -- src index.html vite.config.js"))
      commitT = Trim(RunGit( _
        "log -1 --format=%cd --date=format-local:%Y-%m-%d_%H:%M:%S -- src index.html vite.config.js"))
      dirtyT = Trim(RunGit("status --porcelain -- src index.html vite.config.js"))
      WScript.Echo "dist=" & distT
      WScript.Echo "lastFrontendCommit=" & Replace(commitT, "_", " ")
      WScript.Echo "uncommittedFrontend=" & Replace(Trim(dirtyT), vbLf, " | ")
      If BuildIsStale() Then
        WScript.Echo "STALE"
        WScript.Quit 1
      End If
      WScript.Echo "FRESH"
      WScript.Quit 0
    End If
    WScript.Quit 1
  End If
End If

Function IsFlightWeb(portNum)
  Dim req
  IsFlightWeb = False
  On Error Resume Next
  Set req = CreateObject("WinHttp.WinHttpRequest.5.1")
  req.SetTimeouts 1000, 1000, 1000, 1000
  req.Open "GET", "http://127.0.0.1:" & portNum & "/", False
  req.Send
  If Err.Number = 0 Then
    If req.Status = 200 Then
      If InStr(1, req.ResponseText, "cesiumContainer", vbTextCompare) > 0 Then
        IsFlightWeb = True
      End If
    End If
  End If
  Err.Clear
  On Error GoTo 0
End Function

' Newest LastWriteTime under a directory, recursively. Returns a Date, or 0.
Function NewestInDir(dirPath)
  Dim folder, item, child, best, stamp
  best = 0
  On Error Resume Next
  If Not fso.FolderExists(dirPath) Then
    NewestInDir = 0
    Exit Function
  End If
  Set folder = fso.GetFolder(dirPath)
  For Each item In folder.Files
    stamp = item.DateLastModified
    If stamp > best Then best = stamp
  Next
  For Each child In folder.SubFolders
    If LCase(child.Name) <> "node_modules" Then
      stamp = NewestInDir(child.Path)
      If stamp > best Then best = stamp
    End If
  Next
  Err.Clear
  On Error GoTo 0
  NewestInDir = best
End Function

' Newest timestamp that a `vite build` would actually consume.
Function NewestSource()
  Dim best, stamp
  best = NewestInDir(root & "\src")
  On Error Resume Next
  If fso.FileExists(root & "\index.html") Then
    stamp = fso.GetFile(root & "\index.html").DateLastModified
    If stamp > best Then best = stamp
  End If
  If fso.FileExists(root & "\vite.config.js") Then
    stamp = fso.GetFile(root & "\vite.config.js").DateLastModified
    If stamp > best Then best = stamp
  End If
  Err.Clear
  On Error GoTo 0
  NewestSource = best
End Function

' Run a git command in the project root and return its stdout.
'
' The read pattern here matters: an earlier version polled
' `Do While exec.StdOut.AtEndOfStream` before reading, and that DEADLOCKS on a
' command that produces no output at all (verified: `git status --porcelain` on
' a clean tree hung forever, while `git log` with output returned fine).
' Reading lines until the stream signals EOF terminates for both empty and
' non-empty output.
Function RunGit(args)
  Dim exec, line, all
  all = ""
  On Error Resume Next
  Set exec = sh.Exec("cmd /c cd /d """ & root & """ && git " & args & " 2>nul")
  If Err.Number = 0 Then
    Do While Not exec.StdOut.AtEndOfStream
      line = exec.StdOut.ReadLine()
      If all = "" Then
        all = line
      Else
        all = all & vbLf & line
      End If
    Loop
  End If
  Err.Clear
  On Error GoTo 0
  RunGit = all
End Function

' yyyy-mm-dd hh:nn:ss - sorts lexicographically, so it can be compared against
' git's own --date=format-local output without any epoch/timezone arithmetic.
Function StampText(stamp)
  StampText = Year(stamp) & "-" & Right("0" & Month(stamp), 2) & "-" & _
    Right("0" & Day(stamp), 2) & " " & Right("0" & Hour(stamp), 2) & ":" & _
    Right("0" & Minute(stamp), 2) & ":" & Right("0" & Second(stamp), 2)
End Function

Function DistStampText()
  If Not fso.FileExists(root & "\dist\index.html") Then
    DistStampText = ""
    Exit Function
  End If
  DistStampText = StampText(fso.GetFile(root & "\dist\index.html").DateLastModified)
End Function

Function BuildIsStale()
  Dim lastCommit, dirty, dist
  BuildIsStale = False
  dist = DistStampText()
  If dist = "" Then
    BuildIsStale = True
    Exit Function
  End If

  ' Anchor 1: the last commit that touched frontend source. Immune to mtime
  ' churn - a plain `git checkout` or an editor save with no content change
  ' moves mtimes but not commits, and an mtime-only check reported STALE for
  ' that (verified: src/main.js touched, git clean, mtime check said STALE).
  lastCommit = Trim(RunGit( _
    "log -1 --format=%cd --date=format-local:%Y-%m-%d_%H:%M:%S -- src index.html vite.config.js"))
  lastCommit = Replace(lastCommit, "_", " ")
  If lastCommit <> "" Then
    If dist < lastCommit Then
      BuildIsStale = True
      Exit Function
    End If
  End If

  ' Anchor 2: real uncommitted frontend edits. Ask git which files actually
  ' differ, so only genuine content changes count; then compare their mtimes.
  dirty = Trim(RunGit("status --porcelain -- src index.html vite.config.js"))
  If dirty <> "" Then
    If dist < StampText(NewestSource()) Then BuildIsStale = True
  End If
End Function

' The fixed port may serve dist/ (server.mjs / vite preview) or source
' (vite dev), so a stale build is only a log note; never block the launch.
' Silent launcher policy: note it in the launch log and open it; never show a
' MsgBox or spawn a visible build console.
Sub WarnIfStaleBuild(servePort)
  If checkOnly Then Exit Sub
  If Not BuildIsStale() Then Exit Sub
  LogLaunch "stale build; opening existing dist (run npm run build to refresh)"
End Sub

Sub LogLaunch(msg)
  Dim f, logPath
  On Error Resume Next
  logPath = root & "\_logs\open-flightweb-launch.log"
  If Not fso.FolderExists(root & "\_logs") Then fso.CreateFolder root & "\_logs"
  Set f = fso.OpenTextFile(logPath, 8, True)
  f.WriteLine StampText(Now) & " " & msg
  f.Close
  Err.Clear
  On Error GoTo 0
End Sub

Function FindEdgeExe()
  Dim candidates, p
  candidates = Array( _
    sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe", _
    sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Microsoft\Edge\Application\msedge.exe", _
    sh.ExpandEnvironmentStrings("%LocalAppData%") & "\Microsoft\Edge\Application\msedge.exe")
  FindEdgeExe = ""
  For Each p In candidates
    If fso.FileExists(p) Then
      FindEdgeExe = p
      Exit Function
    End If
  Next
End Function

' Open the browser explicitly instead of handing the URL to the shell's
' protocol association. The association can be missing or broken in a
' secondary/RDP session, in which case Shell.Run(URL) returns without any
' visible window. Edge is the browser used by this project; keep rundll32 as
' a last-resort fallback for machines where Edge is absent.
Sub OpenBrowser(url)
  Dim edgePath, sessionName, safeSession, profileDir, gpuFlags, gpuMode
  LogLaunch "open " & url & " session=" & sh.ExpandEnvironmentStrings("%SESSIONNAME%")
  edgePath = FindEdgeExe()
  If edgePath <> "" Then
    ' A dedicated Edge user-data-dir prevents an Edge process in the console
    ' session from swallowing the command and opening the page on a desktop
    ' the current RDP/console user cannot see. Profile is per session so two
    ' sessions never fight over the same profile lock.
    sessionName = Trim(sh.ExpandEnvironmentStrings("%SESSIONNAME%"))
    safeSession = Replace(Replace(sessionName, "#", "-"), ":", "-")
    If safeSession = "" Then safeSession = "default"
    If LCase(sessionName) = "console" Then
      ' Console/physical session: keep hardware WebGL through ANGLE D3D11.
      ' A fresh profile plus D3D11 resolves to the RTX adapter; the unsafe
      ' SwiftShader flag is only a fallback if a driver update blocks it.
      profileDir = "D:\System\flightweb-edge-profile-" & safeSession & "-gpu"
      gpuFlags = " --use-angle=d3d11 --ignore-gpu-blocklist --enable-gpu-rasterization --enable-unsafe-swiftshader"
      gpuMode = "hardware-d3d11"
    Else
      ' Remote/RDP/GameViewer sessions do not expose a usable hardware WebGL
      ' context on this machine. Chromium 139+ no longer falls back to
      ' SwiftShader automatically, so use the explicit ANGLE SwiftShader
      ' WebGL backend for these sessions. This is the remote-only fallback;
      ' the console session above still uses the RTX 3060.
      profileDir = "D:\System\flightweb-edge-profile-" & safeSession & "-remote-sw"
      gpuFlags = " --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader"
      gpuMode = "software-swiftshader"
    End If
    On Error Resume Next
    If Not fso.FolderExists(profileDir) Then fso.CreateFolder(profileDir)
    Err.Clear
    On Error GoTo 0
    On Error Resume Next
    sh.Run """" & edgePath & """" & gpuFlags & " --user-data-dir=""" & profileDir & """ --disable-extensions --disable-sync --start-maximized --new-window """ & url & """ --no-first-run --no-default-browser-check", 1, False
    If Err.Number = 0 Then
      LogLaunch "edge=" & edgePath
      LogLaunch "profile=" & profileDir
      LogLaunch "gpu=" & gpuMode
      On Error GoTo 0
      Exit Sub
    End If
    LogLaunch "edge-failed " & Err.Number & " " & Err.Description
    Err.Clear
    On Error GoTo 0
  End If
  On Error Resume Next
  sh.Run "rundll32.exe url.dll,FileProtocolHandler " & url, 1, False
  If Err.Number = 0 Then
    LogLaunch "fallback=rundll32"
  Else
    LogLaunch "fallback-failed " & Err.Number & " " & Err.Description
  End If
  Err.Clear
  On Error GoTo 0
End Sub

' A window can be created behind the foreground app or restored minimized.
' Try to activate the Edge window after launch; title matching stays ASCII so
' the VBS remains ANSI-safe.
Sub ActivateEdge()
  Dim i
  For i = 1 To 12
    If sh.AppActivate("Microsoft Edge") Then Exit Sub
    WScript.Sleep 500
  Next
End Sub

' Port is fixed at 4325. Do not read _logs\current-port.txt and do not scan a
' range: a temporary test server must never become the double-click target.
target = ""
targetPort = 0
If IsFlightWeb(DEFAULT_PORT) Then
  target = "http://127.0.0.1:" & DEFAULT_PORT & "/"
  targetPort = DEFAULT_PORT
End If

If target = "" Then
  If checkOnly Then
    WScript.Echo "NONE"
    WScript.Quit 0
  End If
  WarnIfStaleBuild DEFAULT_PORT
  sh.CurrentDirectory = root
  sh.Run "cmd /c cd /d """ & root & """ && node server.mjs", 0, False
  targetPort = DEFAULT_PORT
  ready = False
  For i = 1 To 16
    WScript.Sleep 500
    If IsFlightWeb(targetPort) Then
      ready = True
      Exit For
    End If
  Next
  target = "http://127.0.0.1:" & targetPort & "/"
Else
  WarnIfStaleBuild targetPort
End If

If checkOnly Then
  WScript.Echo target
  WScript.Quit 0
End If

' If the wait timed out the browser still opens; the server prints its own
' error and the page will show a connection failure rather than this script
' silently doing nothing.
OpenBrowser target
ActivateEdge
