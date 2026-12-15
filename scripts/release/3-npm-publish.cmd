@echo off
rem Step 3 - publish @xrpname/xrpname-mcp to npm (prepublishOnly runs the build).
cd /d "%~dp0..\.."
call npm whoami || (echo Not logged in: run "npm login" first. & goto :end)
call npm publish --access public && (echo. & echo === STEP 3 OK: published to npm ===) || (echo. & echo === STEP 3 FAILED ===)
:end
pause
