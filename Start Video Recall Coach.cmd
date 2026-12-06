@echo off
rem Double-click to start Video Recall Coach. Arguments are passed on, e.g. -Demo
title Video Recall Coach
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
if errorlevel 1 pause
