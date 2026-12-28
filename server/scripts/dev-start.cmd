@echo off
rem Moox v5 dev server launcher: build + start with admin bootstrap email.
rem Usage: server\scripts\dev-start.cmd  (listens on 8787, log -> server.log)
cd /d "%~dp0.."
call npm run build || exit /b 1
set "ADMIN_BOOTSTRAP_EMAIL=admin@moox.local"
node --env-file-if-exists=.env dist/index.js >> server.log 2>&1
