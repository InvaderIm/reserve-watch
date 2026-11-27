# reserve-watch

Наблюдатели автопереключения StormFinance на резервный сервер (Beads `stormpay-j2u`). RESERVE раз в минуту
спрашивает оба; каждый проверяет основной сервер в момент запроса из своей сети.

- `worker.js` — Cloudflare Worker `reserve-watch` (аккаунт владельца, `*.stormfin-watch.workers.dev`).
  `GET /vote` — проверяет основной сервер в момент запроса.
  `POST /fence` (`?dry_run=1` — без действия) — выключает основной сервер через API Contabo, только если Worker сам видит
  его мёртвым и адрес сервера в Contabo совпадает с `MAIN_IP`. Ключи Contabo — только секреты Worker.
  `POST /dns?to=reserve|main` (`?dry_run=1` — только проверка и чтение записей) — переводит A-записи `stormpay.online`,
  `www`, `api`, `tma` (Cloudflare DNS, TTL 60 с, без прокси) на нужный сервер. Куда указывает домен, тот сервер и основной.
  `to=reserve` (по умолчанию, ключ `FENCE_SECRET`) — только если MAIN выключен в Contabo и Worker сам видит его мёртвым.
  `to=main` (ключ `MAIN_SECRET`, им пользуется MAIN при возврате) — только если MAIN включён и жив; что запись на RESERVE
  остановлена, обеспечивает вызывающий. Токен Cloudflare `CF_DNS_TOKEN` и зона `CF_ZONE_ID` — только у Worker.
  Cron раз в 10 минут — включает MAIN в Contabo, если он выключен, а все A-записи указывают на RESERVE (аренда у RESERVE):
  без этого возврат на MAIN не начнётся. `POST /poweron` (ключ `FENCE_SECRET`) — только показать, что сделал бы cron.
  Выкладка — через API Cloudflare (multipart upload, `keep_bindings: ["secret_text"]`).
- `netlify/functions/vote.js` — функция Netlify (сайт `stormfin-reserve-watch`, сеть Amazon, `us-east-2`).
  `GET /.netlify/functions/vote` с секретом — та же проверка из другой сети. Переменные сайта: `VOTE_SECRET`, `MAIN_IP`.
  Выкладка — API Netlify (deploy с `functions: {vote: sha256(zip)}`, zip с `vote.js`). Защита сайта входом Netlify
  (`sso_login`) выключена, иначе функция недоступна снаружи.

Голос GitHub Actions убран 2026-11-27: запуски по расписанию не происходили.

Описание схемы — Obsidian, `01 Projects/RESERVE SERVER/`.
