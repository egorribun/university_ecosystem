# University Ecosystem: план закрытия MVP v1.0.0

Редакция 11 от 2026-11-23, состояние уточнено 2026-11-30. Заменяет редакцию 10 от 2026-10-16, прежний текст остаётся в истории Git.

Это единственный действующий план выпуска, новую конкурирующую дорожную карту не создавать.

**Источники:**
- продукт задаёт [ТЗ](University_Ecosystem_MVP.md);
- текущее состояние — [STATUS.md](STATUS.md);
- политику качества — [ADR-047](../../adr/ADR-047-risk-based-quality-policy.md);
- правила работы — [AGENTS.md](../../../AGENTS.md);
- покрытие ТЗ тестами — [матрица трассируемости](../../testing/mvp-traceability-matrix.md).

## 1. Цель и граница

**v1.0.0** — это принятый по ТЗ продукт. Нужно:
- живые сценарии, проверенные дважды подряд;
- утверждённый визуал;
- отсутствие открытых P0/P1 по безопасности;
- зелёные обязательные проверки и обычный merge в `main`;
- шесть образов от существующего main-only producer;
- релиз `v1.0.0` с перечнем ограничений.

**Вне MVP (v1.1):**
- мутационные линии и mutation score;
- coverage ratchet (Q3): снят владельцем 2026-12-22 (пометка ADR-047);
- три сопоставимых полных CI-прогона;
- kind-развёртывание приложения и Envoy Gateway;
- RPO/RTO и полная наблюдаемость;
- deployed BE-02/MIG-PASS;
- WS-нагрузка;
- лабораторный протокол производительности;
- массовая чистка кода. Подробности — в разделе 12.

## 2. Решения, которые план не пересматривает

- ГУУ остаётся брендом внутреннего демо. Данные и аккаунты синтетические, роли — student, teacher и admin.
  Публичное использование названия и логотипа и данные реальных пользователей решаются отдельно (§12).
- Работа ведётся на `egorribun`, каждый PR идёт `egorribun` → `main`, допускается только обычный merge.
  Действуют 74 обязательные пары context/integration и CodeQL `code_scanning`. Любое изменение ruleset
  или обязательных проверок требует решения владельца по ADR-047.
- Покрытие Tier 0 и все миграции держатся на 100% по каждой применимой метрике. Прочие текущие floors
  из `quality/quality-contract.json` и 100% изменённых строк остаются в силе. Пороги не снижать.
- Мутационные линии исключены из MVP (решение владельца 2026-11-13). Их красный nightly не блокирует
  приёмку.
- Целевое окружение MVP — Docker Compose (2026-11-09). kind + Calico служит средой доказательств только
  для Kubernetes-находок по NetworkPolicy и SPIRE (2026-11-12). Развёртывание приложения в kind и
  Envoy Gateway относятся к v1.1.
- Продуктовая приёмка идёт на Core-стенде. Full stack проходит отдельный smoke на замороженном
  кандидате из `quality/frozen-rc.json`.
- В MVP не добавлять:
  - обязательную MFA;
  - учебные цели и посещаемость;
  - CDC;
  - сущности помещений и вместимости;
  - отметку прихода по QR на входе и лимиты мест (QR-билет участника события в MVP есть, сканирования и отметки нет);
  - backend GraphQL.

  Новая учебная модель оформляется отдельным ADR после MVP.
- Оси приёмки: RU/EN и ширины 390/768/1440 px обязательны; 360/1024 px
  проверять для меню, таблиц и рисковых адаптивных сценариев. Светлая и тёмная темы обязательны.
  Физические устройства, внешние SMTP/push-провайдеры и field CWV остаются ручными проверками (§5.4).
- Язык документов: ТЗ, план и STATUS пишутся по-русски, ADR, runbooks и код — по-английски.

## 3. Состояние на выпуск v1.0.0 (2026-12-18)

