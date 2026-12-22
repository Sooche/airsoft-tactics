@echo off
cd /d "%~dp0"
echo ==================================================
echo  Airsoft Tactics - server + public tunnel
echo ==================================================
echo.

rem 1) App server on localhost:3000
start "airsoft-server" cmd /k node server.js

rem 2) Cloudflare tunnel (creates public https link)
set "CF=C:\Program Files (x86)\cloudflared\cloudflared.exe"
if not exist "%CF%" set "CF=C:\Program Files\cloudflared\cloudflared.exe"
start "airsoft-tunnel" cmd /k ""%CF%" tunnel --url http://localhost:3000"

echo.
echo Two black windows opened.
echo  - In the "airsoft-tunnel" window, find the https://xxxx.trycloudflare.com URL.
echo  - Open that URL in your browser, build a tactic, then Share the link to friends.
echo.
echo To stop: close both windows.
pause
