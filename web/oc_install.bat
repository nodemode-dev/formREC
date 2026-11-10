@echo off
cd /d "%~dp0\.."
rem The client has no packages of its own: it compiles with the repository's TypeScript (package.json at the root).
if not exist node_modules (
  if exist package-lock.json (
    call npm ci --no-audit --no-fund || exit /b 1
  ) else (
    call npm install --no-audit --no-fund || exit /b 1
  )
)
node scripts\build-web.mjs
