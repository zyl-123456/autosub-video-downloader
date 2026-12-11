' yt-dlp download UI launcher (VBS, ASCII-only)
' Strategy: write a temporary .cmd launcher, then run it.
' All prompts inside that .cmd are plain ASCII to avoid codepage issues.
Option Explicit
Dim BASE, NODE, PORT, ws, fso, batPath, bat, cmd

BASE = "D:\000-me-work\video-downloading\"
PORT = "8731"
batPath = BASE & "_run_server.cmd"

Set ws  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' ---- locate node: bundled node.exe > managed fallback > PATH ----
NODE = ""
If fso.FileExists(BASE & "node.exe") Then
    NODE = BASE & "node.exe"
End If
If NODE = "" Then
    If fso.FileExists("C:\Users\joe\.workbuddy\binaries\node\versions\22.22.2-2\node.exe") Then
        NODE = "C:\Users\joe\.workbuddy\binaries\node\versions\22.22.2-2\node.exe"
    End If
End If
If NODE = "" Then
    NODE = "node"
End If

' Check yt-dlp exists
If Not fso.FileExists(BASE & "yt-dlp.exe") Then
    MsgBox "yt-dlp.exe not found in:" & vbCrLf & BASE, vbCritical, "Error"
    WScript.Quit 1
End If

' Build the temp .cmd file (ASCII; plain-English prompts)
Set bat = fso.CreateTextFile(batPath, True)
bat.WriteLine "@echo off"
bat.WriteLine "chcp 65001 >nul"
bat.WriteLine "title Video Downloader Service"
bat.WriteLine "echo ============================================================"
bat.WriteLine "echo   Video downloader UI is starting..."
bat.WriteLine "echo   Open:  http://127.0.0.1:" & PORT
bat.WriteLine "echo   Save:  " & BASE & "downloaded videos"
bat.WriteLine "echo   Need:  VPN proxy (7897) ON"
bat.WriteLine "echo   Close this window to stop the service"
bat.WriteLine "echo ============================================================"
bat.WriteLine "echo."
bat.WriteLine """" & NODE & """ """ & BASE & "server.js"""
bat.WriteLine "echo."
bat.WriteLine "echo [Service stopped] Press any key to close."
bat.WriteLine "pause >nul"
bat.Close

' Open browser shortly after (background, fire-and-forget)
ws.Run "cmd.exe /c ping -n 3 127.0.0.1 >nul & start http://127.0.0.1:" & PORT, 0, False

' Launch the persistent cmd window running Node in foreground
cmd = "cmd.exe /k """ & batPath & """"
ws.Run cmd, 1, False

WScript.Quit 0
