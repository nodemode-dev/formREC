@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "SERVER_ONLY=0"
set "SKIP_WEB=0"
:args
if "%~1"=="" goto checked_args
if /i "%~1"=="--server-only" set "SERVER_ONLY=1" & shift & goto args
if /i "%~1"=="--skip-web" set "SKIP_WEB=1" & shift & goto args
if /i "%~1"=="--help" goto usage
if /i "%~1"=="-h" goto usage
echo [build_app] unknown option: %~1
goto usage_fail

:checked_args
where node >nul 2>nul || (echo [build_app] Node 22 or newer is required: https://nodejs.org/ & exit /b 1)
for /f "delims=" %%v in ('node -p "process.versions.node.split('.')[0]"') do set "NODE_MAJOR=%%v"
if !NODE_MAJOR! LSS 22 (echo [build_app] Node 22 or newer is required: https://nodejs.org/ & exit /b 1)
for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set "APPV=%%v"
echo [build_app] FormRec v%APPV%

if not exist node_modules (
  echo [build_app] installing the packages
  call npm ci --no-audit --no-fund || exit /b 1
)
if "%SKIP_WEB%"=="1" (
  if not exist dist\web\index.html (echo [build_app] dist\web\index.html is missing: run without --skip-web & exit /b 1)
  echo [build_app] building the server ^(the client in dist\web is kept^)
  call npx tsc -p tsconfig.json || exit /b 1
) else (
  echo [build_app] building the server and the client
  call npm run build || exit /b 1
)
if "%SERVER_ONLY%"=="1" (echo [build_app] done: dist\ ^(run it with formrec.bat serve^) & exit /b 0)

where cargo >nul 2>nul || (echo [build_app] Rust is needed for the desktop app: install it from https://rustup.rs and run build_app.bat again & exit /b 1)
where bash >nul 2>nul || (echo [build_app] Git Bash is needed for the desktop build ^(setup\build_release is a bash script^): https://git-scm.com/download/win & exit /b 1)
rustup target list --installed | findstr /x "x86_64-pc-windows-msvc" >nul || (echo [build_app] the Rust target x86_64-pc-windows-msvc is not installed: rustup target add x86_64-pc-windows-msvc & exit /b 1)
findstr /c:"\"version\": \"%APPV%\"" src-tauri\tauri.conf.json >nul || (echo [build_app] src-tauri\tauri.conf.json does not carry version %APPV% & exit /b 1)

echo [build_app] staging and bundling the desktop app for x86_64-pc-windows-msvc
bash setup/build_release --target x86_64-pc-windows-msvc
set "STATUS=%ERRORLEVEL%"
if not "%STATUS%"=="0" (echo [build_app] the desktop build failed; the log above shows the first error & exit /b %STATUS%)
echo [build_app] done. The installer and the portable zip are in release-dist\
exit /b 0

:usage
echo usage: build_app.bat [--server-only] [--skip-web]
echo Builds the FormRec desktop app for Windows with the server inside it: the -setup.exe and a portable zip in release-dist\.
echo   --server-only    stop after building dist\ (run it with formrec.bat serve)
echo   --skip-web       reuse the client already in dist\web
exit /b 0
:usage_fail
echo usage: build_app.bat [--server-only] [--skip-web]
exit /b 2
