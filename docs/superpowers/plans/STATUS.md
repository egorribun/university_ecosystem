# Статус выпуска MVP v1.0.0 — краткий текущий срез

Здесь только текущее состояние. Прошлые срезы, журналы hosted-run и доказательства —
в истории файла: `git log -- docs/superpowers/plans/STATUS.md`. Покрытие строк ТЗ — в
[матрице трассируемости](../../testing/mvp-traceability-matrix.md).

## Текущий срез — 2026-12-11

### Интеграция влита в `main` `9f7b9e4e6`

- Влиты [#1783](https://github.com/egorribun/university_ecosystem/pull/1783) (`c5fe46e80`, редизайн ADR-057), [#1785](https://github.com/egorribun/university_ecosystem/pull/1785) (`4267e179c`, исправления аудита MVP 2026-12-08..09) и [#1799](https://github.com/egorribun/university_ecosystem/pull/1799) (`9f7b9e4e6`: исправления ревью, UX мероприятий, `orjson` заменён стандартным `json`, все Go-тулчейны на 1.27.5, Caddy `apk-tools 3.0.12-r0` и `go-chi/chi v5.5.0`, исключение `go-jose` дополнено GHSA-6mp9-8xrw-74r4 со сроком 2027-01-10). После `9f7b9e4e6` на `egorribun`: Go Lint каждого модуля с `GOWORK=off` (`3cafc22ce`) и три live-спеки (`8f1a2e555`).
- Минималистичный плоский редизайн интегрирован: стекло удалено, Onest 400/500/600, профиль в «Настройки → Аккаунт», меню аккаунта в шапке ([ADR-057](../../adr/ADR-057-flat-minimal-design-system.md)). Записи 366 и 380 и компаньоны Semgrep перепривязаны один к одному ([ADR-047](../../adr/ADR-047-risk-based-quality-policy.md#redesign-semgrep-companion-rebind-owner-approved-2026-12-03)).
- Группа E автоматизирована (11 строк матрицы; см. этап 3). Исправлен EditLessonDialog: PATCH отправляет только редактируемые поля.
- PDF-экспорт активности и HTML писем используют Onest; 18 записей происхождения шрифта (264–281) перепривязаны один к одному ([ADR-047](../../adr/ADR-047-risk-based-quality-policy.md#pdf-export-font-provenance-rebind-owner-approved-2026-12-03)).
- `create-admin` при сбросе пароля существующего администратора гасит его неиспользованные ссылки сброса пароля; тестовая роль RLS получила только нужные права на `password_reset_tokens`.
- Production работает по времени кампуса Europe/Moscow: типизированный `backend.config.campusTimezone` в Helm (production-ветка `deploy-helm.sh`) и `CAMPUS_TIMEZONE` в production Compose; код, разработка и CI остаются в UTC ([ADR-047](../../adr/ADR-047-risk-based-quality-policy.md#campus-timezone-chart-source-projection-owner-approved-2026-12-03)).
- DOMPurify 3.5.0 закрывает GHSA-qm7q-q8h9-jg8q (moderate) и GHSA-hrxw-jjj6-2g2j (high), из-за которых обязательные проверки Node.js Dependency Audit и Review Dependencies падали на PR #1782: override поднят до `>=3.4.18`, затем до `>=3.5.0`, в lock каждый раз изменены только версия, tarball и integrity записи `node_modules/dompurify`; 3.5.1 моложе семидневного минимального возраста релиза и не выбрана. Проекционные компаньоны SafeHtml и записи 451 и 494 перепривязаны один к одному только по identity, как требует решение D3; владелец одобрил обе перепривязки 2026-12-04 ([3.4.18](../../adr/ADR-047-risk-based-quality-policy.md#dompurify-3418-security-floor-projection-rebind-owner-approved-2026-12-04), [3.5.0](../../adr/ADR-047-risk-based-quality-policy.md#dompurify-350-security-floor-projection-rebind-owner-approved-2026-12-04)). minimatch 11.0.10 закрывает GHSA-3924-r96c-gp9w (low), из-за которого Node.js Dependency Audit падал с 2026-12-04; исключение созрело и закрыто 2026-12-08 ([runbook](../../DEPENDENCY_COOLDOWN_EMERGENCY.md#exact-minimatch-security-exception-2026-12-05)). serde_json 1.0.157 закрывает RUSTSEC-2026-0649, RUSTSEC-2026-0650 и RUSTSEC-2026-0659 во всех трёх Rust lockfile (`frontend/rust-crypto`, `frontend/wasm-sanitizer` и `native/rust_ext` по расширению владельца от 2026-12-08); временный allowlist в `native/rust_ext/deny.toml` и `security/audit-allowlist.yaml` снят; исключение созрело и закрыто 2026-12-14 (окно до `03:08 UTC`) ([runbook](../../DEPENDENCY_COOLDOWN_EMERGENCY.md#exact-serde_json-security-exception-2026-12-07), [ADR-047](../../adr/ADR-047-risk-based-quality-policy.md)). semver 6.3.2 и 7.8.6 закрывают GHSA-rfgr-cjwv-66j6 (moderate), из-за которого Node.js Dependency Audit падал на PR #1831: релизы от 2026-11-02 давно созрели, исключение не требуется; в lock семнадцать вложенных dev-копий 6.3.1 переведены на 6.3.2, вложенная 7.8.4 у `@hey-api/shared` заменена точечным override на 7.8.6; проекционные компаньоны SafeHtml и записи 451 и 494 не менялись ([runbook](../../DEPENDENCY_COOLDOWN_EMERGENCY.md#routine-npm-semver-repair-no-exception-2026-12-17)).

### Phase 1 на `main` `9f7b9e4e6` (2026-12-11)

- Push CI: канонический сборщик (`collect_release_check_evidence.py`, событие `push_main`) подтвердил происхождение и успех всех 12 обязательных release-проверок: CI Success и Trusted Codecov Upload — CI [48795976162](https://github.com/egorribun/university_ecosystem/actions/runs/48795976162) (attempt 2); Gitleaks scan — [48795975970](https://github.com/egorribun/university_ecosystem/actions/runs/48795975970); Analyze (actions, go, javascript-typescript, python, rust) — CodeQL [48795975871](https://github.com/egorribun/university_ecosystem/actions/runs/48795975871); Cargo Deny Scan — [48795975770](https://github.com/egorribun/university_ecosystem/actions/runs/48795975770); Checkov Scan — [48795975768](https://github.com/egorribun/university_ecosystem/actions/runs/48795975768); Zizmor Actions Scan — [48795975968](https://github.com/egorribun/university_ecosystem/actions/runs/48795975968); Vulnerability gate (CRITICAL/HIGH, main) — SBOM [48795975809](https://github.com/egorribun/university_ecosystem/actions/runs/48795975809) (attempt 2). `CI - Matrix Expansion` и `SBOM — Supply Chain Provenance` перезапущены один раз: первая попытка упала на подтверждённом сбое журнала прозрачности Sigstore/Rekor (HTTP 500/502).
- Не зелёные, вне release-проверок: `Go Lint & SBOM` [48795975979](https://github.com/egorribun/university_ecosystem/actions/runs/48795975979) (`Lint caddy`) — из-за `go.work`, исправлено в `3cafc22ce`; OpenSSF Scorecard [48795975859](https://github.com/egorribun/university_ecosystem/actions/runs/48795975859) — SAST 8 при пороге 9, оценка по истории репозитория.
- Полный Core [48796088033](https://github.com/egorribun/university_ecosystem/actions/runs/48796088033): 262 passed, 5 failed, 1 flaky, 8 skipped. Падения — три спеки, устаревшие после проверенных изменений UI (`notification-in-app`, `schedule-conflict`, `settings-password-change-rollback`; исправлены в `8f1a2e555`); flaky — `news-responsive-matrix` (mobile, прошла на retry, локально 3 из 3). Focused live evidence [48796094663](https://github.com/egorribun/university_ecosystem/actions/runs/48796094663) — success. Nightly [48796101990](https://github.com/egorribun/university_ecosystem/actions/runs/48796101990) запущен вручную и на момент записи не завершён; jobs browser matrix (`activity-negative-scope`) и provenance Helm-producer уже упали.
- Ранее на `main`:
  - Push CI прошёл на `52bd1ee19` и на предыдущем `e2c6ceea5`. Канонический сборщик подтвердил происхождение и успех всех 12 обязательных release-проверок для `52bd1ee19`. [Push CI 46409152032](https://github.com/egorribun/university_ecosystem/actions/runs/46409152032) · [Push CI 46388024175](https://github.com/egorribun/university_ecosystem/actions/runs/46388024175)
  - Плановый полный Core на `52bd1ee19` прошёл с 236 passed, 0 failed, 0 flaky и восемью подтверждёнными пропусками. Все шесть кейсов live-приёмки на desktop и mobile прошли с retry 0. Job attempt 1, 13:00:18–13:52:48 UTC. SHA-256 receipt `76504160d661d688f23ab6f4fff705cd89293b715854e9e5ebe9132628a4e8a9`. [Core 46424020034](https://github.com/egorribun/university_ecosystem/actions/runs/46424020034/job/141866238190) · [Receipt 15385651103](https://github.com/egorribun/university_ecosystem/actions/runs/46424020034/artifacts/15385651103)

### Полный Core на `main`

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
| 2. Q1 и Q4 в CI | Интегрированы. Каждый новый SHA требует свежих required-check results. |
| 3. Core и продукт | Полный Core на `52bd1ee19` и историческая пара live-приёмки прошли. Локальные проверки шести строк матрицы прошли (см. ниже). Пакеты A, B и C ([#1766](https://github.com/egorribun/university_ecosystem/pull/1766)) добавили правки и тесты для 20 строк матрицы. Группа E (11 строк) получила live-спеки и unit-тесты. Live-коллекция — 276 тестов в 72 файлах (включая `auth-logout.live.spec.ts` для выхода из меню аккаунта); полный прогон должен дать 268 passed и 8 утверждённых skip. Полный Core на `main` `9f7b9e4e6`: 262 passed, 5 failed (три устаревшие спеки, исправлены в `8f1a2e555`), 1 flaky, 8 skip. Остаются приёмка строк матрицы на подписанном стенде и два зелёных полных Core — на X и на Y. |
| 4. Визуал и performance | Пакет 96 PNG редизайна ADR-057 снят на `b08abf0e8` (0 axe/hydration/HTTP ошибок, UI неизменен до `072d240f4`) и утверждён владельцем 2026-12-09 (`frontend/visual-baselines/live/package-1-adr057/approval.json`); Linux-эталоны `visual.spec.ts` обновлены в контейнере `playwright:v1.65.1-noble`. |
| 5. Security, ledger, данные | Аудит 512/512. Restore DB/S3 повторён на стенде пакета экранов (ниже). Независимое review auth, сессий и данных (2026-12-02): 0 critical/high; два medium (ссылки сброса пароля после смены email/пароля, обход блокировки параллельными входами) и два low исправлены и влиты в #1770. Сброс пароля администратора через CLI гасит ссылки сброса (интеграция). |
| 6. Выпуск | v1.0.0 — тег и подписанные образы GHCR, без развёртывания (решение владельца 2026-12-05). Phase 1 на `main` `9f7b9e4e6` выполнена: 12/12 обязательных release-проверок (выше). Ожидаются docs PR X, freeze Y, smoke на X, Core и push CI на Y, образы и тег; `frozen-rc.json` не заполнен. |

Бюджеты сборки на `1d5294bf` (перемеряются на финальном RC): main JS 199,16 KiB raw, начальный JS
417,25 KiB gzip, MapLibre 6.19.0 291,95 KiB gzip при отдельном потолке 292 KiB
([bundle report 15065466421](https://github.com/egorribun/university_ecosystem/actions/runs/45702452209/artifacts/15065466421)).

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
  (лимит 525 только для идентичности коммита X, ADR-047, 2026-12-03).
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
- Активные досрочные исключения: Caddy `apk-tools 3.0.12-r0` до `2026-12-18 07:04 UTC`; BusyBox `1.37.0-r34` (Caddy) и `1.37.0-r35` (frontend runtime) до `2026-12-24 16:23 UTC` — замена `r33`/`r34`, убранных Alpine из индекса 2026-12-17 (`CVE-2025-60876`, `CVE-2026-124747`, `CVE-2026-38755`; 2026-12-16 так же заменены `r31`/`r32`);
  исключение `go-jose` в Caddy (с GHSA-6mp9-8xrw-74r4) до 2027-01-10 (2026-12-11).
  Закрыты по истечении окна: 2026-12-08 — Caddy `OpenSSL 3.5.10-r0`/`apk-tools 3.0.11-r0`, frontend `OpenSSL 3.5.10-r0`,
  BusyBox `1.37.0-r31`/`r32`, `minimatch 11.0.10`; 2026-12-14 — `serde_json 1.0.157` в трёх Rust lockfile;
  2026-12-15 — Go `1.27.5` (все тулчейны и сборщики), `x/net v0.64.0` и `x/crypto v0.60.0` (последний срок `21:49 UTC`). Запись 483 перепривязана к baseline (2026-12-01).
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
- v1.0.1: Semgrep-gate перепроверяет по одному файлу (не более четырёх), у которого fixpoint-анализ снова не завершился (решение 2026-12-17), а `filelock` 4.4.2 закрывает 30 алертов Dependabot.

## Следующие шаги

1. Docs PR X: лимит 525 для идентичности кандидата (ADR-047, 2026-12-03) и правило freeze из двух файлов; X содержит `3cafc22ce` и `8f1a2e555`. После merge — push CI на X.
2. Freeze по решению владельца: PR Y меняет ровно `quality/frozen-rc.json` и `quality/security-false-positive-dispositions.json` (запись 524, `public_integrity_digest`, срок 2027-01-10). Phase 2: frozen-RC smoke на X, два зелёных полных Core (на X и на Y) и push CI на Y.
3. Образы GHCR и тег v1.0.0 — каждый шаг по отдельному «да» владельца; развёртывания нет.
4. После v1.0.0: закрыть созревшие исключения — Caddy `apk-tools` (после 2026-12-18 07:04 UTC), BusyBox `r34`/`r35` (после 2026-12-24 16:23 UTC); `go-jose` — до 2027-01-10; батч Dependabot; доработки v1.0.1 и новый digest-закреплённый базовый образ Caddy в v1.0.x (решение 2026-12-05).
