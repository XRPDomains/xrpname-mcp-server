@echo off
rem Step 2 - push main (fast-forward) to github.com/XRPDomains/xrpname-mcp-server.
cd /d "%~dp0..\.."
git status --short
git log --oneline origin/main..main
git push origin main && (echo. & echo === STEP 2 OK: pushed ===) || (echo. & echo === STEP 2 FAILED ===)
pause
