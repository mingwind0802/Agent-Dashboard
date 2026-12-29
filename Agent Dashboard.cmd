@echo off
setlocal
cd /d "%~dp0"
where.exe node.exe >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 24 LTS and reopen Agent Dashboard.cmd.
  pause
  exit /b 1
)
title Agent Dashboard
chcp 65001 >nul
node.exe server.mjs --open
if errorlevel 1 pause

