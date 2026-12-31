@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo === Настройка Cloudflare Worker для aConnector ===
echo.

where npx >nul 2>nul
if errorlevel 1 (
  echo [ОШИБКА] Node.js не найден. Установите Node LTS: https://nodejs.org
  pause & exit /b 1
)

echo [1/4] Вход в Cloudflare (откроется браузер)...
call npx wrangler login
if errorlevel 1 ( echo [ОШИБКА] wrangler login не удался & pause & exit /b 1 )

echo [2/4] Деплой воркера...
cd cloudflare
call npx wrangler deploy
if errorlevel 1 ( cd .. & echo [ОШИБКА] deploy не удался & pause & exit /b 1 )

echo.
echo [3/4] Секреты TURN. Их берут в Cloudflare Dashboard: Realtime -^> TURN Server -^> Create.
echo       Wrangler сам спросит значения — они нигде не сохраняются в репозитории.
call npx wrangler secret put TURN_KEY_ID
call npx wrangler secret put TURN_KEY_API_TOKEN
cd ..

echo.
echo [4/4] Готово!
echo Адрес вашего воркера: https://aconnector.^<ваш-аккаунт^>.workers.dev
echo (точный URL был в выводе deploy выше)
echo.
echo Вставьте его:
echo   - в web\config.js  (ICE_URL и SIGNAL_URL), либо
echo   - в приложении: Настройки -^> "Сервер связи (Cloudflare Worker)"
echo.
if "%ACONN_NONINTERACTIVE%"=="" pause
