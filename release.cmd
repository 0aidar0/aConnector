@echo off
chcp 65001 >nul
rem Выпуск релиза: bump версии, коммит "Release vX.Y.Z", тег, push main + тег.
rem Использование: release.cmd [X.Y.Z] [--dry-run]
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

call :addpath "%LOCALAPPDATA%\Programs\PortableGit\cmd"
call :addpath "%USERPROFILE%\.cargo\bin"
where git >nul 2>nul || (echo ОШИБКА: git не найден в PATH & goto :fail)
where cargo >nul 2>nul || (echo ОШИБКА: cargo не найден в PATH & goto :fail)
where powershell >nul 2>nul || (echo ОШИБКА: powershell не найден & goto :fail)

set "VER=%~1"
set "DRYRUN="
if /i "%~2"=="--dry-run" set "DRYRUN=1"
if /i "%~1"=="--dry-run" (set "DRYRUN=1" & set "VER=")

rem --- текущая версия ---
for /f "usebackq delims=" %%v in (`powershell -NoProfile -Command "(Get-Content 'app\src-tauri\tauri.conf.json' -Raw -Encoding UTF8 | ConvertFrom-Json).version"`) do set "CUR=%%v"
if not defined CUR (echo ОШИБКА: не удалось прочитать версию из tauri.conf.json & goto :fail)
echo Текущая версия: %CUR%

if not defined VER (
    for /f "usebackq delims=" %%s in (`powershell -NoProfile -Command "$v=[version]'%CUR%'; $t=@(git tag --list 'v*') + @(git ls-remote --tags origin 2>$null | %% { ($_ -split 'refs/tags/')[1] }) | %% { ($_ -replace '^v','' -replace '\^\{\}$','') } | ? { $_ -match '^\d+\.\d+\.\d+$' } | %% { [version]$_ }; $m=@($t + $v | sort)[-1]; '{0}.{1}.{2}' -f $m.Major,$m.Minor,($m.Build+1)"`) do set "SUGG=%%s"
    if defined ACONN_NONINTERACTIVE (set "VER=!SUGG!") else (set /p "VER=Новая версия [!SUGG!]: ")
    if not defined VER set "VER=!SUGG!"
)

echo(%VER%| findstr /r "^[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*$" >nul || (echo ОШИБКА: версия должна быть в формате X.Y.Z & goto :fail)

rem --- тег не должен существовать ---
git rev-parse -q --verify "refs/tags/v%VER%" >nul 2>nul && (echo ОШИБКА: тег v%VER% уже существует локально & goto :fail)
for /f "delims=" %%t in ('git ls-remote --tags origin "v%VER%" 2^>nul') do (echo ОШИБКА: тег v%VER% уже есть на origin & goto :fail)

rem --- рабочее дерево должно быть чистым ---
for /f "delims=" %%s in ('git status --porcelain') do set "DIRTY=1"
if defined DIRTY (echo ОШИБКА: есть незакоммиченные изменения — сначала publish.cmd или отмените их & git status --short & goto :fail)

rem --- URL GitHub Actions ---
for /f "delims=" %%u in ('git remote get-url origin') do set "URL=%%u"
set "URL=%URL:git@github.com:=https://github.com/%"
set "URL=%URL:.git=%"

echo.
if defined DRYRUN (echo [dry-run] версия %CUR% -^> %VER%) else (echo Версия %CUR% -^> %VER%)
powershell -NoProfile -ExecutionPolicy Bypass -File tools\bump-version.ps1 %VER% || goto :fail
if defined DRYRUN (
    git checkout -- app\src-tauri\tauri.conf.json rust\core\Cargo.toml rust\testnode\Cargo.toml app\helper\Cargo.toml app\src-tauri\Cargo.toml
    echo [dry-run] выполнил бы: cargo metadata ^(обновление Cargo.lock^), git commit "Release v%VER%", git tag v%VER%, git push origin main + v%VER%
    echo [dry-run] Actions: %URL%/actions
    goto :ok
)

echo Обновление Cargo.lock...
cargo metadata --format-version 1 -q >nul || (echo ОШИБКА: cargo metadata & git checkout -- . & goto :fail)

git add app\src-tauri\tauri.conf.json rust\core\Cargo.toml rust\testnode\Cargo.toml app\helper\Cargo.toml app\src-tauri\Cargo.toml Cargo.lock
git commit -m "Release v%VER%" || goto :fail
git tag "v%VER%" || goto :fail
git push origin main || goto :fail
git push origin "v%VER%" || goto :fail

:ok
echo.
echo Готово: v%VER%. Сборка релиза: %URL%/actions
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
echo ОШИБКА: релиз не выполнен (см. вывод выше)
call :pause
endlocal & exit /b 1
