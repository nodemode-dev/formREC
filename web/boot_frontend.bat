@echo off
cd /d "%~dp0\.."
if not exist node_modules (echo [frontend] run formrec_oc_install.bat first & exit /b 1)
rem The client is plain TypeScript compiled into dist\web, which the server serves: build it, then again on each change
rem to web\ or shared\.
node --watch-path=web --watch-path=shared --watch-preserve-output scripts\build-web.mjs
