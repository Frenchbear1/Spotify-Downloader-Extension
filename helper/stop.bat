@echo off
rem Stops a background Crate helper (pythonw running crate_helper.py)
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*crate_helper.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo Crate helper stopped.
pause
