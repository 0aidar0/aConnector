@echo off
chcp 65001 >nul
rem Полная локальная проверка: cargo test + testnode + весь набор E2E.
rem Использование: check.cmd [аргументы для E2E, напр. --filter chat]
setlocal EnableExtensions
cd /d "%~dp0"

call :addpath "%LOCALAPPDATA%\Programs\PortableGit\cmd"
call :addpath "%USERPROFILE%\.cargo\bin"
call :addpath "C:\Program Files\dotnet"
where cargo >nul 2>nul || (echo ОШИБКА: cargo не найден в PATH & goto :fail)
where dotnet >nul 2>nul || (echo ОШИБКА: dotnet не найден в PATH & goto :fail)

rem ACONN_ELEVATE=0 — тесты собираются с asInvoker-манифестом
set "ACONN_ELEVATE=0"

echo === [1/3] cargo test --workspace ===
cargo test --workspace
if errorlevel 1 goto :fail

echo === [2/3] сборка aconn-testnode ===
cargo build --release -p aconn-testnode
if errorlevel 1 goto :fail

echo === [3/3] E2E (все сценарии) ===
dotnet run --project tests\aConnector.E2E -c Release -- --retries 1 %*
if errorlevel 1 goto :fail

if exist "tests\out\report.html" start "" "tests\out\report.html"
echo.
echo Всё зелёное! Отчёт: tests\out\report.html
call :pause
endlocal & exit /b 0

:addpath
if exist "%~1" echo %PATH% | find /i "%~1" >nul || set "PATH=%~1;%PATH%"
exit /b 0

:pause
if not defined ACONN_NONINTERACTIVE pause
exit /b 0

:fail
echo.
echo ОШИБКА: проверка не пройдена (см. вывод выше и tests\out\report.html)
call :pause
endlocal & exit /b 1
