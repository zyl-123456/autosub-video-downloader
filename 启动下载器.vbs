' Autosub Video Downloader - desktop launcher (silent, no console)
' Double-click = start the service (tray mode) then open the Web UI.
' The tray icon stays in the system tray; right-click it for menu.
' ASCII ONLY - keep it that way (wscript reads .vbs as ANSI on Windows;
' UTF-8 Chinese text here gets decoded as garbage and breaks parsing).
Option Explicit
Dim base, ws, fso, ok, i, port, portFile, rawPort

base = Replace(WScript.ScriptFullName, WScript.ScriptName, "")
Set ws = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' server.js writes its effective port to .runtime-port (config.json may change it).
' First run has no marker yet -> fall back to the default 8731.
port = 8731
portFile = base & ".runtime-port"
If fso.FileExists(portFile) Then
    On Error Resume Next
    rawPort = Trim(fso.OpenTextFile(portFile, 1).ReadAll)
    If IsNumeric(rawPort) Then
        If CLng(rawPort) > 0 Then port = CLng(rawPort)
    End If
    On Error GoTo 0
End If

' 1) start service in tray mode (hidden, server + tray icon)
ws.Run "wscript.exe """ & base & "tray.vbs""", 0, False

' 2) wait until the local UI answers (max ~10s), then open it
ok = False
For i = 1 To 20
    WScript.Sleep 500
    If HttpOk("http://127.0.0.1:" & port & "/") Then
        ok = True
        Exit For
    End If
Next

If ok Then
    ws.Run "http://127.0.0.1:" & port & "/", 1, False
Else
    MsgBox "The downloader did not start in time." & vbCrLf & _
           "Check node.exe / yt-dlp.exe exist in:" & vbCrLf & base & vbCrLf & _
           "(tried port " & port & " - see .runtime-port / config.json)", _
           vbExclamation, "Autosub Video Downloader"
End If

Function HttpOk(url)
    On Error Resume Next
    Dim x
    Set x = CreateObject("MSXML2.XMLHTTP")
    x.open "GET", url, False
    x.send
    HttpOk = (x.status = 200)
    Set x = Nothing
    On Error GoTo 0
End Function
