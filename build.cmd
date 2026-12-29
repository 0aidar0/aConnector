@echo off
chcp 65001 >nul
rem Локальная сборка релизных файлов в dist\:
rem   aConnectorSetup.exe (NSIS, requireAdministrator), aConnectorHelper.exe, aConnector.apk
setlocal EnableExtensions
cd /d "%~dp0"

call :addpath "%LOCALAPPDATA%\Programs\PortableGit\cmd"
call :addpath "%USERPROFILE%\.cargo\bin"
where cargo >nul 2>nul || (echo ОШИБКА: cargo не найден в PATH & goto :fail)
where cargo-tauri >nul 2>nul || (echo ОШИБКА: tauri-cli не найден. Установите: cargo install tauri-cli --version ^^2 --locked & goto :fail)

rem --- Android-окружение по умолчанию (если не задано) ---
if not defined ANDROID_HOME if exist "%LOCALAPPDATA%\Android\Sdk" set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
if not defined NDK_HOME if defined ANDROID_HOME if exist "%ANDROID_HOME%\ndk\27.0.12077973" set "NDK_HOME=%ANDROID_HOME%\ndk\27.0.12077973"
if not defined JAVA_HOME if exist "C:\Program Files\Microsoft\jdk-17.0.21.103-hotspot" set "JAVA_HOME=C:\Program Files\Microsoft\jdk-17.0.21.103-hotspot"
if not defined JAVA_HOME if exist "C:\Program Files\Android\Android Studio\jbr" set "JAVA_HOME=C:\Program Files\Android\Android Studio\jbr"

if not exist dist mkdir dist

rem --- ACONN_ELEVATE не задан: сборка с манифестом requireAdministrator ---
set "ACONN_ELEVATE="

echo === [1/3] Windows: aConnector (NSIS, requireAdministrator) ===
pushd app\src-tauri
cargo tauri build
if errorlevel 1 (popd & goto :fail)
popd
copy /b /y target\release\bundle\nsis\aConnector_*_x64-setup.exe dist\aConnectorSetup.exe >nul || goto :fail
echo OK: dist\aConnectorSetup.exe

echo === [2/3] Помощник ===
cargo build --release -p aconnector-helper
if errorlevel 1 goto :fail
copy /b /y target\release\aConnectorHelper.exe dist\aConnectorHelper.exe >nul || goto :fail
echo OK: dist\aConnectorHelper.exe

echo === [3/3] Android APK ===
if not defined ANDROID_HOME (echo Android SDK не найден — пропуск сборки APK & goto :done)
if not defined NDK_HOME (echo Android NDK не найден — пропуск сборки APK & goto :done)
if not defined JAVA_HOME (echo JDK не найден — пропуск сборки APK & goto :done)
pushd app\src-tauri
cargo tauri android build --apk
if errorlevel 1 (popd & goto :fail)
popd
copy /b /y app\src-tauri\gen\android\app\build\outputs\apk\universal\release\app-universal-release.apk dist\aConnector.apk >nul || goto :fail
echo OK: dist\aConnector.apk

:done
echo.
echo Сборка завершена. Файлы в dist\:
dir /b dist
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
echo ОШИБКА: сборка не удалась (см. вывод выше)
call :pause
endlocal & exit /b 1
