@echo off
setlocal
title Crate helper setup
cd /d "%~dp0"
echo === Crate helper setup ===
echo.

where python >nul 2>nul
if errorlevel 1 (
  echo Python not found. Installing Python 3.12 with winget...
  winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
  echo.
  echo Python installed. Close this window and run setup.bat again so PATH updates.
  pause
  exit /b
)

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo Installing ffmpeg ^(needed to make MP3s^)...
  winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
)

where deno >nul 2>nul
if errorlevel 1 (
  echo Installing Deno ^(yt-dlp needs it to read YouTube^)...
  winget install -e --id DenoLand.Deno --accept-package-agreements --accept-source-agreements
)

echo.
echo Installing Python packages...
python -m pip install --upgrade pip
python -m pip install --upgrade -r requirements.txt
if errorlevel 1 (
  echo Package install failed. See the messages above.
  pause
  exit /b 1
)

echo.
echo Done! Start the helper with start.bat ^(window^) or start-hidden.vbs ^(background^).
echo To start it automatically when you sign in, run add-to-startup.bat.
pause
