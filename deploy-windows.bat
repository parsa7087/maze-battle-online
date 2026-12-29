@echo off
setlocal
cd /d "%~dp0"
echo === Maze Battle Online deployment ===
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20+ is required. Install Node.js, then run this file again.
  pause
  exit /b 1
)
call npm install
if errorlevel 1 goto failed
call npx wrangler login
if errorlevel 1 goto failed
call npm run check
if errorlevel 1 goto failed
call npm run deploy
if errorlevel 1 goto failed
echo.
echo Deployment command completed. Open the workers.dev URL shown above.
pause
exit /b 0
:failed
echo.
echo Deployment stopped because a previous command failed.
pause
exit /b 1
