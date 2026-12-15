@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo  Money-Pro local dashboard
echo  Data stays on this computer. Close this window to stop the server.
echo.
set "PYCMD=py -3.12"
%PYCMD% -c "import sys" >nul 2>nul
if errorlevel 1 set "PYCMD=python"
%PYCMD% "%~dp0web\server.py"
if errorlevel 1 pause