| Этап | Состояние | Что осталось |
| --- | --- | --- |
| 1. Решение и документы | Выполнен | — |
| 2. Q1 и Q4 в CI | Интегрированы в source; все 12 обязательных release-проверок push CI зелёные на Y `48c0365f0` (2026-12-18) | Свежие обязательные проверки на каждом новом SHA, в том числе на каждом следующем кандидате релиза (§8) |
| 3. Core и продукт | Матрица — 64 FULL, 29 PARTIAL, 1 NONE (`map-first-load`), 2 n/a (process), 2 n/a (removed) (live-коллекция — 268 тестов в 71 файле; 276 в 72 до удаления страницы флагов функций 2026-12-27). Полный Core на X `2c505dd4e` и на Y `48c0365f0` и frozen-RC smoke на X: по 268 passed, 8 skip, 0 flaky (STATUS). Пара Core live-приёмки на `b2d90a8bb` прошла; пакеты A–C (`#1766`) и группа E автоматизированы и входят в hosted Core | Приёмка строк матрицы (включая группу E и `auth-logout`) на подписанном стенде, stop/start, повторный seed (§5) |
| 4. Визуал и performance | Пакет 1 (96 PNG) редизайна ADR-057 снят на `b08abf0e8` (0 axe/hydration/HTTP ошибок, UI неизменен до `072d240f4`) и утверждён владельцем 2026-12-09 (`frontend/visual-baselines/live/package-1-adr057/approval.json`, наряду с `home-empty/approval.json`); Linux-эталоны `visual.spec.ts` обновлены в контейнере `playwright:v1.65.1-noble`. Бюджеты сборки в пределах на Y (STATUS) | Lighthouse, 20 циклов stories и финальная a11y-сверка на RC (§6.2–6.3) |
| 5. Security, ledger, данные | Аудит AUDIT-2026-10: 512/512; разовый DB/S3 restore выполнен 2026-11-30 на `371a44162`; независимое review auth, сессий и данных выполнено 2026-12-02 (0 critical/high; 2 medium и 2 low исправлены и влиты в `#1770`); находки предрелизного аудита 2026-12-13 исправлены в `#1820` | Перепроверка 63 ID на финальном RC (§7) |
| 6. Выпуск | v1.0.0 выпущен 2026-12-18: freeze `#1836` (Y `48c0365f0`), frozen-RC smoke на X, Core и push CI на Y, шесть подписанных образов GHCR, тег `v1.0.0` и страница GitHub Release (создана вручную, run и digest — в STATUS и release notes). Развёртывания нет (решение владельца 2026-12-05). v1.0.1 выпущен 2026-12-19: X `7669d1f78` (`#1837`), freeze `#1843` (Y `a91c9e1e9`), Core на X и на Y и frozen-RC smoke на X — по 268 passed, 8 skip, 0 failed, шесть образов GHCR, тег `v1.0.1` (run и digest — в STATUS и release notes) | Новый digest-закреплённый базовый образ Caddy — в v1.0.x (решение владельца 2026-12-05) |

Оперативные run, artifact и SHA ведутся только в [STATUS.md](STATUS.md).

## 4. Критический путь

1. **Live-приёмка — выполнено.** Пара последовательных зелёных полных Core на `b2d90a8bb` зачтена, шесть файлов счёта аудита переведены на 512/512 по hosted-evidence.
2. **Открытые PR — выполнено.** Влиты обычным merge после всех обязательных проверок: `#1783` (`c5fe46e80`),
   `#1785` (`4267e179c`, аудит 2026-12-08..09) и `#1799` (`9f7b9e4e6`).
3. **Один локальный Core-стенд на SHA `main` — выполнено 2026-11-30 на `371a44162`:**
   1. скриншоты (§6.1) — пакет 1 (96 PNG) редизайна ADR-057 утверждён владельцем 2026-12-09
      (`frontend/visual-baselines/live/package-1-adr057/approval.json`), Linux-эталоны `visual.spec.ts` обновлены;
   2. backup/restore этапа 5 (§7.3) — совпадение подтверждено, запись в STATUS;
   3. остановка стенда (teardown) — выполнена.
4. **Доказательства на `main` `9f7b9e4e6` (Phase 1) — выполнено 2026-12-11** (run — в истории [STATUS.md](STATUS.md)): 12/12 обязательных
   release-проверок push CI, полный Core, focused live evidence. Остаются приёмка строк этапа 3 на подписанном стенде (§5.2),
   Lighthouse, 20 циклов stories и a11y на RC (§6.2–6.3), перепроверка 63 ID на финальном RC (§7.1).
