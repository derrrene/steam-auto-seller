' Steam Auto-Seller Windowless Desktop Launcher
' Launches the local server silently (no command prompt window) and opens the dashboard.

Option Explicit

Dim fso, shell, appDir, url, runnerScript, waitedMs

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

appDir = fso.GetParentFolderName(WScript.ScriptFullName)
url = "http://127.0.0.1:3456"
runnerScript = appDir & "\scripts\run-hidden.ps1"

Function IsServerUp(targetUrl)
    On Error Resume Next
    Dim http
    Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
    http.SetTimeouts 400, 400, 400, 600
    http.Open "GET", targetUrl, False
    http.Send
    If Err.Number = 0 And http.Status >= 200 And http.Status < 500 Then
        IsServerUp = True
    Else
        IsServerUp = False
    End If
    Err.Clear
    On Error GoTo 0
End Function

' If already running, just open the dashboard directly
If IsServerUp(url) Then
    shell.Run url, 1, False
    WScript.Quit 0
End If

' Start the local server silently in the background (window style 0 = hidden)
Dim cmd
cmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & runnerScript & """"
shell.CurrentDirectory = appDir
shell.Run cmd, 0, False

' Wait up to 20 seconds for the server to bind before opening the browser
waitedMs = 0
Do While waitedMs < 20000
    WScript.Sleep 300
    waitedMs = waitedMs + 300
    If IsServerUp(url) Then
        shell.Run url, 1, False
        WScript.Quit 0
    End If
Loop

MsgBox "Steam Auto-Seller did not start within 20 seconds." & vbCrLf & _
       "Make sure Node.js LTS is installed, or check:" & vbCrLf & _
       appDir & "\data\server.log", vbExclamation, "Steam Auto-Seller"
