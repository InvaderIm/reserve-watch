# reserve-watch

Наблюдатели автопереключения StormFinance на резервный сервер (Beads `stormpay-j2u`).

- `worker.js` — Cloudflare Worker `reserve-watch` (аккаунт владельца, `*.stormfin-watch.workers.dev`).
  `GET /vote` — проверяет основной сервер в момент запроса и отдаёт последний голос GitHub; `POST /gh-vote` — принимает голос GitHub.
  `POST /fence` (`?dry_run=1` — без действия) — выключает основной сервер через API Contabo, только если Worker сам видит
  его мёртвым и адрес сервера в Contabo совпадает с `MAIN_IP`. Ключи Contabo — только секреты Worker.
  Оба пути закрыты секретами. Выкладка — через API Cloudflare (multipart upload, привязки `VOTES` KV, `MAIN_IP`, `VOTE_SECRET`, `GH_SECRET`).
- `.github/workflows/vote.yml` — запасной голос раз в 5 минут. Секреты репозитория: `MAIN_IP`, `VOTE_URL`, `GH_VOTE_SECRET`.

Публичный репозиторий: у публичных репозиториев минуты Actions бесплатны. GitHub выключает расписание
после 60 дней без активности в репозитории — решатель на резервном сервере тревожит, если голос GitHub устарел.

Описание схемы — Obsidian, `01 Projects/RESERVE SERVER/`.