5. **Docs PR X — выполнено:** лимит 525 (ADR-047) влит в `#1800` (`2b5294f3b`, 2026-12-11), исправления `egorribun`
   после `9f7b9e4e6` — в `#1820` и `#1824`. Три кандидата сняты до тега (flaky в release-прогонах, затем два сдвига индекса
   Alpine; подробности — в release notes), финальный X — `2c505dd4e`, `main` после `#1835` (обычный merge).
6. **Freeze и выпуск (§8) — выполнено 2026-12-18:**
   1. freeze PR Y (`#1836`) — ровно `quality/frozen-rc.json` и запись 524 в
      `quality/security-false-positive-dispositions.json`; Y — `48c0365f0`;
   2. frozen-RC smoke на X, полный Core на X и на Y, push CI на Y;
   3. шесть подписанных образов в GHCR;
   4. тег `v1.0.0`; страница GitHub Release создана вручную, потому что автоматическая публикация упёрлась в лимит
      описания GitHub (125 000 символов, 9866 коммитов); release notes — [v1.0.0](../../releases/v1.0.0.md).
      Развёртывания нет (решение владельца 2026-12-05).
7. **После выпуска:** v1.0.1 выпущен 2026-12-19 (`#1837`, freeze `#1843`: исправления сессий и приватности, API-клиента, Helm `MVP_TENANT_ID`, зависимости;
   [release notes](../../releases/v1.0.1.md)); исключение Caddy `apk-tools 3.0.12-r0` закрыто 2026-12-18 (окно истекло 07:04 UTC), но Alpine убрал эту ревизию; исключение `3.0.13-r0` закрыто 2026-12-25,
   BusyBox `r34`/`r35` — 2026-12-24; `go-jose` — до 2027-03-15; батч Dependabot.

Итоговая приёмка требует зелёного Core на финальном source; между Y и выпуском в `main` ничего не вливается.
Тяжёлый локальный процесс запускается только один. Перед build, full E2E и Lighthouse загрузка RAM
должна быть не выше 75% и свободно не меньше 8 GiB. Во время работы действует guard: 85% или 4 GiB.

## 5. Этап 3: Core и продукт

### 5.1 Критерии приёмки

- **Покрытие ТЗ.**
  - У каждого применимого требования ТЗ §2–13 в матрице стоит FULL с результатом на SHA либо записана
    ручная проверка.
  - Строка `map-first-load` (лабораторный протокол карты) остаётся в v1.1 и не блокирует MVP.
- **Core.**
  - Два последовательных зелёных полных Core-прогона на неизменном source, с именными случаями live-приёмки
    и read-receipt.
  - Mocked Firefox и WebKit проходят в scheduled/manual lane.
- **Стенд.**
  - Stop/start сохраняет demo state.
  - Повторный `seed --demo` идемпотентен.
  - Чужие env, тома и backups не затрагиваются.
- **Синхронизация мероприятий и групп** (product gap в матрице). Нужен hosted live-evidence для
  create/edit/delete от преподавателя, на 390 и 1440 px в RU.
- **News/events/map:** сохранение scroll, back/forward, центрирование tabs,
  wheel/touch/pinch isolation и отсутствие page scroll jumps.
- **Home/stories/activity:** пустые состояния, stories открываются по avatar, keyboard/swipe,
  пауза в hidden state, memory plateau; индикатор периода
  Activity совпадает с выбранной radio-кнопкой по геометрии bounding box (x, y,
  width и height с допуском 1 px); только текущие heatmap/trends/grades/comparison,
  без новых учебных целей/attendance.

### 5.2 Порядок закрытия строк матрицы

Источник работ — раздел «Gaps for stage 3» матрицы: файл, проверка и оси для каждой строки. Порядок
такой:

1. **Первый пакет:** `fast-taps`, `messenger-group-reconnect`, `activity-populated`, `ssr-500`.
   - `messenger-group-reconnect`: source полон, hosted Core проходит; записать результат на SHA после закрытия live-приёмки.
   - `fast-taps`: mocked-спека быстрого переключения drawer с таймингом кадров влита в #1611; нужен
     штатный сценарий на полном стенде.
   - `activity-populated`: нужны 768 и dark (заготовка в mocked-спеке), а также populated live backend с ненулевыми
     значениями.
   - `ssr-500`: нужен браузерный тест реального `server-prod.mjs` с падающим renderer. Он покрывает RU/EN,
     повторный 500, mobile, focus, CSP и отсутствие деталей ошибки.
