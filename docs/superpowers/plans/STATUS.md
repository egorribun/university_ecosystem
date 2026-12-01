# Статус выпуска MVP v1.0.0 — краткий текущий срез

Здесь только текущее состояние. Прошлые срезы, журналы hosted-run и доказательства —
в истории файла: `git log -- docs/superpowers/plans/STATUS.md`. Покрытие строк ТЗ — в
[матрице трассируемости](../../testing/mvp-traceability-matrix.md).

## Текущий срез — 2026-12-02

### `main`

- `main` = `e75a724fe`: влиты пакеты A, B и C этапа 3 вместе с #1765 — исправлениями поломок зависимостей 2026-12-01 (npm- и Python-advisory, пины Alpine в Caddy и frontend, часы доказательства baseline), обновлением detect-secrets runner и удалением адаптера micromatch. На PR head `0c6f36f83` прошли 78 обязательных пар контекстов и приложений и CodeQL. [#1766](https://github.com/egorribun/university_ecosystem/pull/1766) · [#1765](https://github.com/egorribun/university_ecosystem/pull/1765)
- `main` = `c62707d02`: влиты контрактные проверки регистрации и обратной связи auth (R01, R02, R05, R07) и детерминированный тест закрытия меню экспорта. На PR head `78204b79a` прошли 78 обязательных пар контекстов и приложений и CodeQL, push CI на `c62707d02` прошёл. [#1762](https://github.com/egorribun/university_ecosystem/pull/1762) · [Push CI 46502840598](https://github.com/egorribun/university_ecosystem/actions/runs/46502840598)
- На `c3f1520a20bee5a8861c0cbdc4e51a07c01a4db1` влиты 29 фронтенд-обновлений и root graceful-fs из #1742. На PR head `b5c5cda37` прошли 78 обязательных пар контекстов и приложений, CodeQL, PR Core и visual. Начальный JS занял 419,17 KiB gzip, MapLibre — 291,95 KiB gzip. [#1757](https://github.com/egorribun/university_ecosystem/pull/1757) · [Bundle report](https://github.com/egorribun/university_ecosystem/actions/runs/46442040735/artifacts/15393448741) · [Main-push CI 46455331241](https://github.com/egorribun/university_ecosystem/actions/runs/46455331241)
- На `eb3f7969` влиты документы с результатом Core. Канонический сборщик подтвердил 12 из 12 обязательных release-проверок на этом SHA. [#1756](https://github.com/egorribun/university_ecosystem/pull/1756) · [Push CI 46440976455](https://github.com/egorribun/university_ecosystem/actions/runs/46440976455)
- Полный Core ниже относится к `52bd1ee19193d11d8b60fb5007f07d8ff5888bcf`. [Коммит](https://github.com/egorribun/university_ecosystem/commit/52bd1ee19193d11d8b60fb5007f07d8ff5888bcf)
  - На `c07892d19` влиты правки ожиданий Core и замера памяти Stories. На `d21d17147` прошли Matrix, PR Core smoke и CodeQL. [#1745](https://github.com/egorribun/university_ecosystem/pull/1745) · [Matrix](https://github.com/egorribun/university_ecosystem/actions/runs/46369549413) · [PR Core](https://github.com/egorribun/university_ecosystem/actions/runs/46369549086) · [CodeQL](https://github.com/egorribun/university_ecosystem/actions/runs/46369549072)
  - На `4a8a07007` влита правка гидратации детальных страниц. На `b01ed1248` прошли Matrix, PR Core smoke и CodeQL. [#1753](https://github.com/egorribun/university_ecosystem/pull/1753) · [#1746](https://github.com/egorribun/university_ecosystem/pull/1746) · [Matrix](https://github.com/egorribun/university_ecosystem/actions/runs/46377469674) · [PR Core](https://github.com/egorribun/university_ecosystem/actions/runs/46377469504) · [CodeQL](https://github.com/egorribun/university_ecosystem/actions/runs/46377469584)
  - На `e2c6ceea5` влита локализация дат новостей. На `869ba0969` прошли Matrix, PR Core smoke и CodeQL. [#1754](https://github.com/egorribun/university_ecosystem/pull/1754) · [#1747](https://github.com/egorribun/university_ecosystem/pull/1747) · [Matrix](https://github.com/egorribun/university_ecosystem/actions/runs/46383063186) · [PR Core](https://github.com/egorribun/university_ecosystem/actions/runs/46383063047) · [CodeQL](https://github.com/egorribun/university_ecosystem/actions/runs/46383062955)
  - На `52bd1ee19` предел нумерации отчёта приведён к канонической коллекции из 244 тестов. На `bac339856` прошли 78 обязательных пар контекстов и приложений, CodeQL, PR Core smoke и visual. [#1755](https://github.com/egorribun/university_ecosystem/pull/1755) · [Matrix](https://github.com/egorribun/university_ecosystem/actions/runs/46403426505) · [PR Core](https://github.com/egorribun/university_ecosystem/actions/runs/46403426305) · [CodeQL](https://github.com/egorribun/university_ecosystem/actions/runs/46403426469)
- Push CI прошёл на `52bd1ee19` и на предыдущем `e2c6ceea5`. Канонический сборщик подтвердил происхождение и успех всех 12 обязательных release-проверок для `52bd1ee19`. [Push CI 46409152032](https://github.com/egorribun/university_ecosystem/actions/runs/46409152032) · [Push CI 46388024175](https://github.com/egorribun/university_ecosystem/actions/runs/46388024175)
- Плановый полный Core на `52bd1ee19` прошёл с 236 passed, 0 failed, 0 flaky и восемью подтверждёнными пропусками. Все шесть кейсов AUD-154 на desktop и mobile прошли с retry 0. Job attempt 1, 13:00:18–13:52:48 UTC. SHA-256 receipt `76504160d661d688f23ab6f4fff705cd89293b715854e9e5ebe9132628a4e8a9`. [Core 46424020034](https://github.com/egorribun/university_ecosystem/actions/runs/46424020034/job/141866238190) · [Receipt 15385651103](https://github.com/egorribun/university_ecosystem/actions/runs/46424020034/artifacts/15385651103)
- Полный Core на `e2c6ceea5` получил `failure` при `passed=236 skipped=8 exit_code=0`. Все шесть кейсов AUD-154 прошли с retry 0. Проверка учёта пропусков подтвердила пять и отклонила три (`overflow=false`). SHA-256 receipt `ca382948e396a5b080873b0a54838806562b05b2bef456edd44571f58a9e10d6`. [Core 46392846078](https://github.com/egorribun/university_ecosystem/actions/runs/46392846078/job/141759336634) · [Receipt 15368598539](https://github.com/egorribun/university_ecosystem/actions/runs/46392846078/artifacts/15368598539)
- На `371a44162` push CI прошёл. Полный Core дал 234 passed, 8 утверждённых skip и 2 flaky на desktop. Причинами были ожидание ACK допуска в комнату и число слушателей на 6 ниже baseline. Шесть кейсов AUD-154 прошли с retry 0. [Push CI 46334895898](https://github.com/egorribun/university_ecosystem/actions/runs/46334895898) · [Core 46347293815](https://github.com/egorribun/university_ecosystem/actions/runs/46347293815)
- #1742 закрыт. #1748, #1749 и #1769 закрыты: приняты в #1765. Следующий PR из `egorribun` принимает #1767 и #1768 (quic-go 0.66.0), часть #1752 и #1758 и проверенные облачные #1744, #1750, #1751, #1760, #1761, #1763 и #1764. Из #1752 отложены до выпуска setup-uv, codeql-action и TruffleHog; semantic-release 26 из #1758 требует Node 26.13. [#1742](https://github.com/egorribun/university_ecosystem/pull/1742) · [#1752](https://github.com/egorribun/university_ecosystem/pull/1752) · [#1758](https://github.com/egorribun/university_ecosystem/pull/1758)

### Полный Core на `main`

Пара зачтена: два последовательных green полных Core на неизменном `main` `b2d90a8bb`, старты
Core-job через 7268 с, в каждом 224 passed / 0 failed / 0 flaky, ровно 8 утверждённых skip и все
шесть кейсов AUD-154 с retry 0. Между ними других Core на `main` не было, в `main` ничего не вливалось.

| Core | Событие | Старт Core-job (UTC) | Receipt и SHA-256 |
| --- | --- | --- | --- |
| [46287267579](https://github.com/egorribun/university_ecosystem/actions/runs/46287267579/job/141422633985) | `workflow_dispatch` | 2026-11-29 17:02:31 | [15322057823](https://github.com/egorribun/university_ecosystem/actions/runs/46287267579/artifacts/15322057823) `5336b3e3f3391e33c7909c5c5f3a5262af4184bc53e006952c26144095101e10` |
| [46298706305](https://github.com/egorribun/university_ecosystem/actions/runs/46298706305/job/141458447863) | `workflow_dispatch` | 2026-11-29 19:03:39 | [15326428312](https://github.com/egorribun/university_ecosystem/actions/runs/46298706305/artifacts/15326428312) `0b01c96a64d620fb664a00fdf4453719fef6b59a78bc149e4e80d1123599475f` |

- Прежние серии на `8b92e516b`, `136da0f87`, `a02601d1b`, `a84d7dd1a`, `5ebbeeb19` и более ранних SHA срывались на
  flaky или единичном failed: provider readiness Web Push, map zoom, footer, 403 на cleanup в topics.
  Все шесть кейсов AUD-154 каждый раз проходили с retry 0. Подробности — в истории этого файла.

### DAST на тогдашнем `main` `4e9246c99`: AUD-381 закрыт (scoped)

- [Run 45056164123](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123):
  ZAP 0 high, 0 medium, 6 low, 18 informational, provenance привязан к `source_sha`.
  [Артефакт 14767843952](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123/artifacts/14767843952)
  `3501574ad371dd943148d0431f261a0ba55676f2843e2783b2105ea31be6d8be`. Nuclei прошёл с пустым отчётом.

## Аудит: текущий итог — 512/512

Формальный итог: **512/512 (100.0%) accepted or resolved, 0 open**, **0S / 0P / 0U / 0N**.
Границы решений: [Scoped AUD-154 acceptance — 2026-11-29](../../audits/AUDIT-2026-11-06-full-reassessment.md#scoped-aud-154-acceptance--2026-11-29) и
[Scoped AUD-381 acceptance — 2026-11-22](../../audits/AUDIT-2026-11-06-full-reassessment.md#scoped-aud-381-acceptance--2026-11-22).

Счёт поддерживается в шести файлах: `docs/audits/INDEX.md`, reassessment, reconciliation,
`AUDIT-2026-10.md`, этот файл и `docs/README.md`. `docs/audits/*` меняются только по hosted-доказательствам
на точном SHA.

The current policy-file inventory is **524 dispositions / 242 baseline identities / 27 Gitleaks fingerprints / 15 Semgrep rows**. This is inventory only, not evidence of a passing scan or required checks.

Открытых находок нет: [current complement](../../audits/AUDIT-2026-10-30-reconciliation.md#current-0-finding-reconciliation--2026-11-29).

## MVP-этапы (ссылка: [MVP_MASTER_PLAN.md](MVP_MASTER_PLAN.md))

| Этап | Статус |
| --- | --- |
| 1. Решение и документы | Выполнен. |
| 2. Q1 и Q4 в CI | Интегрированы. Каждый новый SHA требует свежих required-check results. |
| 3. Core и продукт | Полный Core на `52bd1ee19` и историческая пара AUD-154 прошли. Локальные проверки R23, R29, R40, R59, R67 и R83 прошли (см. ниже). Пакеты A, B и C ([#1766](https://github.com/egorribun/university_ecosystem/pull/1766)) добавили правки и тесты для строк R12, R13, R13b, R14, R15, R17, R18, R19b, R32, R33, R35, R39b, R43, R47, R48, R56, R58, R62, R78 и R88. Остаются приёмка строк матрицы на подписанном стенде и Core на финальном SHA кандидата. |
| 4. Визуал и performance | Ревью пакета 96 PNG нашло дефекты вёрстки и контраста (чипы при 390 px, сетка расписания при 1440 px, бейджи, профиль, вход, неопределённые цвета темы, «сегодня» вне часового пояса кампуса); исправления — в PR из `egorribun`. Итоговый пакет снимается на его финальном источнике и ждёт утверждения владельца. Пока утверждён Home12. |
| 5. Security, ledger, данные | Аудит 512/512. Restore DB/S3 повторён на стенде пакета экранов (ниже). Независимое review auth, сессий и данных (2026-12-02): 0 critical/high; два medium (ссылки сброса пароля после смены email/пароля, обход блокировки параллельными входами) и два low исправлены в PR из `egorribun`. |
| 6. Выпуск | Предварительные проверки на `7e54feee` нужно повторить на финальном RC. Приёмка кандидата, freeze и публикация v1.0.0 ожидаются. |

Бюджеты сборки на `1d5294bf` (перемеряются на финальном RC): main JS 199,16 KiB raw, начальный JS
417,25 KiB gzip, MapLibre 6.19.0 291,95 KiB gzip при отдельном потолке 292 KiB
([bundle report 15065466421](https://github.com/egorribun/university_ecosystem/actions/runs/45702452209/artifacts/15065466421)).

### Локальные проверки этапа 3 (2026-11-24)

Это изолированные локальные прогоны, а не приёмка на подписанном стенде. Детали — в матрице,
SHA-256 receipts — в версии этого файла на `7d7125330`.

| Строка | Подтверждено локально | Открыто |
| --- | --- | --- |
| R23 | Go-хаб с ACK допуска: 671 тест с race, Chromium r1255 на обоих хабах; полный путь Caddy/auth/NATS проходит в hosted Core | — |
| R29 | Матрица прав групп на ASGI и на реальном HTTP + PostgreSQL с RLS (`alembic upgrade head`) | Подписанный браузерный стенд |
| R40 | `/stats/summary` в пределах 5 SQL на PostgreSQL + Valkey, свежие данные после инвалидации | Заполненный браузерный сценарий — после MVP (решение 2026-11-29) |
| R59 | Drawer и быстрые нажатия 390×844, максимум кадра около 16,8 мс | Штатный сценарий на полном стенде |
| R67 | Production SSR 500 и восстановление в изолированном Chromium; hosted wrapper 5/5 в паре Core | Реальный 500 NewsDetail от backend — вне scoped-приёмки 2026-11-29 |
| R83 | Messenger smoke в Firefox r1572 и WebKit r2388 (mocked) | Hosted nightly, физический Safari |
| Avatar/S3 | S3 put/head/get/delete, ASGI avatar PNG → WebP в S3 | — (hosted Core 46347293815, `avatar-persistence`) |

### Restore DB/S3 (§7.3) на `371a44162`

Стенд тот же, что у пакета экранов (2026-11-30); pg_dump/pg_restore 17.11 взяты из его закреплённого образа PostgreSQL.
Snapshot снят под владельцем схемы: роль приложения не читает партиции `data_access_logs_*`. Restore в новые
`restore_*` и бакет: Alembic `202611200001`, 155 таблиц, 395 строк и 35 объектов совпали, 44 ссылки указывают на
целевой base, объекты через `S3Storage` совпали по SHA-256, источник не изменился. Manifest
`a3642aab9bc78b296372501d2106a412b3d4bb5f44d1cb511e0c237aec575134`, dump
`b7839c848424eb5812aaeb253752d034ae49035823c8e6fe4fb03f8badae738d`. Без RPO/RTO; teardown — 24 контейнера, 5 сетей, 7 томов.

## Решения владельца (действующие)

- AUD-381 — эфемерный Compose-стенд в CI (2026-11-12). AUD-484 — alerts 2995–3002 dismissed (2026-11-12).
- AUD-169, AUD-188, AUD-189, AUD-438, AUD-251 — kind + Calico как среда доказательств (2026-11-12).
- ZAP: 10106 исключено только для CI-стенда без TLS (2026-11-19). 10202/20012 — информационные для
  форм с `data-csrf="header"`, 10055-6 — принятый риск low, 10055-4 — исправление (2026-11-21). Любое
  другое исключение — только с согласия владельца.
- Демо-изображения хранятся в репозитории (2026-11-21).
- Dependabot принимается коммитом владельца; мажорные обновления разрешены (2026-11-22). Манифесты
  привязаны проекцией D1–D4 (ADR-047). maplibre-gl 6.19.0 принят (ADR-049 — 292 KiB, 2026-11-25).
  jsdom 31 принят. `@lhci/cli` держится на 0.15.1: 0.16 тянет `sentry` под FSL-1.1-Apache-2.0;
  Dependabot его игнорирует (2026-11-24).
- Мутационные линии вне объёма MVP (2026-11-13).
- Для frozen RC использовать smoke на X и release с Y после проверки ancestry и единственной
  разницы `quality/frozen-rc.json`.
- Для R83 обязательны mocked-сценарии Messenger в desktop Firefox и WebKit. Физический Safari проверяется
  отдельно. PR Owned Live остаётся advisory, Chromatic выключен.
- Независимое review auth, сессий и данных — на финальном кандидате до freeze. Шифртекст
  reset-ссылок в JetStream и DLQ убран в #1736 (решение 2026-11-29 заменило принятие риска).
- Email участников чата скрыт; блокировка входа по email принята для MVP (ADR-056); CSRF привязывается
  к сессии (2026-11-23).
- OpenSSL 3.5.9-r1 в Caddy принят досрочно; исключение из cooldown истекло 2026-11-30 в 20:51 UTC. Fence
  статистики не поддерживает NATS KV (2026-11-24).
- #1748 и #1749: одно изолированное разрешение по официальному PyPI без сборок; запись 213 перепривязана к
  charset-normalizer 3.5.3 с прежними категорией и сроком. Пакет 96 PNG переснимается на почти финальном
  источнике (2026-11-30).
- Досрочно приняты: cross-spawn 7.1.2 (до 2026-12-06 03:57 UTC), OpenSSL 3.5.10-r0 и apk-tools 3.0.11-r0 в Caddy
  (до 2026-12-08), semver 3.1.3 (до 2026-12-03 09:59 UTC). Запись 483 перепривязана к доказательству baseline
  с часами ревизии 202607020001 на моменте baseline (2026-12-01).
- OpenSSL 3.5.10-r0 досрочно принят и в runtime frontend (до 2026-12-08 15:27 UTC). Из #1752 отложены до
  выпуска setup-uv, codeql-action и TruffleHog; cargo-deny-action 2.1.3 принят с явным `unmaintained = "all"`;
  webtransport-go 0.14.0 — после 2026-12-06 08:39 UTC. Смена роли на admin и обратно через API отклоняется:
  admin-права SpiceDB выдаёт оператор (ADR-008, 2026-12-02).
- Live Web Push: выдержка 15 с и до двух переподписок (2026-11-25); ожидания: нативное 120 с, проба 60 с (2026-11-26);
  непоказанная проба повторяется один раз через 25 с в том же окне 60 с (2026-11-29).
- Ожидание WebSocket-сообщения в `messenger-membership-revocation` — 60 с (2026-11-28). ACK допуска в
  `messenger-group-isolation` — 60 с; снимки `story-viewer-memory` ждут завершения API-запросов (2026-11-30).
  Service worker не обрывает чтения страницы при восстановлении той же сессии;
  исправление #1604 влито в #1706.

## Следующие шаги

1. Влить PR из `egorribun` (этап 4, review-исправления auth, приватность логов WebSocket, Dependabot) и закрыть поглощённые PR.
2. Снять итоговый пакет 96 PNG на финальном источнике; после утверждения владельцем подготовить `approval.json` и Linux-эталоны.
3. Закрыть досрочные исключения по границам: semver 2026-12-03, cross-spawn 2026-12-06, Caddy и frontend OpenSSL/apk-tools 2026-12-08; принять webtransport-go 0.14.0 после 2026-12-06.
4. Доказательства на финальном `main`: push CI, полный Core, focused и nightly, приёмка строк этапа 3 на подписанном стенде. Затем freeze, публикация образов и v1.0.0 — по решениям владельца.
