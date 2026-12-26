@echo off
setlocal
pushd "%~dp0" || exit /b 1
echo This unregisters only this copy of Codex Dubias. Files are kept.
magpie.com plugin rm "%CD%"
set "code=%ERRORLEVEL%"
popd
if /I not "%~1"=="--no-pause" pause
exit /b %code%
