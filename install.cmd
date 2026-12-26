@echo off
setlocal
pushd "%~dp0" || exit /b 1
where magpie.com >nul 2>&1 || goto nomagpie
where node.exe >nul 2>&1 || goto nonode
if not exist "node_modules\lmfpd\bin\fpd.js" (
  echo Restoring the locked dependencies from npm...
  call npm.cmd ci --ignore-scripts --no-audit --no-fund
  if errorlevel 1 goto failed
)
node.exe src\check.mjs --offline
if errorlevel 1 goto failed
magpie.com plugin add "%CD%"
if errorlevel 1 goto failed
echo.
echo Installed Codex Dubias. Open its page in Magpie. Keep this folder in place.
echo No fingerprint requests were sent.
set "code=0"
goto finish
:nomagpie
echo Cannot find magpie.com. Install Magpie and enable its command line first.
goto failed
:nonode
echo Cannot find node.exe. Install Node.js 22 or newer first.
:failed
echo Installation did not complete. See the error above.
set "code=1"
:finish
popd
if /I not "%~1"=="--no-pause" pause
exit /b %code%
