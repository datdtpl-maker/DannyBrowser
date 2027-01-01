' VBScript (Windows) — Launch DannyBrowser 24/7 Watchdog Completely Hidden (Zero Console Window)
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "C:\DannyBrowser"
WshShell.Run """C:\Program Files\nodejs\node.exe"" ""C:\DannyBrowser\scripts\server-watchdog.mjs""", 0, False
