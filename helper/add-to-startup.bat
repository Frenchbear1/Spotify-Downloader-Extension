@echo off
cd /d "%~dp0"
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Crate helper.lnk"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%LNK%'); $s.TargetPath='wscript.exe'; $s.Arguments='\"%~dp0start-hidden.vbs\"'; $s.WorkingDirectory='%~dp0'; $s.Save()"
echo Crate helper will now start in the background every time you sign in.
echo (To undo, delete "Crate helper" from: %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup)
start "" wscript.exe "%~dp0start-hidden.vbs"
pause
