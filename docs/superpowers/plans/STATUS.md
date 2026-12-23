# Статус выпуска MVP — краткий текущий срез

Здесь только текущее состояние. Прошлые срезы, журналы hosted-run и доказательства —
в истории файла: `git log -- docs/superpowers/plans/STATUS.md`. Покрытие строк ТЗ — в
[матрице трассируемости](../../testing/mvp-traceability-matrix.md).

## Текущий срез — 2026-12-19: v1.0.1 выпущен (v1.0.0 — 2026-12-18)

### Выпуск v1.0.1

- Релиз: тег `v1.0.1` на `a91c9e1e95519b488a0e40dded8de6c57590f4c0` (Y, `main` после [#1843](https://github.com/egorribun/university_ecosystem/pull/1843)), шесть образов GHCR с проверенными attestation (`gh attestation verify`: подписант `reusable-build-and-sign.yml`, source ref `refs/heads/main`, source digest Y), [release notes](../../releases/v1.0.1.md). Образы: [build run 50439747017](https://github.com/egorribun/university_ecosystem/actions/runs/50439747017) (attempt 1; первый запуск [50432687760](https://github.com/egorribun/university_ecosystem/actions/runs/50432687760) упал: не было артефакта evidence attempt 2), SHA-256 `release-image-manifest.json` `8fcaa7f7d5cd92f88e80ba75d5563f4e6fc09eed0680fe9958c88f7bfd5a3f32`, digest — в [release notes](../../releases/v1.0.1.md#образы). Тег и страницу GitHub Release создал [release run 50444316066](https://github.com/egorribun/university_ecosystem/actions/runs/50444316066), страница опубликована 2026-12-19 в 04:38:54 UTC с активами `release-image-manifest.json` и `.sha256`.
- Кандидат X `7669d1f78f5fd6100b8ec6f1435fcd2c6b3f835d` — `main` после [#1837](https://github.com/egorribun/university_ecosystem/pull/1837). Полный Core на X: [50406829560](https://github.com/egorribun/university_ecosystem/actions/runs/50406829560), 268 passed, 8 skip, 0 failed. Freeze [#1843](https://github.com/egorribun/university_ecosystem/pull/1843) меняет ровно два файла: `quality/frozen-rc.json` (`source_sha` = X) и запись 525 (`sha1(source_sha)` `ffba4b4b4095de9ebd643ab9980221adae94a775`; 525 при лимите 525). На Y: push CI [50416782730](https://github.com/egorribun/university_ecosystem/actions/runs/50416782730): attempt 1 — одно падение, Windows-only `test_launcher_prepare_only_writes_live_configuration_under_owned_state_root` (таймаут 40 с pwsh-лаунчера на hosted runner; то же задание прошло на X и на v1.0.0), один перезапуск по правилу владельца, attempt 2 зелёный; attempt 3 перезапустил только «Coverage & Quality Policy Gate» ради артефакта `quality-evidence-<Y>-attempt-3`. Live-приёмка [50416808561](https://github.com/egorribun/university_ecosystem/actions/runs/50416808561): Core на Y и frozen-RC smoke на X — по 268 passed, 8 skip, 0 failed.
- Содержание — исправления без новых функций: сессии и приватность, 429 на фоновом запросе, передача группы вступившему первым (миграция `202612140001`), Helm `MVP_TENANT_ID`, зависимости и CI. Владельцу: для production-деплоя Helm в GitHub Environment production нужна переменная `MVP_TENANT_ID` (UUID существующей организации); без неё деплой останавливается до вызова `helm`.

### Выпуск v1.0.0

- Релиз: тег `v1.0.0` на `48c0365f0c6073c843700e55d400c5fc3395e90f` (Y, merge [#1836](https://github.com/egorribun/university_ecosystem/pull/1836)), шесть подписанных образов GHCR, развёртывания нет (решение владельца 2026-12-05). Образы: [build run 50284151908](https://github.com/egorribun/university_ecosystem/actions/runs/50284151908) (attempt 1), SHA-256 `release-image-manifest.json` `f22011e255f2329ed0e6c6906975a423743a63f3ecd5542055b3f32301b95c02`, digest — в [release notes](../../releases/v1.0.0.md#образы). Тег поставил [release run 50288777423](https://github.com/egorribun/university_ecosystem/actions/runs/50288777423) 2026-12-18 в 11:48 UTC; его публикация страницы GitHub упала (`body is too long (maximum is 125000 characters)`: список изменений по 9866 коммитам), и по решению владельца страница Release создана вручную (`gh release create --verify-tag`, 11:59 UTC) с коротким описанием и теми же двумя активами манифеста.
- Кандидат X `2c505dd4ed588263e6b39ef083d34d98c86304ed` — `main` после [#1835](https://github.com/egorribun/university_ecosystem/pull/1835), `quality/frozen-rc.json` на нём `null`. Push CI [50198537962](https://github.com/egorribun/university_ecosystem/actions/runs/50198537962) success. Полный Core на X: [50198581243](https://github.com/egorribun/university_ecosystem/actions/runs/50198581243/job/154822014048), 268 passed, 8 утверждённых skip, 0 failed, 0 flaky, [receipt 17187314528](https://github.com/egorribun/university_ecosystem/actions/runs/50198581243/artifacts/17187314528). Статус прогона целиком — failure: задание проверки frozen-RC падает по замыслу, пока манифест `null`. Freeze: [#1836](https://github.com/egorribun/university_ecosystem/pull/1836) меняет ровно два файла — `quality/frozen-rc.json` (`source_sha` = X) и запись 524 в `quality/security-false-positive-dispositions.json` (`public_integrity_digest`, срок 2027-01-10; 525 записей при лимите 525); X — предок Y.
- На Y: push CI [50212955245](https://github.com/egorribun/university_ecosystem/actions/runs/50212955245), все 12 обязательных release-проверок success с первой попытки (CI Success и Trusted Codecov Upload — CI 50212955245; Gitleaks scan — [50212955163](https://github.com/egorribun/university_ecosystem/actions/runs/50212955163); Analyze ×5 — CodeQL [50212955190](https://github.com/egorribun/university_ecosystem/actions/runs/50212955190); Cargo Deny Scan — [50212955169](https://github.com/egorribun/university_ecosystem/actions/runs/50212955169); Checkov Scan — [50212955173](https://github.com/egorribun/university_ecosystem/actions/runs/50212955173); Zizmor Actions Scan — [50212955186](https://github.com/egorribun/university_ecosystem/actions/runs/50212955186); Vulnerability gate — SBOM [50212955278](https://github.com/egorribun/university_ecosystem/actions/runs/50212955278)); OpenSSF Scorecard [50212955201](https://github.com/egorribun/university_ecosystem/actions/runs/50212955201) success. Live-приёмка [50212999232](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232): Core на Y ([задание 154861844491](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232/job/154861844491), [receipt 17193234455](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232/artifacts/17193234455)) и frozen-RC smoke на X ([задание 154862681668](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232/job/154862681668), [receipt 17193828100](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232/artifacts/17193828100)) — по 268 passed, 8 skip, 0 flaky. Плановый Core на Y [50263986845](https://github.com/egorribun/university_ecosystem/actions/runs/50263986845): 268 passed, 8 skip. Три полных live-прогона на неизменном source (Core на X и на Y, smoke на X) прошли с первой попытки. Бюджеты сборки на Y ([Bundle Analysis 154864964814](https://github.com/egorribun/university_ecosystem/actions/runs/50212955245/job/154864964814)): main JS 217,55 KiB raw (предел 500), начальный JS 418,48 KiB gzip (предел 420), MapLibre 6.19.0 291,8 KiB gzip при отдельном потолке 292 KiB.
- Три кандидата сняты до тега, образов и тега для них нет ([подробности](../../releases/v1.0.0.md#снятые-кандидаты)): X `0f9ee5cc4`/Y `3a94fcd35` — flaky `push-delivery` и `navbar-layout-stability` (revert в [#1829](https://github.com/egorribun/university_ecosystem/pull/1829)); X′ `46ba7fae2`/Y′ `750b0f7be` — frozen-RC smoke не прошёл (стенд Caddy, mobile-спеки карты; исправления и revert в [#1831](https://github.com/egorribun/university_ecosystem/pull/1831)); X″ `9c62d54b8`/Y″ `2ba25f273` — flaky в Core и smoke, затем Alpine убрал BusyBox `r33`/`r34` ([#1834](https://github.com/egorribun/university_ecosystem/pull/1834) принял `r34`/`r35`, [#1835](https://github.com/egorribun/university_ecosystem/pull/1835) отменил freeze).

### Что вошло в `main` после интеграции `9f7b9e4e6`

- [#1800](https://github.com/egorribun/university_ecosystem/pull/1800) (`2b5294f3b`): docs PR X — лимит 525 для идентичности кандидата и freeze из двух файлов ([ADR-047](../../adr/ADR-047-risk-based-quality-policy.md#frozen-rc-commit-identity-and-the-525-record-cap-owner-approved-2026-12-03)); [#1801](https://github.com/egorribun/university_ecosystem/pull/1801): live-спеки ждут ответы ленты.
- [#1820](https://github.com/egorribun/university_ecosystem/pull/1820) (`af33be6a5`): исправления предрелизного аудита 2026-12-13 — production Compose и Go-сервисы в production-режиме с внутренним TLS ([ADR-058](../../adr/ADR-058-production-internal-tls.md)), ограничения длины текстовых колонок и CHECK в БД (миграция `202612130001`), усиление ввода и стартовых проверок JWT, завершение смены email, UI кодов восстановления MFA, стирание офлайн-данных аккаунта при выходе и смене аккаунта, часовой пояс quiet hours; привязки перепривязаны один к одному, инвентарь 524/242/27/15 не изменился.
- [#1824](https://github.com/egorribun/university_ecosystem/pull/1824) (`0f9ee5cc4`): регрессии полного Core после #1820 и флейки, доведённые до причины (расписание уведомлений `news-responsive-matrix`, первая картинка мероприятий); [#1829](https://github.com/egorribun/university_ecosystem/pull/1829), [#1831](https://github.com/egorribun/university_ecosystem/pull/1831), [#1833](https://github.com/egorribun/university_ecosystem/pull/1833)–[#1836](https://github.com/egorribun/university_ecosystem/pull/1836): исправления нестабильных спек, сравнение монтирований Caddy без учёта порядка, BusyBox `r34`/`r35`, `semver`, три снятых freeze и итоговый freeze (выше).
- Ранее: редизайн ADR-057 ([#1783](https://github.com/egorribun/university_ecosystem/pull/1783)), исправления аудита MVP ([#1785](https://github.com/egorribun/university_ecosystem/pull/1785)), `orjson` заменён стандартным `json`, все Go-тулчейны на 1.27.5, Caddy `apk-tools 3.0.12-r0` и исключение `go-jose` ([#1799](https://github.com/egorribun/university_ecosystem/pull/1799)); production работает по времени Europe/Moscow ([ADR-047](../../adr/ADR-047-risk-based-quality-policy.md#campus-timezone-chart-source-projection-owner-approved-2026-12-03)); PDF и письма используют Onest.
- DOMPurify 3.5.0 закрывает GHSA-qm7q-q8h9-jg8q (moderate) и GHSA-hrxw-jjj6-2g2j (high), из-за которых обязательные проверки Node.js Dependency Audit и Review Dependencies падали на PR #1782: override поднят до `>=3.4.18`, затем до `>=3.5.0`, в lock каждый раз изменены только версия, tarball и integrity записи `node_modules/dompurify`; 3.5.1 моложе семидневного минимального возраста релиза и не выбрана. Проекционные компаньоны SafeHtml и записи 451 и 494 перепривязаны один к одному только по identity, как требует решение D3; владелец одобрил обе перепривязки 2026-12-04 ([3.4.18](../../adr/ADR-047-risk-based-quality-policy.md#dompurify-3418-security-floor-projection-rebind-owner-approved-2026-12-04), [3.5.0](../../adr/ADR-047-risk-based-quality-policy.md#dompurify-350-security-floor-projection-rebind-owner-approved-2026-12-04)). minimatch 11.0.10 закрывает GHSA-3924-r96c-gp9w (low), из-за которого Node.js Dependency Audit падал с 2026-12-04; исключение созрело и закрыто 2026-12-08 ([runbook](../../DEPENDENCY_COOLDOWN_EMERGENCY.md#exact-minimatch-security-exception-2026-12-05)). serde_json 1.0.157 закрывает RUSTSEC-2026-0649, RUSTSEC-2026-0650 и RUSTSEC-2026-0659 во всех трёх Rust lockfile (`frontend/rust-crypto`, `frontend/wasm-sanitizer` и `native/rust_ext` по расширению владельца от 2026-12-08); временный allowlist в `native/rust_ext/deny.toml` и `security/audit-allowlist.yaml` снят; исключение созрело и закрыто 2026-12-14 (окно до `03:08 UTC`) ([runbook](../../DEPENDENCY_COOLDOWN_EMERGENCY.md#exact-serde_json-security-exception-2026-12-07), [ADR-047](../../adr/ADR-047-risk-based-quality-policy.md)). semver 6.3.2 и 7.8.6 закрывают GHSA-rfgr-cjwv-66j6 (moderate), из-за которого Node.js Dependency Audit падал на PR #1831: релизы от 2026-11-02 давно созрели, исключение не требуется; в lock семнадцать вложенных dev-копий 6.3.1 переведены на 6.3.2, вложенная 7.8.4 у `@hey-api/shared` заменена точечным override на 7.8.6; проекционные компаньоны SafeHtml и записи 451 и 494 не менялись ([runbook](../../DEPENDENCY_COOLDOWN_EMERGENCY.md#routine-npm-semver-repair-no-exception-2026-12-17)).

### Пара полных Core для AUD-154 на `main` `b2d90a8bb`

Пара зачтена: два последовательных green полных Core на неизменном `main` `b2d90a8bb`, старты
Core-job через 7268 с, в каждом 224 passed / 0 failed / 0 flaky, ровно 8 утверждённых skip и все
шесть кейсов live-приёмки с retry 0. Между ними других Core на `main` не было, в `main` ничего не вливалось.

| Core | Событие | Старт Core-job (UTC) | Receipt и SHA-256 |
| --- | --- | --- | --- |
| [46287267579](https://github.com/egorribun/university_ecosystem/actions/runs/46287267579/job/141422633985) | `workflow_dispatch` | 2026-11-29 17:02:31 | [15322057823](https://github.com/egorribun/university_ecosystem/actions/runs/46287267579/artifacts/15322057823) `5336b3e3f3391e33c7909c5c5f3a5262af4184bc53e006952c26144095101e10` |
| [46298706305](https://github.com/egorribun/university_ecosystem/actions/runs/46298706305/job/141458447863) | `workflow_dispatch` | 2026-11-29 19:03:39 | [15326428312](https://github.com/egorribun/university_ecosystem/actions/runs/46298706305/artifacts/15326428312) `0b01c96a64d620fb664a00fdf4453719fef6b59a78bc149e4e80d1123599475f` |

### DAST на тогдашнем `main` `4e9246c99`: закрыт (scoped)

- [Run 45056164123](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123):
  ZAP 0 high, 0 medium, 6 low, 18 informational, provenance привязан к `source_sha`.
  [Артефакт 14767843952](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123/artifacts/14767843952)
  `3501574ad371dd943148d0431f261a0ba55676f2843e2783b2105ea31be6d8be`. Nuclei прошёл с пустым отчётом.

## Аудит: текущий итог — 512/512

Формальный итог: **512/512 (100.0%) accepted or resolved, 0 open**, **0S / 0P / 0U / 0N**.
Границы решений: [Scoped live E2E acceptance — 2026-11-29](../../audits/AUDIT-2026-11-06-full-reassessment.md#scoped-aud-154-acceptance--2026-11-29) и
[Scoped DAST acceptance — 2026-11-22](../../audits/AUDIT-2026-11-06-full-reassessment.md#scoped-aud-381-acceptance--2026-11-22).

Счёт поддерживается в шести файлах: `docs/audits/INDEX.md`, reassessment, reconciliation,
`AUDIT-2026-10.md`, этот файл и `docs/README.md`. `docs/audits/*` меняются только по hosted-доказательствам
на точном SHA.

The current policy-file inventory is **524 dispositions / 242 baseline identities / 27 Gitleaks fingerprints / 15 Semgrep rows**. This is inventory only, not evidence of a passing scan or required checks.

Открытых находок нет: [current complement](../../audits/AUDIT-2026-10-30-reconciliation.md#current-0-finding-reconciliation--2026-11-29).

## MVP-этапы (ссылка: [MVP_MASTER_PLAN.md](MVP_MASTER_PLAN.md))

| Этап | Статус |
| --- | --- |
| 1. Решение и документы | Выполнен. |
| 2. Q1 и Q4 в CI | Интегрированы; на Y 12/12 обязательных release-проверок success. Каждый новый SHA требует свежих required-check results. |
| 3. Core и продукт | Матрица — 66 FULL, 29 PARTIAL, 1 NONE (`map-first-load`), 2 n/a. Live-коллекция — 276 тестов в 72 файлах (включая `auth-logout.live.spec.ts` для выхода из меню аккаунта). Полный Core на X `2c505dd4e` и на Y `48c0365f0` и frozen-RC smoke на X: по 268 passed, 8 утверждённых skip, 0 flaky (выше); для v1.0.1 — Core на X `7669d1f78` и на Y `a91c9e1e9` и smoke на X: по 268 passed, 8 skip, 0 failed. Исторически: пара Core на `b2d90a8bb` (AUD-154, ниже). Пакеты A, B и C ([#1766](https://github.com/egorribun/university_ecosystem/pull/1766)) и группа E (11 строк) автоматизированы и входят в hosted Core. Локальные проверки шести строк матрицы — ниже. Остаётся приёмка строк матрицы на подписанном стенде. |
| 4. Визуал и performance | Пакет 96 PNG редизайна ADR-057 снят на `b08abf0e8` (0 axe/hydration/HTTP ошибок, UI неизменен до `072d240f4`) и утверждён владельцем 2026-12-09 (`frontend/visual-baselines/live/package-1-adr057/approval.json`); Linux-эталоны `visual.spec.ts` обновлены в контейнере `playwright:v1.65.1-noble`. |
| 5. Security, ledger, данные | Аудит 512/512. Restore DB/S3 повторён на стенде пакета экранов (ниже). Независимое review auth, сессий и данных (2026-12-02): 0 critical/high; два medium (ссылки сброса пароля после смены email/пароля, обход блокировки параллельными входами) и два low исправлены и влиты в #1770. Сброс пароля администратора через CLI гасит ссылки сброса (интеграция). Предрелизный аудит 2026-12-13: исправления всех его находок влиты в [#1820](https://github.com/egorribun/university_ecosystem/pull/1820). |
| 6. Выпуск | v1.0.0 выпущен 2026-12-18: freeze [#1836](https://github.com/egorribun/university_ecosystem/pull/1836) → Y `48c0365f0`, frozen-RC smoke на X, Core и push CI на Y, шесть образов GHCR, тег `v1.0.0` и страница GitHub Release, созданная вручную (подробно выше; развёртывания нет, решение владельца 2026-12-05). v1.0.1 выпущен 2026-12-19: X `7669d1f78`, freeze [#1843](https://github.com/egorribun/university_ecosystem/pull/1843) → Y `a91c9e1e9`, Core на X и на Y, frozen-RC smoke на X, шесть образов GHCR, тег `v1.0.1` (подробно выше). |

### Локальные проверки этапа 3 (2026-11-24)

Это изолированные локальные прогоны, а не приёмка на подписанном стенде. Детали — в матрице,
SHA-256 receipts — в версии этого файла на `7d7125330`.

| Строка | Подтверждено локально | Открыто |
| --- | --- | --- |
| `messenger-group-reconnect` | Go-хаб с ACK допуска: 671 тест с race, Chromium r1255 на обоих хабах; полный путь Caddy/auth/NATS проходит в hosted Core | — |
| `group-membership-authorization` | Матрица прав групп на ASGI и на реальном HTTP + PostgreSQL с RLS (`alembic upgrade head`) | Подписанный браузерный стенд |
| `activity-populated` | `/stats/summary` в пределах 5 SQL на PostgreSQL + Valkey, свежие данные после инвалидации | Заполненный браузерный сценарий — после MVP (решение 2026-11-29) |
| `fast-taps` | Drawer и быстрые нажатия 390×844, максимум кадра около 16,8 мс | Штатный сценарий на полном стенде |
| `ssr-500` | Production SSR 500 и восстановление в изолированном Chromium; hosted wrapper 5/5 в паре Core | Реальный 500 NewsDetail от backend — вне scoped-приёмки 2026-11-29 |
| `mocked-firefox-webkit` | Messenger smoke в Firefox r1572 и WebKit r2388 (mocked) | Hosted nightly, физический Safari |
| Avatar/S3 | S3 put/head/get/delete, ASGI avatar PNG → WebP в S3 | — (hosted Core 46347293815, `avatar-persistence`) |

### Restore DB/S3 (§7.3) на `371a44162`

Стенд тот же, что у пакета экранов (2026-11-30); pg_dump/pg_restore 17.11 взяты из его закреплённого образа PostgreSQL.
Snapshot снят под владельцем схемы: роль приложения не читает партиции `data_access_logs_*`. Restore в новые
`restore_*` и бакет: Alembic `202611200001`, 155 таблиц, 395 строк и 35 объектов совпали, 44 ссылки указывают на
целевой base, объекты через `S3Storage` совпали по SHA-256, источник не изменился. Manifest
`a3642aab9bc78b296372501d2106a412b3d4bb5f44d1cb511e0c237aec575134`, dump
`b7839c848424eb5812aaeb253752d034ae49035823c8e6fe4fb03f8badae738d`. Без RPO/RTO; teardown — 24 контейнера, 5 сетей, 7 томов.

## Решения владельца (действующие)

- DAST — эфемерный Compose-стенд в CI; alerts 2995–3002 — dismissed (2026-11-12).
- Kubernetes-находки (file-processor, публичный egress, метрики ws-hub, RBAC SPIRE) — kind + Calico как среда доказательств (2026-11-12).
- ZAP: 10106 исключено только для CI-стенда без TLS (2026-11-19). 10202/20012 — информационные для
  форм с `data-csrf="header"`, 10055-6 — принятый риск low, 10055-4 — исправление (2026-11-21). Любое
  другое исключение — только с согласия владельца.
- Демо-изображения хранятся в репозитории (2026-11-21).
- Dependabot принимается коммитом владельца; мажорные обновления разрешены (2026-11-22). Манифесты
  привязаны проекцией D1–D4 (ADR-047). maplibre-gl держится на 6.19.0 (ADR-049 — 292 KiB; 6.20.0 весит 295,07 KiB).
  jsdom 31 принят. `@lhci/cli` держится на 0.15.1 (FSL-1.1 в 0.16); корневой `semantic-release` держится на 25.0.9
  (26.0.1 требует Node ≥ 26.13 против закреплённой 24.21.0). Dependabot игнорирует `@lhci/cli` (2026-11-24).
- Мутационные линии вне объёма MVP (2026-11-13).
- Для frozen RC использовать smoke на X и release с Y после проверки ancestry и разницы ровно из
  `quality/frozen-rc.json` и одной записи 525-го слота в `quality/security-false-positive-dispositions.json`
  (лимит 525 только для идентичности коммита X, ADR-047, 2026-12-03). Снятый до тега кандидат откатывается
  точным revert freeze-коммита; flaky в release-прогоне засчитывается как падение (2026-12-15).
- Freeze, образы GHCR и тег — по предварительному одобрению владельца (2026-12-14) при условиях: freeze после полного Core на X без
  перезапусков, образы после зелёных Core и frozen-RC smoke на Y и проверенных подписей, тег сразу после образов; любой новый flaky
  уходит владельцу с доказательствами. Страница Release v1.0.0 создана вручную из-за лимита GitHub на длину описания (2026-12-18).
- Для строки `mocked-firefox-webkit` обязательны mocked-сценарии Messenger в desktop Firefox и WebKit. Физический Safari проверяется
  отдельно. PR Owned Live остаётся advisory, Chromatic выключен.
- Независимое review auth, сессий и данных — на финальном кандидате до freeze. Шифртекст
  reset-ссылок в JetStream и DLQ убран в #1736 (решение 2026-11-29 заменило принятие риска).
- Email участников чата скрыт; блокировка входа по email принята для MVP (ADR-056); CSRF привязывается
  к сессии (2026-11-23).
- Fence статистики не поддерживает NATS KV (2026-11-24).
- #1748 и #1749: одно изолированное разрешение по официальному PyPI без сборок; запись 213 перепривязана к
  charset-normalizer 3.5.3 с прежними категорией и сроком. Пакет 96 PNG переснимается на почти финальном
  источнике (2026-11-30).
- Досрочные исключения: `ammonia 4.2.7` в WASM sanitizer до `2026-12-30 04:16 UTC` (RUSTSEC-2026-0716; приложение не было затронуто; пакет `pkg/` пересобирается hosted-сборкой следующим коммитом, [runbook](../../DEPENDENCY_COOLDOWN_EMERGENCY.md#exact-ammonia-security-exception-2026-12-23)); Caddy `libapk`/`apk-tools 3.0.13-r0` до `2026-12-25 14:01 UTC` — замена `3.0.12-r0`, убранной Alpine из индекса 2026-12-18 (сборка образа Caddy падала, `CVE` нет); BusyBox `1.37.0-r34` (Caddy) и `1.37.0-r35` (frontend runtime) до `2026-12-24 16:23 UTC` — замена `r33`/`r34`, убранных Alpine из индекса 2026-12-17 (`CVE-2025-60876`, `CVE-2026-124747`, `CVE-2026-38755`; 2026-12-16 так же заменены `r31`/`r32`);
  исключение `go-jose` в Caddy (с GHSA-6mp9-8xrw-74r4) до 2027-03-15 (добавлено 2026-12-11; продлено 2026-12-06, GHSA-6mp9-8xrw-74r4 — 2026-12-22).
  Закрыты по истечении окна: 2026-12-08 — Caddy `OpenSSL 3.5.10-r0`/`apk-tools 3.0.11-r0`, frontend `OpenSSL 3.5.10-r0`,
  BusyBox `1.37.0-r31`/`r32`, `minimatch 11.0.10`; 2026-12-14 — `serde_json 1.0.157` в трёх Rust lockfile;
  2026-12-15 — Go `1.27.5` (все тулчейны и сборщики), `x/net v0.64.0` и `x/crypto v0.60.0` (последний срок `21:49 UTC`); 2026-12-18 — Caddy `apk-tools 3.0.12-r0` (окно истекло `07:04 UTC`; в тот же день Alpine убрал эту ревизию, пины перенесены на `3.0.13-r0`, [runbook](../../DEPENDENCY_COOLDOWN_EMERGENCY.md#exact-alpine-apk-tools-replacement-exception-2026-12-11)). Запись 483 перепривязана к baseline (2026-12-01).
- Созревшие обновления Dependabot (`#1786` 31 пакет frontend, `#1787` 6/10 Actions, `#1788`–`#1790` Go с удержанием `go-spiffe v2.9.0`/`go-jose v4.1.7`) интегрированы 2026-12-08; из #1752 отложены
  `codeql-action` и `TruffleHog`; `cargo-deny-action 2.1.4` принят с явным `unmaintained = "all"`;
  `webtransport-go 0.14.0` принят в ws-hub после 2026-12-06 08:39 UTC. Смена роли на admin и обратно через API отклоняется:
  admin-права SpiceDB выдаёт оператор (ADR-008, 2026-12-02).
- Live Web Push: выдержка 15 с и до двух переподписок (2026-11-25); ожидания: нативное 120 с, проба 60 с (2026-11-26);
  непоказанная проба повторяется один раз через 25 с в том же окне 60 с (2026-11-29).
- Ожидание WebSocket-сообщения в `messenger-membership-revocation` — 60 с (2026-11-28). ACK допуска в
  `messenger-group-isolation` — 60 с; снимки `story-viewer-memory` ждут завершения API-запросов (2026-11-30).
  Service worker не обрывает чтения страницы при восстановлении той же сессии;
  исправление #1604 влито в #1706.
- Плоский минималистичный редизайн до v1.0.0 (ADR-057, 2026-12-02). Каждая строка группы E получает автотест; PDF-экспорт
  и письма используют Onest; production работает по времени Europe/Moscow (2026-12-03).
- Semgrep-gate перепроверяет по одному файлу (не более четырёх), у которого fixpoint-анализ снова не завершился (v1.0.1, решение 2026-12-17); то же правило действует для таймаута отдельного правила (10 с на правило и файл, с теми же лимитами; v1.1, решение 2026-12-19). `filelock` 4.4.2 закрыл 30 алертов Dependabot (v1.0.1).

## Следующие шаги

1. Первый PR v1.1 несёт итоговую запись [release notes v1.0.1](../../releases/v1.0.1.md) и перепроверку Semgrep по таймауту отдельного правила; backlog v1.1 — в [плане](MVP_MASTER_PLAN.md).
2. Закрыть исключения: Caddy `apk-tools 3.0.13-r0` (после 2026-12-25 14:01 UTC), BusyBox `r34`/`r35` (после 2026-12-24 16:23 UTC), `go-jose` (до 2027-03-15); батч Dependabot (удержаны OpenTelemetry 1.48.0, `go-spiffe 2.10.0` с `go-jose 4.1.9`) и новый digest-закреплённый базовый образ Caddy в v1.0.x (решение 2026-12-05).
3. Не закрыто планом: приёмка строк матрицы на подписанном стенде (см. выше) и перепроверка 63 ID платформенного аудита на финальном RC ([реестр](../../audits/INDEX.md#findings-ledger)).
