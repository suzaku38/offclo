@echo off
rem Start the server from this folder (also works with "Run as administrator", which starts in System32)
cd /d "%~dp0"
node server.js
pause