2. **Авторизация и регистрация:** `auth-form-layout`, `registration-submit`, `security-keys-removed`, `login-rate-limit`. Live-спека `registration-submit` (`register-standard`, три ширины,
   RU/EN) влита в #1611 после закрытия live-приёмки и добавила 12 кейсов Core.
3. **Навигация, футер и drawer:** `navbar-scroll-performance`, `navbar-no-glow`, `footer-links-telegram`, `footer-phone-clearance`, `burger-menu-animation`, `button-press-states`.
4. **Скролл и вкладки:** `news-category-scroll`, `events-category-scroll`, `map-gesture-isolation`, `events-tab-indicator`, `activity-period-mocked`.
5. **Мессенджер:** `group-membership-authorization`, `messenger-responsive`, `zoom-200`, `mocked-firefox-webkit` (сначала записать решение о Firefox/WebKit).
6. **Профиль, активность и главная:** `profile-save-render`, `achievements`, `i18n-parity`, `stories-keyboard-swipe`, `card-hover-no-wobble`, `hover-micro-ux`.
7. **Карта, push и память:** `map-zoom-long-tasks`, `push-offer-prompt`, `animation-memory`, `backend-delivery`.
8. **Безопасность и расписание:** `idor-cross-user`, `xss`, `schedule-views`.
9. **Ручные:** `svg-icons-micro` и таблица «Manual checks» — датированная запись с SHA, устройством и результатом.

**Правила:**
- Новая live-спека не должна сломать уже зелёный Core. Поэтому пакет живых спек сливается только после
  отдельного зелёного PR Core.
- При сдвиге строк `test(` обновить зеркала:
  - `scripts/live_stand_playwright_evidence.py`;
  - `frontend/tests/e2e-live/http-status-diagnostic.ts`.
- Колонку «Result on SHA» заполнять только по hosted-прогону на `main`.

### 5.3 Инструменты

- **Стенд:** `uv run --frozen python -m scripts.live_stand up --stack core --ref <sha>`, затем
  `seed --demo`, `e2e --mode full [--spec tests/e2e-live/<spec>]`, `stop` и `teardown`.
- **Hosted Core:** `gh workflow run live-acceptance.yml --ref main`. Читать строки `live E2E counts`,
  `live E2E failure …` и `live E2E AUD154 {...}`. Receipt имеет вид
  `core-live-receipt-<sha>-<run>-<attempt>`.

### 5.4 Ручные проверки

Перечень — в разделе «Manual checks» матрицы:
- эстетика;
- знак Telegram;
- иконки и микровзаимодействия (`svg-icons-micro`);
- плавность на устройствах;
- iOS Safari и Firefox;
- экранные дикторы;
- письма в реальном клиенте;
- исследовательская приёмка (`defect-verification-process`).

Каждая запись содержит дату, SHA, устройство или браузер и результат.

## 6. Этап 4: визуал и производительность

### 6.1 Пакеты экранов

- **Пакет 1** (решение владельца 2026-11-23):
  - экраны: вход, регистрация и главная; новости и мероприятия; расписание и карта; мессенджер,
    профиль и настройки;
  - оси: RU/EN, светлая и тёмная темы, 1440 и 390 px.
- **Доставка.** Пакет передаётся локальным HTML-файлом с сеткой скриншотов, без публикации: на экранах
  виден бренд ГУУ. Владелец отвечает в чате.
