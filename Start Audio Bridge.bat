@echo off
setlocal
cd /d "%~dp0"
set "FFMPEG_PATH=%~dp0ffmpeg.exe"
set "FFPROBE_PATH=%~dp0ffprobe.exe"
set "NAB_OPEN_BROWSER=1"

if not exist "%~dp0node.exe" (
  echo node.exe was not found in this folder.
  echo Download nuvio-audio-bridge-windows.zip from the GitHub Releases page:
  echo https://github.com/Poe1924/nuvio-audio-bridge/releases/latest
  pause
  exit /b 1
)

if not exist "%~dp0ffmpeg.exe" (
  echo ffmpeg.exe was not found in this folder. Use the release ZIP package.
  pause
  exit /b 1
)

"%~dp0node.exe" "%~dp0server.js"
echo.
echo Audio Bridge stopped.
pause
