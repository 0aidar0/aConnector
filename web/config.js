// Базовый URL вашего Cloudflare Worker (см. cloudflare/ в репозитории),
// напр. https://aconn.ВАШ-АККАУНТ.workers.dev
// Пустая строка = не настроен: сигналинг через PeerJS, ICE — публичные STUN.
// Тот же адрес можно указать в Настройках («Сервер связи») — он имеет приоритет.
export const ICE_URL = '';    // для GET <url>/ice  (TURN-креды)
export const SIGNAL_URL = ''; // для wss <url>/signal (ws-релей сигналинга)
