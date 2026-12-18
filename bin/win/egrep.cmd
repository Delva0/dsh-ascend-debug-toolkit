@echo off
setlocal
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "_PY="
if defined ASCEND_BETTER_GREP_PYTHON if exist "%ASCEND_BETTER_GREP_PYTHON%" set "_PY=%ASCEND_BETTER_GREP_PYTHON%"
if defined _PY goto :run
for /f "delims=" %%P in ('where python3 2^>nul ^| findstr /i /v "\\WindowsApps\\"') do if not defined _PY set "_PY=%%P"
if defined _PY goto :run
for /f "delims=" %%P in ('where python 2^>nul ^| findstr /i /v "\\WindowsApps\\"') do if not defined _PY set "_PY=%%P"
if defined _PY goto :run
if exist "%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\python\python.exe" set "_PY=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\python\python.exe"
if defined _PY goto :run
where py >nul 2>&1
if errorlevel 1 goto :nopy
py -3 -S "%~dp0_egrep.py" %*
exit /b %ERRORLEVEL%
:run
"%_PY%" -S "%~dp0_egrep.py" %*
exit /b %ERRORLEVEL%
:nopy
echo egrep: real python3 runtime not found >&2
exit /b 2
