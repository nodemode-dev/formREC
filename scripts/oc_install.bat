@echo off
cd /d "%~dp0\.."
rem The server's packages, and the browser the headless recorder uses for walkthroughs an agent records (the studio does
rem not need it): --no-browser leaves it out, and Help, Install the Recorder Browser fetches it later.
where node >nul 2>nul || (echo Node 22 or newer is required: https://nodejs.org & exit /b 1)
if exist package-lock.json (
  call npm ci --no-audit --no-fund || exit /b 1
) else (
  call npm install --no-audit --no-fund || exit /b 1
)
if /i not "%~1"=="--no-browser" (
  call npx playwright install chromium || exit /b 1
)
call npx tsc -p tsconfig.json || exit /b 1
node -v