- **Инструмент** — `frontend/scripts/authenticated-visual-audit.mjs`, против живого стенда.
  - Задать `VISUAL_CAPTURE_MATRIX=1`, `VISUAL_LOCALES=ru,en`, `VISUAL_THEMES=light,dark` и
    `VISUAL_WIDTHS=390,1440`. Если ширины не указаны, инструмент добавит 768 px.
  - Указать полный `SOURCE_SHA` живого Core-стенда, его `ORIGIN`, синтетические `TEST_EMAIL` и
    `TEST_PASSWORD`, абсолютный `OUT_DIR` вне checkout.
  - Задать `ROUTES` явно: `/login`, `/register`, `/dashboard`, `/news`, `/news/<UUID>`, `/events`,
    `/events/<UUID>`, `/schedule`, `/map`, `/messenger`, `/profile`, `/settings`. Значение —
    список через запятую; оба UUID взять из demo-данных этого стенда. Маршруты входа, регистрации
    и обе детальные страницы уже поддерживаются, но не входят в список по умолчанию. Примечание по
    ADR-057: `/profile` перенаправляет на `/settings?tab=account` (`frontend/src/routes/_auth/profile.tsx`),
    поэтому одновременное включение `/profile` и `/settings` снимает `/settings` дважды (если не
    требуется отдельно проверять редирект).
  - Перед сборкой HTML-сетки сверить все 96 ячеек: 12 маршрутов × 2 языка × 2 темы × 2 ширины.
    Отдельно перепроверить контраст на `/schedule` в тёмной теме при 390 px.
- **Утверждение** фиксируется так же, как у Home12: `frontend/visual-baselines/live/<package>/`,
  `approval.json`, PNG и SHA-256, sourceCommit и браузер.

### 6.2 Эталоны и бюджеты

- **Linux-эталоны** снимаются после утверждения пакета в официальном контейнере Playwright той же
  версии, что зависимость проекта: `mcr.microsoft.com/playwright:v1.66.0-noble`, закреплённый по
  digest. Linux-эталон канонический. Для 5 кейсов `frontend/tests/e2e/visual.spec.ts` в репозитории
  есть эталоны win32 и Linux; Linux-набор сверяет рекомендательный workflow
  `visual-baselines-linux.yml`, это не обязательная проверка. Локально тот же прогон повторяют
  `scripts/run-docker-visual-tests.ps1` (`-Update` перезаписывает отличающиеся
  `*-chromium-linux.png`) и `scripts/run-docker-visual-tests.sh` (`--update`): `npm ci` ставит
  зависимости в именованный том Docker, хостовые `node_modules` в контейнер не попадают.
- **Бюджеты** по действующему измерителю `frontend/scripts/check-bundle-budget.mjs`:
  - main JS — не больше 500 KiB;
  - initial JS gzip — не больше 420 KiB;
  - общий lazy JS — не больше 280 KiB;
  - чанк MapLibre 6.19.0 — не больше 292 KiB, только с доказательствами по
    [ADR-049](../../adr/ADR-049-maplibre-lazy-chunk-budget.md).

### 6.3 Lighthouse, память, доступность

- **Lighthouse.** Один проход по подготовленным маршрутам: вход, главная, новости и мероприятия, профиль
  и настройки, мессенджер. Сохранить конфигурацию, маршруты, отчёт и SHA через существующий collector.
  Действующие LHCI assertions не отключать.
- **Stories.** 20 последовательных циклов открытия и закрытия, память выходит на plateau (`stories-memory`).
- **Доступность.** Focus trap, Escape, scroll lock, быстрые тапы, hit-target geometry, keyboard,
  200% zoom, reduced motion и отсутствие serious/critical axe findings.
- В v1.1: полный lab protocol navbar CLS <0.1, отсутствие map long tasks ≥50 ms,
  INP ≤200 ms при CPU4×/Slow4G и сертификация Lighthouse ≥0.95. Готовые измерители
  и исправления сохранить; field CWV остаётся вне локальной MVP-приёмки.

## 7. Этап 5: безопасность, ledger, данные

### 7.1 Безопасность

- Нет открытых P0 и P1. AUDIT-2026-10 — 512/512 (§4, п. 1).
- Реестр из 63 ID платформенного аудита (раздел «Findings ledger» в
  [audits/INDEX.md](../../audits/INDEX.md)) перепроверяется на SHA кандидата. Каждый ID получает статус
  «закрыто с evidence», «отклонено с обоснованием» или «перенесено в v1.1 с владельцем».
- Нужен независимый review auth, сессий и данных; кто и когда его проводит, решает владелец (§9). Порядок
  отзыва по [ADR-006](../../adr/ADR-006-websocket-auth-tickets.md) подтверждается в том же review.
