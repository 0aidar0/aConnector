@echo off
chcp 65001 >nul
rem Публикация изменений: git add -A, коммит с сообщением, push в main (в CI прогоняется полная проверка).
rem Использование: publish.cmd ["сообщение коммита"] [--dry-run]
setlocal EnableExtensions
cd /d "%~dp0"

call :addpath "%LOCALAPPDATA%\Programs\PortableGit\cmd"
where git >nul 2>nul || (echo ОШИБКА: git не найден в PATH & goto :fail)

set "MSG=%~1"
set "DRYRUN="
if /i "%~2"=="--dry-run" set "DRYRUN=1"
if /i "%~1"=="--dry-run" (set "DRYRUN=1" & set "MSG=")

for /f "delims=" %%u in ('git remote get-url origin') do set "URL=%%u"
set "URL=%URL:git@github.com:=https://github.com/%"
set "URL=%URL:.git=%"

git add -A
git status --short
for /f "delims=" %%s in ('git status --porcelain') do set "DIRTY=1"
if not defined DIRTY (echo Нет изменений для коммита. & goto :ok)

if not defined MSG (
    if defined DRYRUN (set "MSG=(сообщение будет запрошено)") else (set /p "MSG=Сообщение коммита: ")
)
if not defined MSG (echo ОШИБКА: пустое сообщение коммита & goto :fail)

if defined DRYRUN (
    echo [dry-run] выполнил бы: git commit -m "%MSG%", git push origin main
    echo [dry-run] Actions: %URL%/actions
    goto :ok
)

git commit -m "%MSG%" || goto :fail
git push origin main || goto :fail

:ok
echo.
echo Готово. Проверка CI: %URL%/actions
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
echo ОШИБКА: публикация не выполнена (см. вывод выше)
call :pause
endlocal & exit /b 1
