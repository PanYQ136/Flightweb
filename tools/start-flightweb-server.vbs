Option Explicit
' Hidden server starter used by the Windows logon scheduled task.
' The task launches wscript.exe (GUI subsystem), so no console flashes; the
' node child below is started with window style 0 and also stays hidden.

Dim fso, sh, root, logPath
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
logPath = root & "\_logs\start-flightweb-server.log"

Sub LogMsg(msg)
  Dim f
  On Error Resume Next
  If Not fso.FolderExists(root & "\_logs") Then fso.CreateFolder root & "\_logs"
  Set f = fso.OpenTextFile(logPath, 8, True)
  f.WriteLine Year(Now) & "-" & Right("0" & Month(Now), 2) & "-" & _
    Right("0" & Day(Now), 2) & " " & Right("0" & Hour(Now), 2) & ":" & _
    Right("0" & Minute(Now), 2) & ":" & Right("0" & Second(Now), 2) & " " & msg
  f.Close
  Err.Clear
  On Error GoTo 0
End Sub

Function IsRunning()
  Dim req
  IsRunning = False
  On Error Resume Next
  Set req = CreateObject("WinHttp.WinHttpRequest.5.1")
  req.SetTimeouts 1000, 1000, 1000, 1000
  req.Open "GET", "http://127.0.0.1:4301/", False
  req.Send
  If Err.Number = 0 Then
    If req.Status = 200 Then
      If InStr(1, req.ResponseText, "cesiumContainer", vbTextCompare) > 0 Then
        IsRunning = True
      End If
    End If
  End If
  Err.Clear
  On Error GoTo 0
End Function

LogMsg "autostart begin"
If IsRunning() Then
  LogMsg "already running"
  WScript.Quit 0
End If

sh.CurrentDirectory = root
On Error Resume Next
sh.Run "cmd /c cd /d """ & root & """ && set ""PORT=4301"" && ""C:\Program Files\nodejs\node.exe"" server.mjs >> ""_logs\start-flightweb-server.out.log"" 2>&1", 0, False
If Err.Number <> 0 Then
  LogMsg "start failed " & Err.Number & " " & Err.Description
  Err.Clear
  WScript.Quit 1
End If
On Error GoTo 0

WScript.Sleep 800
LogMsg "launcher returned; node starts asynchronously"