- Остаточный риск токена сброса пароля в JetStream исправлен до релиза (решение владельца
  2026-11-29, #1736; §9).

### 7.2 Compose и хранилище

- **Чистый старт:** проверить health и readiness, корректную остановку, повторный запуск, замер RAM и
  CPU. Пользовательские тома и `.env` не трогать.
- **S3:**
  - реальные Put, Head, Get и Delete;
  - presigned URL;
  - приватный доступ;
  - целостность объекта.

### 7.3 Разовый backup/restore

Restore проводится один раз, на том же локальном стенде, что и скриншоты (решение владельца 2026-11-23).
Процедура и ограничения — в [runbook](../../runbooks/database-backup-restore.md).

1. Перевести стенд в режим `quiesce`. Работать остаются только PostgreSQL и объектное хранилище (сервис Compose `minio`, работающий на SeaweedFS по [ADR-042](../../adr/ADR-042-seaweedfs-default-object-storage.md)).
2. Запустить `scripts/backup_db.py snapshot --confirm-source-quiesced` в отдельный backup-бакет.
3. Выполнить `restore-snapshot` в новую базу `restore_*` и новый бакет с пустым префиксом. Целевой
   public base должен быть абсолютным URL: так требует `attachments.url`.
4. Проверить результат:
   - Alembic revision и число строк по таблицам совпадают с источником;
   - ссылки в восстановленной БД указывают на целевой base;
   - объект, прочитанный через `S3Storage` по ссылке из восстановленной БД, совпадает с исходным по
     SHA-256;
   - исходная БД и бакет `uploads` не изменились.
5. Записать в STATUS логи и контрольные суммы, без секретов.

RPO и RTO этим не сертифицируются (v1.1).

## 8. Этап 6: выпуск

Механика уже есть в репозитории, её не переписывать.

### 8.1 Кандидат

- Тег и публикация допускаются только с согласия владельца. Кандидат — SHA `main` после последнего
  продуктового merge. После freeze любое изменение поведения создаёт новый кандидат, и затронутую
  приёмку повторяют.
- **Порядок активации.** Кандидат фиксируется через `quality/frozen-rc.json` (`source_sha`).
  Валидатор — `scripts/quality/resolve_frozen_rc_manifest.py`, спецификация —
  [frozen-rc manifest](https://github.com/egorribun/university_ecosystem/blob/e40cf1d0ef3033ae3ee478a54f6c1718894691a3/docs/superpowers/specs/2026-10-19-frozen-rc-manifest.md).
  - Коммит манифеста сам сдвигает HEAD `main`, а `build-release-images.yml` и `release.yml` требуют
    SHA релиза = текущему `main`.
  - Предлагаемый порядок (решение владельца, §9):
    1. кандидат X — `main` после последнего продуктового merge;
    2. PR с манифестом X (состав — ниже) сливается, и `main` становится Y;
    3. full smoke проверяет X;
    4. релиз выпускается с Y.

    `git diff --name-only X Y` при этом должен совпадать ровно с `quality/frozen-rc.json` и
    `quality/security-false-positive-dispositions.json`; второй файл получает только одну запись
    525-го слота — идентичность коммита X (ADR-047, решение владельца 2026-12-03).
- **Снятый кандидат.** Если после freeze release-прогон не проходит (flaky засчитывается как падение) или стенд перестаёт
  собираться, Y не публикуется: исправление и точный revert freeze-коммита идут в `main`, новый кандидат X получает
  полный Core и замораживается по тому же правилу двух файлов. Так сняты три кандидата v1.0.0 (`#1829`, `#1831`, `#1835`).

### 8.2 Последовательность

1. **Full smoke.** `gh workflow run live-acceptance.yml --ref main`: job `frozen-rc-full-smoke`
   поднимает `--stack full` на X, прогоняет `e2e --mode full` и делает stop. Receipt имеет вид
   `frozen-rc-live-receipt-<sha>-<run>-<attempt>`.
2. **Main-push проверки.** Push-прогон `ci.yml` на Y проходит целиком.
   `scripts/quality/collect_release_check_evidence.py` сверяет его с
   `quality/release-required-checks.json`.
3. **Образы** — только с согласия владельца на публикацию в GHCR.
   - Запуск: `gh workflow run build-release-images.yml -f release-sha=Y -f quality-run-id=<run>`.
   - Producer собирает ровно шесть образов: backend, frontend, ws-hub, gateway, file-processor и caddy.
     Он выполняет Trivy, SBOM, подпись cosign и attestation и публикует тег `<release-sha>`.
4. **Релиз** — только с согласия владельца.
   - Запуск: `gh workflow run release.yml` с release-sha, quality-run-id, image-build-run-id и
     image-build-run-attempt.
   - semantic-release на `main` создаёт тег и GitHub release с `release-image-manifest.json`.
   - Первый релиз — `v1.0.0` (выпущен 2026-12-18); следующий — `v1.0.1` (выпущен 2026-12-19).
   - Если создание страницы release упирается в лимит описания GitHub (125 000 символов; у `v1.0.0` — 9866 коммитов), страница
     создаётся вручную `gh release create --verify-tag` с коротким описанием и теми же двумя файлами манифеста.
5. **Release notes:**
   - состав;
   - ограничения (раздел 10);
   - release SHA;
   - manifest образов и evidence.

   Source после сертификации ради вписывания run ID не меняется.

## 9. Решения владельца до закрытия

| Вопрос | Решение или предложение по умолчанию |
| --- | --- |
| Порядок активации frozen-RC (§8.1) | После merge манифеста провести full smoke на X и выпуск с Y. Проверить ancestry X→Y и убедиться, что diff содержит только `quality/frozen-rc.json` и одну добавленную запись 525-го слота в `quality/security-false-positive-dispositions.json` (ADR-047). |
| Кто и когда проводит независимый review auth, сессий и данных | Назначить исполнителя до freeze и записать дату и итог в STATUS |
| Остаточный риск токена сброса пароля в JetStream | Решено 2026-11-29 и исправлено в #1736, а не принято |
| Messenger в Firefox и WebKit (`mocked-firefox-webkit`) | Обязательны mocked-сценарии Messenger в desktop Firefox и WebKit. Физический Safari проверяется отдельно. |
| Owned Live Acceptance (PR) как обязательная проверка | PR Owned Live остаётся advisory. Live-приёмка зачтена по двум полным Core на `main`. |
| Chromatic | Удалён 2026-12-26; визуальная приёмка идёт пакетами (§6) |
| Публикация в GHCR, тег и GitHub release | Решено 2026-12-14: freeze, образы и тег выполняются по предварительному одобрению владельца при условиях из STATUS; любой новый flaky в release-прогонах уходит владельцу с доказательствами |

Уже решено: restore на локальном стенде (§7.3); пакеты экранов в виде локального HTML (§6.1); MapLibre
6.19.0 до 292 KiB; @lhci/cli остаётся на 0.15.1 из-за лицензии; live-проба Web Push ждёт 15 секунд и
переподписывается до двух раз; исправление service worker (#1604) влито в #1706 до зачёта пары.

## 10. Риски

| Риск | Как снимается |
| --- | --- |
| Нестабильные live-спеки срывают «два зелёных подряд» | Новые спеки вливать после отдельного зелёного PR Core; flaky разбирать по ограниченным строкам `live E2E failure` |
| Push 410 от FCM на свежей подписке и задержка доставки FCM | Выдержка 15 секунд перед пробой и до двух переподписок (2026-11-25); ожидание нативного уведомления 120 секунд, пробы — 60 (2026-11-26); при повторе смотреть `subscription_age` в строке `push 410` (#1556) |
| Best-effort запись SpiceDB `event#creator`: без неё преподаватель не может удалить своё мероприятие | Если cleanup сценария тем вернёт 403 в строке `topics-status`, сделать запись связи надёжной отдельным PR |
| Сдвиг индекса Alpine ломает точные `apk`-пины (случилось 2026-12-16 и 2026-12-17 и стоило двух кандидатов v1.0.0) | Предложить политику пинов отдельным PR |
| Чанк MapLibre у потолка (291,95 из 292 KiB) | Любое обновление MapLibre — новое решение по ADR-049 |
| Срок DAST-диспозиций истекает 2027-03-15 (проверяется fail-closed в `scripts/quality/zap_findings_gate.py`) | Продлить или снять диспозиции на `main` до 2027-03-12 (ADR-047) |

## 11. Итоговый checklist v1.0.0

| Критерий | Evidence |
| --- | --- |
| Требования ТЗ §2–13 покрыты (FULL с SHA или ручная запись); Core пройден дважды подряд; Firefox/WebKit mocked пройдены; stop/start сохраняет данные | Матрица с результатами, два Core receipt, прогон scheduled lane, запись stop/start |
| Пакеты экранов утверждены; Linux-эталоны, бюджеты, Lighthouse, stories ×20 и a11y приняты | `approval.json` по пакетам, отчёт бюджета, LHCI-отчёт, `stories-memory`, axe |
| Нет открытых P0/P1; AUDIT-2026-10 512/512; 63 ID перепроверены на RC; review завершён | `docs/audits/INDEX.md`, запись review, ledger на SHA кандидата |
| Обязательные PR- и main-push проверки зелёные; Tier 0 и floors соблюдены; нет необъяснённых failures, skips и waivers | `check-runs.json` из `collect_release_check_evidence.py`, артефакт quality-evidence |
| Разовый DB/S3 restore выполнен, объект прочитан по ссылке из БД, источник не изменён | Запись по §7.3 |
| Frozen RC прошёл full smoke; опубликованы ровно шесть проверенных digest | `frozen-rc-live-receipt-…`, `release-image-provenance-<sha>-attempt-<n>` |
| Опубликованы тег `v1.0.0` и release notes с ограничениями; репозиторий чист; документация согласована | GitHub release, `git status` |

## 12. Backlog v1.1

| Направление | Объём |
| --- | --- |
| Q2 и мутации | Nightly-регрессия больше 1 п. п., dashboard, разбор слабых тестов, без ручного `Killed` |
| Q3 и покрытие | Снято владельцем 2026-12-22 (пометка ADR-047): 100% измеряемых метрик и изменённых строк остаются; порог 90% и отдельный ratchet не вводятся |
| O1–O8 | Три сопоставимых зелёных полных прогона, provenance, стоимость и критический путь |
| kind и Envoy | ADR перехода на Envoy Gateway и Gateway API; развёртывание шести digest в kind; TLS, маршруты и политики, Kyverno, ExternalSecrets, HPA, отказ и откат; SPIFFE-транспорт frontend SSR (заготовка — закрытый черновик [#1426](https://github.com/egorribun/university_ecosystem/pull/1426), переносить с актуального `main`) |
| Хранилище, DR, наблюдаемость | RPO 24 ч и RTO 30 мин на документированном наборе; резервные копии каждые 12 ч работают в Helm (`0 2,14 * * *`) и prod Compose (`db-backup` / `backup-agent` в 02:00 и 14:00 Europe/Moscow), остаётся согласовать режим парного snapshot БД и объектов без остановки писателей; цели, логи и трассы, dashboards и alerts |
| Defaults моделей и миграции на развёрнутых БД | Upgrade, rollback и lock budgets на непустых развёрнутых БД |
| Блокировка входа | Реализована привязка к паре `(email, адрес клиента)`, общая задержка по email и известные устройства ([ADR-063](../../adr/ADR-063-login-lockout-email-and-client-address.md), 2026-12-22) |
| WS-нагрузка | 1000 соединений, 500 пар, 100 сообщений/с в течение 30 минут, p95 ≤ 500 ms |
| Производительность | CLS, INP, long tasks карты, LHCI ≥ 0,95 |
| Код и оснастка | Достижимость кода, потребители API, ассеты, i18n, дубли, стоимость gates |
| Публичное использование | Разрешение на название и логотип ГУУ, согласие на обработку персональных данных, реальные провайдеры |
| Продукт | Следующая учебная модель (корпуса, аудитории, вместимость, преподаватели, нагрузка, семестры, импорт xlsx) — отдельным ADR. Единый поиск сделан, интеграция Spotify удалена ([ADR-062](../../adr/ADR-062-remove-spotify-integration.md)) |

## 13. Продолжение работы

1. Прочитать корневой и доменные `AGENTS.md`, этот план, STATUS, ADR-047 и ТЗ.
2. Проверить branch, HEAD, remotes, CI и владельческие ресурсы.
3. Продолжить ближайший незавершённый шаг §4.
4. После контрольной точки обновить STATUS: не больше 150 строк и только текущий срез.
5. Сохранять чужие env, данные и backups, историю миграций и Git, приватный rescue bundle.
