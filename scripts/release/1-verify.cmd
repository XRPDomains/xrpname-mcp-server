@echo off
rem Step 1 - clean install for Windows, typecheck, tests, production audit.
cd /d "%~dp0..\.."
echo === xrpname-mcp release check (%CD%) ===
call npm ci --no-fund || goto :fail
call npm run typecheck || goto :fail
call npm test || goto :fail
call npm audit --omit=dev || goto :fail
echo.
echo === STEP 1 OK: ready to release ===
goto :end
:fail
echo.
echo === STEP 1 FAILED - see the output above ===
:end
pause
