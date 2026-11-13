@echo off
cd /d "%~dp0"
echo StageCue: http://127.0.0.1:8793
echo Keep this window open while practicing. Ctrl+C stops the server.
node server.mjs
pause
