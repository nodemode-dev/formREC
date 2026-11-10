@echo off
cd /d "%~dp0\.."
if not exist node_modules (echo [backend] run formrec_oc_install.bat first & exit /b 1)
if "%FORMREC_PORT%"=="" set FORMREC_PORT=8770
rem The server is TypeScript compiled into dist\src; it serves the client from dist\web, built first when it is missing.
call npx tsc -p tsconfig.json || exit /b 1
if not exist dist\web\index.html (node scripts\build-web.mjs || exit /b 1)
node dist\src\cli.js serve %*
