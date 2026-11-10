@echo off
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node 22 or newer is required: https://nodejs.org
  exit /b 1
)
for /f "delims=" %%v in ('node -p "process.versions.node.split('.')[0]"') do set "NODE_MAJOR=%%v"
if %NODE_MAJOR% LSS 22 (
  echo Node 22 or newer is required: https://nodejs.org
  exit /b 1
)

call scripts\oc_install.bat %1 || exit /b 1
call web\oc_install.bat || exit /b 1

where ffmpeg >nul 2>nul || echo Optional: FFmpeg gives tracks a seek index and makes exports, GIFs and share renditions (https://ffmpeg.org).
echo.
echo FormRec is ready to run from source. Start it with: formrec.bat
echo Agents (Claude Code, Codex, Cursor) reach it through formrec.bat mcp, or connect them with formrec.bat agents install.
echo The desktop app: build_app.bat (needs Rust from https://rustup.rs and Git Bash).
