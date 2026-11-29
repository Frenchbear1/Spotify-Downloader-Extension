@echo off
setlocal EnableDelayedExpansion
title Crate setup
cd /d "%~dp0"
echo ============================================
echo   Crate setup  (one time only)
echo ============================================
echo.

rem ---- find a real Python (the Microsoft Store "python" shortcut doesn't count)
set "PY="
python -c "import sys" >nul 2>nul && set "PY=python"
if not defined PY ( py -3 -c "import sys" >nul 2>nul && set "PY=py -3" )
if not defined PY (
  echo Installing Python 3.12...
  winget install -e --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements
  if exist "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" set "PY="%LOCALAPPDATA%\Programs\Python\Python312\python.exe""
)
if not defined PY (
  echo.
  echo Couldn't find Python after installing. Close this window and run setup.bat again.
  pause
  exit /b 1
)
echo Using Python: %PY%

where ffmpeg >nul 2>nul || (
  echo Installing ffmpeg ^(makes the MP3s^)...
  winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
)
where deno >nul 2>nul || (
  echo Installing Deno ^(yt-dlp needs it for YouTube^)...
  winget install -e --id DenoLand.Deno --accept-package-agreements --accept-source-agreements
)

echo.
echo Installing Python packages...
%PY% -m pip install --upgrade pip >nul
%PY% -m pip install --upgrade -r requirements.txt
if errorlevel 1 (
  echo Package install failed. See the messages above.
  pause
  exit /b 1
)

echo.
echo Letting the Crate extension start the helper...
%PY% register_host.py
if errorlevel 1 (
  echo Couldn't register the launcher. See the message above.
  pause
  exit /b 1
)

echo.
echo Starting the helper in the background...
start "" wscript.exe "%~dp0start-hidden.vbs"

echo.
echo ============================================
echo   All set! You won't need this window again.
echo   From now on the Crate dashboard starts the
echo   helper by itself. Reload the extension in
echo   chrome://extensions if it was already open.
echo ============================================
pause
