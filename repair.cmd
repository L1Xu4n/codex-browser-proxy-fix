@echo off
setlocal
rem Prefer the Node runtime already bundled with Codex; it only runs this utility.
set "REPAIR_NODE="
for /d %%R in ("%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node\*") do (
  if exist "%%~fR\bin\node.exe" set "REPAIR_NODE=%%~fR\bin\node.exe"
)
if not defined REPAIR_NODE (
  echo Codex bundled Node was not found. Open Codex once, then retry.
  exit /b 1
)
rem The utility resolves the patch target from manifests, not from this host runtime.
"%REPAIR_NODE%" "%~dp0scripts\codex-browser-proxy.mjs" %*
exit /b %errorlevel%
