@echo off
rem Start the DNS server for phones (points the game's names at this PC's address). Press Ctrl+C to stop
cd /d "%~dp0.."
node tools\lan_dns.js %*
pause
