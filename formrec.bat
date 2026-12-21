@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

where node >nul 2>nul || (echo [formrec] Node 22 or newer is required: https://nodejs.org & exit /b 1)

set "CMD=%~1"
if "%CMD%"=="" set "CMD=boot"
if /i "%CMD%"=="help" goto usage
if /i "%CMD%"=="-h" goto usage
if /i "%CMD%"=="--help" goto usage
if /i "%CMD%"=="install" (call formrec_oc_install.bat & exit /b %errorlevel%)
if /i "%CMD%"=="build" (call build_app.bat %2 %3 %4 %5 %6 & exit /b %errorlevel%)
if /i "%CMD%"=="clean" (
  if exist dist rmdir /s /q dist
  if /i "%~2"=="--all" if exist node_modules rmdir /s /q node_modules
  exit /b 0
)

if not exist node_modules (echo [formrec] run formrec_oc_install.bat first & exit /b 1)
if /i "%CMD%"=="backend" (call tools\boot_backend.bat %2 %3 %4 %5 %6 & exit /b %errorlevel%)
if /i "%CMD%"=="frontend" (call web\boot_frontend.bat & exit /b %errorlevel%)
if /i "%CMD%"=="lint" (
  call npm run check || exit /b 1
  call npm run agents:check
  exit /b %errorlevel%
)
if /i "%CMD%"=="test" (
  call npm run build || exit /b 1
  call npx vitest run %2 %3 %4 %5 %6
  exit /b %errorlevel%
)

if not exist dist\src\cli.js call npm run build 1>&2 || exit /b 1
if not exist dist\web\index.html call npm run build 1>&2 || exit /b 1
if /i "%CMD%"=="serve" (node dist\src\cli.js serve %2 %3 %4 %5 %6 & exit /b %errorlevel%)
if /i "%CMD% %~2"=="run mcp" (node dist\src\cli.js mcp %3 %4 %5 %6 %7 & exit /b !errorlevel!)
if /i "%CMD%"=="--mcp" (node dist\src\cli.js mcp %2 %3 %4 %5 %6 & exit /b !errorlevel!)
if /i "%CMD%"=="mcp" (node dist\src\cli.js mcp %2 %3 %4 %5 %6 & exit /b !errorlevel!)
if /i "%CMD%"=="agents" (node scripts\agents.mjs %2 %3 %4 %5 %6 & exit /b %errorlevel%)
if /i "%CMD%"=="relay" (node dist\src\cli.js relay %2 %3 %4 %5 %6 & exit /b %errorlevel%)
for %%c in (record validate check rerecord login list url version) do (
  if /i "%CMD%"=="%%c" (node dist\src\cli.js %* & exit /b !errorlevel!)
)
if /i not "%CMD%"=="boot" if /i not "%CMD%"=="dev" (
  echo [formrec] unknown command: %CMD%
  goto usage_fail
)

start "FormREC client" /min cmd /c "web\boot_frontend.bat"
echo [formrec] dev: the server prints its address with its token; the client recompiles as you edit (reload to see it)
call tools\boot_backend.bat --open
taskkill /fi "WINDOWTITLE eq FormREC client*" /t /f >nul 2>nul
exit /b 0

:usage
echo usage: formrec.bat [command] [options]
echo.
echo   (none) ^| boot        the server (127.0.0.1:8770) with the client recompiling as you edit, the page opened
echo   install              install the packages and the recorder's browser (same as formrec_oc_install.bat)
echo   backend [args]       the server only (tools\boot_backend.bat)
echo   frontend             the client only: recompile web\ into dist\web as you edit (web\boot_frontend.bat)
echo   build [options]      build the desktop app for this computer (same as build_app.bat)
echo   serve, mcp, agents, relay, record, validate, check, rerecord, login, list, url, version
echo                        the command line's own commands
echo   test [files]         the whole test suite, or the named test files
echo   lint                 type-check the server and the client, and the agents' tool references
echo   clean [--all]        remove dist\ (--all also node_modules)
exit /b 0
:usage_fail
echo usage: formrec.bat [command] [options] (formrec.bat help lists them)
exit /b 2
