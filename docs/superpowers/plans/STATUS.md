# Статус выпуска MVP v1.0.0 — краткий текущий срез

Здесь только текущее состояние. Прошлые срезы, журналы hosted-run и доказательства —
в истории файла: `git log -- docs/superpowers/plans/STATUS.md`. Покрытие строк ТЗ — в
[матрице трассируемости](../../testing/mvp-traceability-matrix.md).

## Текущий срез — 2026-11-30

### `main`

- Текущий `main` — `371a44162bc2e06e4bf367259975cd9e163ad2bf` после [#1741](https://github.com/egorribun/university_ecosystem/pull/1741)
  (пакет 3 облака: в логах ws-hub, gateway, presence, feature flags и резервного WebSocket нет IP,
  origin, текста ошибок и сырого user id). До него влиты [#1611](https://github.com/egorribun/university_ecosystem/pull/1611) (черновики
  #1601–#1610, R59 и R02; Core — 244 кейса), [#1734](https://github.com/egorribun/university_ecosystem/pull/1734) (пакет 2 облака, ключевые ссылки
  корреляции в логах) и [#1736](https://github.com/egorribun/university_ecosystem/pull/1736) (шифртекст reset-ссылок не остаётся в JetStream и DLQ).
  [Main-push CI 46334895898](https://github.com/egorribun/university_ecosystem/actions/runs/46334895898) — success. Полный [Core 46347293815](https://github.com/egorribun/university_ecosystem/actions/runs/46347293815)
  на этом SHA: 234 passed, 8 утверждённых skip, 2 flaky на desktop (`messenger-group-isolation` —
  ожидание ACK допуска в комнату; `story-viewer-memory` — на 6 слушателей меньше baseline); шесть кейсов
  AUD-154 — retry 0.
- Пара AUD-154 зачтена на `main` `b2d90a8bba63a70ccaade3211e7f50f6ac020bb8` после
  [#1733](https://github.com/egorribun/university_ecosystem/pull/1733) (повторная проба Web Push в том же окне 60 с); в эту базу входят #1728,
  #1727, #1724 и #1706.
- После `7e54feee` влиты:
  - [#1578](https://github.com/egorribun/university_ecosystem/pull/1578): Caddy с `libcrypto3`/`libssl3`
    `3.5.9-r1` (исключение из cooldown, [DEPENDENCY_COOLDOWN_EMERGENCY.md](../../DEPENDENCY_COOLDOWN_EMERGENCY.md),
    истекает 2026-11-30); ws-hub с исправлением GO-2026-6278 и подтверждением допуска в комнату (R23);
    пакетное чтение сводки статистики и fence кэша (кроме NATS KV); одна JOIN-выборка сессии и
    пользователя; email не попадает в события typing.
  - [#1592](https://github.com/egorribun/university_ecosystem/pull/1592): CSRF привязан к `jti` сессии,
    офлайн-очередь сбрасывается при выходе; поиск и фильтры News 44×44; синхронизация карты с URL
    начинается с первого жеста пользователя; StoryViewer на тёмной сцене; патчи Dependabot.
  - [#1596](https://github.com/egorribun/university_ecosystem/pull/1596): maplibre-gl 6.19.0 (ADR-049,
    292 KiB); live-тест порядка сообщений ждёт подтверждения допуска в комнату перед отправкой.
  - [#1598](https://github.com/egorribun/university_ecosystem/pull/1598),
    [#1600](https://github.com/egorribun/university_ecosystem/pull/1600) и
    [#1606](https://github.com/egorribun/university_ecosystem/pull/1606): проба Web Push ждёт 15 секунд
    после подписки и переподписывается до двух раз; закрытая HTTP-диагностика `topics-status`.
  - #1615: удаления в cleanup сценария тем тоже сообщают свой статус через `topics-status`.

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
| 3. Core и продукт | Сценарии и матрица готовы. Пара полных Core для AUD-154 зачтена (выше). Локальные проверки R23, R29, R40, R59, R67 и R83 прошли (см. ниже); приёмка на подписанном стенде не проведена. |
| 4. Визуал и performance | Пакет 96 PNG снят на `371a44162` (локальный HTML вне репозитория) и ждёт утверждения владельца; axe — 0 нарушений во всех ячейках. На `/news/<id>` и `/events/<id>` — React #418 (расхождение SSR и hydration), исправление — отдельный PR. Утверждён только Home12. |
| 5. Security, ledger, данные | Аудит 512/512. Restore DB/S3 повторён на стенде пакета экранов (ниже). Avatar в браузере через Caddy и S3 — `avatar-persistence` в полном Core 46347293815. |
| 6. Выпуск | Предварительные проверки собраны на `7e54feee`. Freeze и публикация v1.0.0 ожидаются. |

Бюджеты сборки на `1d5294bf` (#1615 меняет только live-тест): main JS 199,16 KiB raw, начальный JS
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
- OpenSSL 3.5.9-r1 в Caddy принят досрочно; fence статистики не поддерживает NATS KV (2026-11-24).
- Live Web Push: выдержка 15 с и до двух переподписок (2026-11-25); ожидания: нативное 120 с, проба 60 с (2026-11-26);
  непоказанная проба повторяется один раз через 25 с в том же окне 60 с (2026-11-29).
- Ожидание WebSocket-сообщения в `messenger-membership-revocation` — 60 с (2026-11-28). ACK допуска в
  `messenger-group-isolation` — 60 с; снимки `story-viewer-memory` ждут завершения API-запросов (2026-11-30).
  Service worker не обрывает чтения страницы при восстановлении той же сессии;
  исправление #1604 влито в #1706.

## Следующие шаги

1. Утвердить пакет 96 PNG (владелец) и исправить React #418 на детальных страницах новости и мероприятия.
2. Полный Core на `main` после правки ожиданий двух flaky (решение владельца 2026-11-30).
3. Приёмка строк этапа 3 на подписанном стенде.
4. Freeze кандидата, независимое review auth, сессий и данных, публикация v1.0.0.
