@echo off
chcp 65001 >nul
setlocal
rem Копирует значения для секретов GitHub (подпись Android) по очереди в буфер обмена.
set "KS=%USERPROFILE%\.aconnector\release.jks"
set "KP=%USERPROFILE%\.aconnector\keystore.properties"
if not exist "%KS%" ( echo Не найден %KS% & goto :end )
if not exist "%KP%" ( echo Не найден %KP% & goto :end )
for /f "usebackq delims=" %%u in (`git remote get-url origin 2^>nul`) do set "ORIGIN=%%u"
set "ORIGIN=%ORIGIN:.git=%"
echo Откройте: %ORIGIN%/settings/secrets/actions
echo Для каждого секрета: New repository secret -^> имя -^> Ctrl+V в поле Secret -^> Add secret.
echo Если секрет уже есть - нажмите на него и Update.
echo.
call :copy ANDROID_KEYSTORE_BASE64 "[Convert]::ToBase64String([IO.File]::ReadAllBytes($env:KS))"
call :copy ANDROID_KEYSTORE_PASSWORD "(Get-Content $env:KP | ? { $_ -like 'storePassword=*' }) -replace '^storePassword=',''"
call :copy ANDROID_KEY_ALIAS "(Get-Content $env:KP | ? { $_ -like 'keyAlias=*' }) -replace '^keyAlias=',''"
call :copy ANDROID_KEY_PASSWORD "(Get-Content $env:KP | ? { $_ -like 'keyPassword=*' }) -replace '^keyPassword=',''"
powershell -NoProfile -Command "Set-Clipboard -Value ' '"
echo Готово. Буфер обмена очищен. Запустите publish.cmd или release.cmd.
goto :end

:copy
powershell -NoProfile -Command "Set-Clipboard -Value (%~2)"
echo [%1] скопирован в буфер. Вставьте его в GitHub и нажмите Enter...
pause >nul
exit /b

:end
pause