' Starts the Crate helper in the background with no window.
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = here
py = "pythonw"
' Prefer the exact Python that setup.bat registered (works even if PATH is stale)
If fso.FileExists(here & "\crate_host.bat") Then
  Set f = fso.OpenTextFile(here & "\crate_host.bat", 1)
  Do Until f.AtEndOfStream
    line = f.ReadLine
    If InStr(line, "python") > 0 And Left(line, 1) = """" Then
      exe = Mid(line, 2, InStr(2, line, """") - 2)
      w = Replace(exe, "python.exe", "pythonw.exe")
      If fso.FileExists(w) Then py = """" & w & """" Else py = """" & exe & """"
    End If
  Loop
  f.Close
End If
sh.Run py & " """ & here & "\crate_helper.py""", 0, False
