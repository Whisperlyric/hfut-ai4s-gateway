@echo off
rem Double-click launcher: starts the gateway in the background and leaves a key menu open.
title HFUT AI4S Gateway
node "%~dp0bin\hfut-ai4s-gateway.js" menu %*
if errorlevel 1 (
  echo.
  pause
)
