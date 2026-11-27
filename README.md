# reserve-watch

Наблюдатели автопереключения StormFinance на резервный сервер (Beads `stormpay-j2u`). RESERVE раз в минуту
спрашивает оба; каждый проверяет основной сервер в момент запроса из своей сети.

- `worker.js` — Cloudflare Worker `reserve-watch` (аккаунт владельца, `*.stormfin-watch.workers.dev`).
  `GET /vote` — проверяет основной сервер в момент запроса.
  `POST /fence` (`?dry_run=1` — без действия) — выключает основной сервер через API Contabo, только если Worker сам видит
  его мёртвым и адрес сервера в Contabo совпадает с `MAIN_IP`. Ключи Contabo — только секреты Worker.
  `POST /dns` (`?dry_run=1` — только проверка и чтение записей) — переводит A-записи `stormpay.online`, `www`, `api`, `tma`
  на `RESERVE_IP` через API GoDaddy, только если MAIN выключен в Contabo и Worker сам видит его мёртвым.
  Ключ GoDaddy (на весь аккаунт) — только секрет Worker. Оба пути закрыты секретом `FENCE_SECRET`.
  Выкладка — через API Cloudflare (multipart upload, `keep_bindings: ["secret_text"]`).
- `netlify/functions/vote.js` — функция Netlify (сайт `stormfin-reserve-watch`, сеть Amazon, `us-east-2`).
  `GET /.netlify/functions/vote` с секретом — та же проверка из другой сети. Переменные сайта: `VOTE_SECRET`, `MAIN_IP`.
  Выкладка — API Netlify (deploy с `functions: {vote: sha256(zip)}`, zip с `vote.js`). Защита сайта входом Netlify
  (`sso_login`) выключена, иначе функция недоступна снаружи.

Голос GitHub Actions убран 2026-11-27: запуски по расписанию не происходили.

Описание схемы — Obsidian, `01 Projects/RESERVE SERVER/`.
