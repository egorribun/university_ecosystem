# Деплой фронтенда и медиа

_[Русская версия](DEPLOY.md) · [English version](DEPLOY.en.md)_

## Переменные окружения

- Перед сборкой фронтенда установите `VITE_BACKEND_ORIGIN` (например, через `frontend/.env.production`).
- Интерактивная карта использует MapLibre и OpenFreeMap; отдельный ключ конструктора не требуется. Для её загрузки нужен доступ к сети.
- Файл `.env.example` служит только шаблоном: обязательные пароли и ключи намеренно не имеют небезопасных fallback-значений. Для полного локального запуска используйте PowerShell 7: `.\start-docker.ps1 -Build`; скрипт создаст и синхронизирует `.env`/`.env.docker`. Заполненные файлы не коммитьте.
- Все переменные с префиксом `VITE_` подставляются в код на этапе `npm run build`; изменение значений после сборки эффекта не даст.
- Во время CI/CD экспортируйте `SERVICE_VERSION` (или `APP_VERSION`) перед запуском контейнеров, чтобы пробросить идентификатор сборки в OpenTelemetry (`service.version`). Сборка фронтенда автоматически использует эти значения — а также распространённые CI-переменные вроде `SOURCE_VERSION`, `VERCEL_GIT_COMMIT` или `GITHUB_SHA` — если `VITE_APP_RELEASE` не задана явно.
- Чтобы передать идентификатор релиза в Sentry, задайте `VITE_APP_RELEASE`. Значение подставляется на этапе сборки.
- Для включения клиентского мониторинга ошибок задайте `VITE_SENTRY_DSN` и, при необходимости, `VITE_ENVIRONMENT`. В дев-сборке SDK автоматически не активируется.
- Логгер на фронтенде (`src/app/logger.ts`) автоматически отправляет `logError`/`logWarning` в Sentry и дублирует вывод в консоль. Необработанные `Promise`/`axios` ошибки перехватываются глобальными хендлерами (`initGlobalErrorHandlers()` вызывается в `src/main.tsx`).
- Для отдельной диагностики Web Vitals можно при сборке задать `VITE_ENABLE_WEB_VITALS=true` и, при необходимости, `VITE_WEB_VITALS_ENDPOINT`; без эндпоинта в production-сборке ничего не выводится в консоль (`logDebug` работает только в dev, а сбор там выключен). Canonical MVP release image отключает сбор через `VITE_ENABLE_WEB_VITALS=false`.
- Field Core Web Vitals (field CWV) находятся вне MVP: приёмка
  не использует внешнее staging/production или измерения на реальных устройствах,
  а canonical release frontend не включает сбор field CWV. Для MVP применяются
  локальные Lighthouse/CI проверки и текущие Compose/Core-проверки. Полная
  приёмка опубликованных образов в kind остаётся планом v1.1 и не является
  текущим сертификатом. Приёма и сертификации field CWV в репозитории нет.
- Production-запуск `deploy.yml` требует успешного staging-запуска того же
  workflow для того же коммита и тех же образов: передайте его
  `staging-deploy-run-id` и `staging-deploy-run-attempt`. С завершения задания
  `Deploy to staging` этого запуска и попытки до проверки в production должно
  пройти не больше 72 часов (время берётся из GitHub API); иначе staging-деплой
  повторяют.
- В production браузерный трафик к frontend, API и asset-маршрутам должен идти через HTTPS, чтобы браузер не блокировал mixed content при загрузке `/static` и `/storage`. Поддерживаемый локальный full-Compose стек намеренно открывает приложение на том же origin по `http://localhost` через Caddy на порту 80; это HTTP-исключение только для локальной разработки.
- Для лимитирования запросов настройте backend с помощью `RATE_LIMIT_STORAGE_BACKEND` и `RATE_LIMIT_STORAGE_URI`. Значение `redis` и URI, полученный из защищённого хранилища через переменные окружения, включает общий сторедж для middleware и чувствительных эндпоинтов; не помещайте учётные данные в URL или историю shell. Для однопроцессного режима разработки и тестирования задайте `RATE_LIMIT_STORAGE_BACKEND=memory` и `RATE_LIMIT_STORAGE_URI=memory://`. В staging и production обязательны `RATE_LIMIT_STORAGE_BACKEND=redis` и корректный Redis URI; режим memory отклоняется при валидации настроек.
- Проверку объектного хранилища в health настраивают `HEALTH_STORAGE_PROBE_ENABLED` (при `true` выполняется проверка записи и удаления) и `HEALTH_STORAGE_PROBE_MIN_INTERVAL_SECONDS` (результат кешируется между интервалами). Когда она выключена, проверка по возможности использует дешёвые вызовы bucket/list, что щадит внешних провайдеров.
- Хранилище отзыва сессий обязано быть единым и выделенным для всех сервисов: backend, gateway и ws-hub используют только `REVOCATION_REDIS_URL`. В штатных Compose/Helm-конфигурациях это отдельный Redis/Valkey с AOF, персистентным томом и `maxmemory-policy noeviction`; кэш (`CACHE_REDIS_URL`) и rate-limit Redis (backend `RATE_LIMIT_STORAGE_URI`, DB 1; gateway `REDIS_URL`, DB 3) не являются источниками security-state. Совместное использование cache/rate-limit процесса запрещено: вытеснение `revoked:jti:*` может повторно сделать отозванный JWT действительным.
- Для продакшена есть override (`docker-compose.prod.yml`) с обязательными секретами. Раздел [Production-деплой через Compose](#production-деплой-через-compose-один-хост) перечисляет все обязательные входы, файлы хоста и равенства между секретами и значениями `.env` и содержит команды для их создания:
  - Подготовьте все файловые секреты из секции `secrets:` в `docker-compose.prod.yml`: там приведён полный список обязательных `*_SOURCE_FILE`.
  - Разделяйте три подключения: `DATABASE_URL_SOURCE_FILE` передаёт backend/outbox логин `ue_app`, `NOTIFICATIONS_DATABASE_URL_SOURCE_FILE` передаёт notifications логин `ue_worker`, а `MIGRATION_DATABASE_URL_SOURCE_FILE` передаёт логин `ue_migrator` только миграциям. Файлы `UE_APP_DB_PASSWORD_SOURCE_FILE`, `UE_WORKER_DB_PASSWORD_SOURCE_FILE` и `UE_MIGRATOR_DB_PASSWORD_SOURCE_FILE` должны содержать пароли соответствующих URL: в строках подключения применяйте URL-encoding пароля, а в файлах паролей ролей сохраняйте исходное значение. Bootstrap также требует отдельные `UE_SPICEDB_DB_PASSWORD_SOURCE_FILE` и `UE_TEMPORAL_DB_PASSWORD_SOURCE_FILE`.
  - Несекретный `MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID` задайте напрямую. Кольцо TOTP и ID получает backend и миграция; не-auth workers остаются без них.
  - Так же напрямую задайте несекретные `MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID`, `MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID` и `MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID` (каждый называет запись своего файлового кольца) и настройки почты `SMTP_HOST`, `SMTP_USER` и `MAIL_FROM` (`SMTP_PORT` по умолчанию 587, `SMTP_SECURITY` по умолчанию `starttls`). Backend получает ключ CSRF, все три кольца MFA и SMTP; outbox worker получает только кольцо доставки почты и SMTP, потому что отправляет письма MFA.
  - Положите ключ подписи RS256 в `./.secrets/jwt_rs256.pem` (монтируется как `/app/.secrets/jwt_rs256.pem`; gateway и file-processor (только Temporal) получают публичные ключи из `http://backend:8000/.well-known/jwks.json`; file-processor также читает парный `./.secrets/jwt_rs256.pub.pem` как запасной). Backend работает от UID 10001, поэтому приватный ключ должен быть доступен этому пользователю на чтение (например, владелец `10001`, режим `0400`). Вне development backend останавливается при старте с ошибкой `Failed to load JWT_PRIVATE_KEY_PATH`, если файл отсутствует или недоступен, а `/health/ready` отвечает 503, пока ключ подписи недоступен.
  - Путь к файлу bootstrap-пароля PostgreSQL передайте через `POSTGRES_PASSWORD_SOURCE_FILE`. Runtime URL используют `pgbouncer:5432`, а migration URL напрямую `postgres:5432`, без transaction pooler. Не передавайте runtime-сервисам учётные данные мигратора или bootstrap.
  - Задайте `PUBLIC_HOSTNAME`: публичное имя хоста без схемы и порта. Его обслуживает Caddy, а проверка хоста в backend (`ALLOWED_HOSTS`) принимает его вместе с внутренними именами `backend`, `caddy`, `localhost` и `127.0.0.1`. Caddy и gateway передают публичный заголовок `Host` без изменений, поэтому любое другое публичное имя получит 400.
  - Задайте `GATEWAY_TRUSTED_PROXIES` и `WS_HUB_TRUSTED_PROXIES`: адрес Caddy в сети `public` (например, подсеть `public` из `UE_PUBLIC_NET_SUBNET`, по умолчанию `10.210.12.0/24`, или `/32` самого Caddy, если вы фиксируете его адрес). Без них gateway и ws-hub принимают Caddy за каждого клиента, и все пользователи делят один лимит (100 запросов/с на gateway, 120 WebSocket-апгрейдов в минуту на ws-hub). Пока любая из переменных не задана, рендер Compose завершается ошибкой. `TRUSTED_PROXIES` остаётся отдельным списком для backend.
  - Сгенерируйте материал внутреннего TLS и задайте `INTERNAL_TLS_SOURCE_DIR` (см. [Внутренний TLS для production Compose](#внутренний-tls-для-production-compose)).
  - Затем запускайте `docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml up -d`, явно задав `FRONTEND_ORIGIN` и `FRONTEND_ORIGINS`; Go overlay обязателен, потому что Caddy направляет API и WebSocket-трафик через gateway/ws-hub, а TLS overlay обязателен, потому что эти сервисы работают в production-режиме (см. [ADR-058](adr/ADR-058-production-internal-tls.md)).
  - Порядок файлов Compose важен: `docker-compose.prod-tls.yml` идёт четвёртым, сразу после `docker-compose.prod.yml`. Docker Compose 5.6 игнорирует `!reset` в третьем и последующих `-f`-файлах, поэтому `docker-compose.prod-tls.yml` задаёт окружение Go-сервисов целиком через `!override`, а не удаляет переменные. Необязательные оверлеи (`docker-compose.observability.yml`, `docker-compose.backup-alerts.yml`, `docker-compose.backup-offhost.yml`) всегда указывайте после `docker-compose.prod-tls.yml`: если поставить `docker-compose.observability.yml` раньше, `WS_HUB_METRICS_ADDR` пропадёт.
- Helm chart читает подключения из заранее созданного Secret `university-connections` (полный список ключей приведён в `charts/university-ecosystem/values.yaml`). Кольцо TOTP — ключ application Secret для backend и migration Job. Активный key ID является прямым несекретным значением chart. Оба не-auth worker не получают эти настройки. В staging и production обязательно задайте `applicationSecrets.existingSecret`. Этот Secret должен содержать JWT/RSA-ключи, отдельные HMAC/интеграционные секреты, S3 credentials (ключи `minio-access-key`/`minio-secret-key`) и Temporal API key, перечисленные там же. Staging/production-render отклоняет plaintext S3, Temporal, gRPC и OTLP. Так секреты не попадают в Helm release state, а небезопасная конфигурация не доходит до кластера.
- Исходящая почта в Kubernetes: backend и outbox worker берут сервер из `smtp.host`, `smtp.port` (587), `smtp.security` (`starttls` или `ssl`), `smtp.user` и `smtp.from`; в staging и production chart не рендерится без хоста и адреса отправителя. Пароль пользователя `smtp.user` — ключ `smtp-password` application Secret, а не значение chart. Назовите почтовый сервер для NetworkPolicy: его адреса в `smtp.egressCIDRs`, а для релея внутри кластера — `smtp.namespaceSelector` и `smtp.podSelector`. Web Push выключен, пока не задан `webPush.publicKey` (чарт отклоняет всё, кроме целого публичного ключа: `B` и ещё 86 символов, с необязательным завершающим `=`); вместе с ним задайте `webPush.subject` (адрес `mailto:` или `https`-URL) и положите приватный ключ в ключ `vapid-private-key` того же Secret. Deploy-workflow берёт их из переменных (не секретов) GitHub Environment: `SMTP_HOST` и `MAIL_FROM` обязательны для staging и production; `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `VAPID_PUBLIC_KEY` и `VAPID_SUBJECT` необязательны. `SMTP_EGRESS_CIDRS` (через запятую) обязательна, если блок `smtp` файла значений `HELM_VALUES_FILE` сам не называет почтовый сервер.
- Объектное хранилище в Kubernetes: outbox worker получает те же настройки `STORAGE_*` и файлы S3-ключей, что и backend. MinIO внутри кластера (`backend.config.storageS3EndpointURL` называет сервис одним словом или в namespace релиза) должен иметь label `app.kubernetes.io/name=minio` и явный порт в URL; внешний endpoint должен использовать TCP 443.

В Kubernetes chart передаёт значения Secret backend, обоим worker, migration Job,
partition-maintenance CronJob, gateway, ws-hub, file-processor и (когда включён)
встроенному Temporal как projected files. Каждый workload получает
только используемые им ключи в `items`; файлы доступны по пути
`/run/secrets/<secret-name>/<key>` через read-only mount с режимом `0440`.
Переменные `*_FILE` указывают на эти пути; `JWT_PRIVATE_KEY_PATH` backend также указывает на файл ключа в этом mount. Приложения читают настроенные файлы
при старте; отсутствующий или некорректный настроенный файл завершает запуск
ошибкой, без перехода к plain environment fallback. Существующие plain env
настройки остаются поддержаны в Compose. После обновления Secret используйте
контролируемый restart/rollout, чтобы процессы загрузили новые значения.

Для PostgreSQL scaler KEDA `TriggerAuthentication` берёт параметр `connection`
из Secret, заданного `connections.existingSecret`, по ключу
`connections.kedaPostgresqlURLKey`.

## Production-деплой через Compose (один хост)

Поддерживаемый production-стенд на одном хосте рендерится и запускается одной
командой (оверлей TLS из [ADR-058](adr/ADR-058-production-internal-tls.md) идёт четвёртым, сразу после `docker-compose.prod.yml`; необязательные оверлеи добавляются после него):

```bash
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml up -d
```

Используйте Docker Compose v5.6 или новее (на этой версии репозиторий рендерит
конфигурацию в тестах). Сохраняйте этот порядок файлов. Compose 5.6 игнорирует `!reset` в третьем и
последующих файлах `-f`, поэтому `docker-compose.prod.yml` заменяет окружение
backend через `environment: !override`, а не сбрасывает открытые секреты базового
файла и `SPICEDB_INSECURE=true`. Переменная, которую overlay после него добавляет в
`backend.environment`, возвращается в это окружение, поэтому не кладите туда секреты.
`tests/test_production_compose_deployment.py` рендерит именно эту команду и падает,
если у какого-либо сервиса открытый секрет остаётся рядом с двойником `*_FILE` или
backend теряет несекретную настройку базового файла.

Необязательные оверлеи (`-f docker-compose.observability.yml`,
`-f docker-compose.backup-alerts.yml`, `-f docker-compose.backup-offhost.yml`)
всегда ставьте после `-f docker-compose.prod-tls.yml`: `docker-compose.prod-tls.yml`
заменяет окружение `ws-hub` через `environment: !override`, поэтому
`docker-compose.observability.yml` перед `docker-compose.prod-tls.yml` теряет
`WS_HUB_METRICS_ADDR`.

Compose не отрендерит конфигурацию, пока не заданы входы ниже, поэтому для первого
запуска нужны все, кроме файлов с пометкой «только Temporal»: они нужны при запуске
с `--profile temporal`.

### Входы и как их создать

| Вход | Что это | Должен совпадать с |
| --- | --- | --- |
| `.env` (корень репозитория) | Источник интерполяции Compose; базовый файл требует 15 ключей, даже если production-файл сбрасывает их для Python-сервисов: `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `NOTIFICATIONS_DATABASE_URL`, `SECRET_KEY`, `REDIS_PASSWORD`, `REVOCATION_REDIS_PASSWORD`, `NATS_PASSWORD`, `POSTGRES_PASSWORD`, `UE_SPICEDB_DB_PASSWORD`, `UE_TEMPORAL_DB_PASSWORD`, `SPICEDB_PRESHARED_KEY`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `INTERNAL_HMAC_SECRET`, `WS_HUB_INTERNAL_SECRET` | см. ниже |
| Файлы секретов `*_SOURCE_FILE` | По файлу на каждую запись блока `secrets:` в `docker-compose.prod.yml`; хранятся вне репозитория | см. ниже |
| `.secrets/jwt_rs256.pem` | Приватный ключ RS256, монтируется в backend; должен читаться под UID 10001 | публичный ключ ниже |
| `.secrets/jwt_rs256.pub.pem` | Соответствующий публичный ключ, монтируется в file-processor (только Temporal) | PEM выше |
| `.secrets/temporal_api_key` | Долгоживущий токен `default:write` для file-processor, подписанный PEM выше (`kid` `primary`, audience `temporal`); обновите до истечения срока (только Temporal) | PEM выше |
| `profile.toml` в `.temporal-bootstrap/` | Админ-профиль Temporal с пятиминутным токеном `default:admin`; создаёт namespace `default` и читается только `temporal-namespace-init`. В секции `[profile.default.tls]` должно быть `disabled = false`: оверлей TLS отдаёт frontend по TLS, а профиль с отключённым TLS заставляет инициализатор завершиться ошибкой (только Temporal) | PEM выше |
| `PUBLIC_HOSTNAME`, `ACME_EMAIL` | Имя хоста, которое обслуживает Caddy (без схемы и порта), и контактный адрес для сертификата (в домене должна быть точка). Оба обязательны: со значениями для разработки у Caddy нет пригодного сертификата | |
| `FRONTEND_ORIGIN`, `FRONTEND_ORIGINS`, `TRUSTED_PROXIES` | Публичные origin и CIDR Caddy/gateway (по умолчанию три подсети сетей Compose) | |
| `GATEWAY_TRUSTED_PROXIES`, `WS_HUB_TRUSTED_PROXIES` | Адрес Caddy в сети `public` (её подсеть, по умолчанию `10.210.12.0/24`), чтобы лимиты gateway и ws-hub видели реальные адреса клиентов | |
| `INTERNAL_TLS_SOURCE_DIR` | Каталог с внутренним CA и сертификатами сервисов из `scripts/generate_internal_tls.py` (см. [Внутренний TLS для production Compose](#внутренний-tls-для-production-compose)); нужен оверлею TLS | |
| `MVP_TENANT_ID`, `MVP_TENANT_NAME`, `MVP_TENANT_SLUG` | Единственная организация этого развёртывания, см. [Tenant](#tenant-организация) | |
| `MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID`, `MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID`, `MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID`, `MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID` | Несекретные ID; каждый называет запись своего файла-кольца | запись кольца |
| `SMTP_HOST`, `SMTP_USER`, `MAIL_FROM` | Исходящая почта (`SMTP_PORT` 587 и `SMTP_SECURITY=starttls` по умолчанию) | |
| `SPICEDB_ENDPOINT`, `EVENT_FILE_SCANNER_HOST` | SpiceDB с TLS и доступный clamd; стенд их не поднимает | |

Файлы секретов и дублирующие их значения `.env` должны совпадать: Python-сервисы
читают файлы, а Compose передаёт те же значения Valkey, NATS, SpiceDB, Temporal,
SeaweedFS и части Go-сервисов обычными переменными (секреты PostgreSQL, HMAC и
ws-hub читаются из файловых секретов Compose, а `.env` удовлетворяет интерполяции
Compose):

| Переменная файла | Должна совпадать с |
| --- | --- |
| `SECRET_KEY_SOURCE_FILE` | `SECRET_KEY` |
| `INTERNAL_HMAC_SECRET_SOURCE_FILE` | `INTERNAL_HMAC_SECRET` (в production-стеке backend, notifications-worker, outbox-worker, migrations, gateway (также как `FILE_PROCESSING_CAPABILITY_SECRET_FILE`) и file-processor (как `FP_PROCESSING_CAPABILITY_SECRET_FILE`) читают файл `internal_hmac_secret`; запись в `.env` нужна только для интерполяции Compose, ни один контейнер её не получает) |
| `WS_HUB_INTERNAL_SECRET_SOURCE_FILE`, `INTERNAL_AUTH_TOKEN_SOURCE_FILE` | `WS_HUB_INTERNAL_SECRET`: одно значение в трёх местах (оба файла и `.env`). backend и ws-hub читают оба файла как файловые секреты, поэтому расходиться друг с другом не могут; запись в `.env` нужна, чтобы Compose отрисовал стенд, но ни один контейнер её не получает. Генератор записывает во все три места одно значение; если файлы заменить вручную, оставьте их равными `.env` |
| `SPICEDB_PRESHARED_KEY_SOURCE_FILE` | `SPICEDB_PRESHARED_KEY` |
| `NATS_AUTH_TOKEN_SOURCE_FILE` | `NATS_PASSWORD` |
| `POSTGRES_PASSWORD_SOURCE_FILE`, `UE_SPICEDB_DB_PASSWORD_SOURCE_FILE`, `UE_TEMPORAL_DB_PASSWORD_SOURCE_FILE` | `POSTGRES_PASSWORD`, `UE_SPICEDB_DB_PASSWORD`, `UE_TEMPORAL_DB_PASSWORD` (`POSTGRES_PASSWORD` в `.env` нужна только для интерполяции базового файла — контейнеры PostgreSQL читают файл `postgres_password`, тогда как `UE_SPICEDB_DB_PASSWORD` и `UE_TEMPORAL_DB_PASSWORD` передаются SpiceDB и Temporal из `.env`) |
| `UE_APP_DB_PASSWORD_SOURCE_FILE`, `UE_WORKER_DB_PASSWORD_SOURCE_FILE`, `UE_MIGRATOR_DB_PASSWORD_SOURCE_FILE` | пароли внутри `DATABASE_URL_SOURCE_FILE`, `NOTIFICATIONS_DATABASE_URL_SOURCE_FILE`, `MIGRATION_DATABASE_URL_SOURCE_FILE` |
| `CACHE_REDIS_URL_SOURCE_FILE`, `RATE_LIMIT_STORAGE_URI_SOURCE_FILE` | `redis://:<REDIS_PASSWORD>@valkey:6379/0` и `/1` |
| `REVOCATION_REDIS_URL_SOURCE_FILE` | `redis://:<REVOCATION_REDIS_PASSWORD>@revocation-valkey:6379/0` |
| `STORAGE_S3_ACCESS_KEY_ID_SOURCE_FILE`, `STORAGE_S3_SECRET_ACCESS_KEY_SOURCE_FILE` | `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` |

Остальным файлам секретов пара не нужна: `AUDIT_LOG_SECRET_SOURCE_FILE`,
`TOKEN_HMAC_SECRET_SOURCE_FILE`, `IDEMPOTENCY_HMAC_SECRET_SOURCE_FILE`,
`CSRF_HMAC_SECRET_SOURCE_FILE`, `MFA_TOTP_ENCRYPTION_KEYS_SOURCE_FILE`,
`MFA_EMAIL_OTP_HMAC_KEYS_SOURCE_FILE`, `MFA_EMAIL_DELIVERY_KEKS_SOURCE_FILE`,
`MFA_TRUSTED_DEVICE_HMAC_KEYS_SOURCE_FILE`, `UE_BACKUP_DB_PASSWORD_SOURCE_FILE`,
`SMTP_PASSWORD_SOURCE_FILE` и `VAPID_PRIVATE_KEY_SOURCE_FILE`, который может быть
пустым, пока Web Push выключен.

Скрипт ниже создаёт все файлы со случайными значениями (запускайте из корня
репозитория на Linux-хосте с `openssl`; замените имя хоста, почту и адрес
SpiceDB и запишите настоящий пароль в
`smtp_password`). Это отправная точка, а не менеджер секретов: перенесите файлы в
своё хранилище и не отправляйте `.env` и `.secrets/` в систему контроля версий.

```bash
set -eu
umask 077
S=${S:-/etc/university/secrets}   # outside the repository
HOST=campus.example.org
mkdir -p "$S" .secrets .temporal-bootstrap

rand()   { openssl rand -base64 96 | tr -dc 'A-Za-z0-9' | cut -c1-"${1:-48}"; }  # URL-safe, no escaping needed
b64url() { openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'; }                # 32 random bytes, unpadded
fernet() { openssl rand -base64 32 | tr '+/' '-_' | tr -d '\n'; }                 # Fernet key
put()    { printf '%s' "$2" > "$S/$1"; }
dburl()  { printf 'postgresql+asyncpg://%s@%s/university' "$1" "$2"; }  # $1 = login, $2 = host:port

# Values that appear twice: once in `.env` (Compose interpolation and the Go
# services) and once in a secret file (the Python services). Generate each once.
SECRET_KEY=$(rand 64);                 INTERNAL_HMAC_SECRET=$(rand 64)
WS_HUB_INTERNAL_SECRET=$(rand 64)      # also internal_auth_token and ws_hub_internal_secret
SPICEDB_PRESHARED_KEY=$(rand 48);      NATS_PASSWORD=$(rand 32)
REDIS_PASSWORD=$(rand 32);             REVOCATION_REDIS_PASSWORD=$(rand 32)
POSTGRES_PASSWORD=$(rand 32);          UE_SPICEDB_DB_PASSWORD=$(rand 32)
UE_TEMPORAL_DB_PASSWORD=$(rand 32);    UE_APP_DB_PASSWORD=$(rand 32)
UE_WORKER_DB_PASSWORD=$(rand 32);      UE_MIGRATOR_DB_PASSWORD=$(rand 32)
MINIO_ROOT_USER=$(rand 20);            MINIO_ROOT_PASSWORD=$(rand 40)

# Secret files, one per *_SOURCE_FILE variable of docker-compose.prod.yml.
put secret_key "$SECRET_KEY"
put internal_hmac_secret "$INTERNAL_HMAC_SECRET"
put ws_hub_internal_secret "$WS_HUB_INTERNAL_SECRET"
put internal_auth_token "$WS_HUB_INTERNAL_SECRET"  # must equal ws_hub_internal_secret
put spicedb_preshared_key "$SPICEDB_PRESHARED_KEY"
put nats_auth_token "$NATS_PASSWORD"
put postgres_password "$POSTGRES_PASSWORD"
put ue_spicedb_db_password "$UE_SPICEDB_DB_PASSWORD"
put ue_temporal_db_password "$UE_TEMPORAL_DB_PASSWORD"
put ue_app_db_password "$UE_APP_DB_PASSWORD"
put ue_worker_db_password "$UE_WORKER_DB_PASSWORD"
put ue_migrator_db_password "$UE_MIGRATOR_DB_PASSWORD"
put ue_backup_db_password "$(rand 32)"  # логин бэкапа только на чтение
put database_url "$(dburl "ue_app:$UE_APP_DB_PASSWORD" pgbouncer:5432)"
put notifications_database_url "$(dburl "ue_worker:$UE_WORKER_DB_PASSWORD" pgbouncer:5432)"
put migration_database_url "$(dburl "ue_migrator:$UE_MIGRATOR_DB_PASSWORD" postgres:5432)"
put cache_redis_url "redis://:$REDIS_PASSWORD@valkey:6379/0"
put rate_limit_storage_uri "redis://:$REDIS_PASSWORD@valkey:6379/1"
put revocation_redis_url "redis://:$REVOCATION_REDIS_PASSWORD@revocation-valkey:6379/0"
put storage_s3_access_key_id "$MINIO_ROOT_USER"          # must equal MINIO_ROOT_USER
put storage_s3_secret_access_key "$MINIO_ROOT_PASSWORD"  # must equal MINIO_ROOT_PASSWORD
put audit_log_secret "$(rand 64)";         put token_hmac_secret "$(rand 64)"
put idempotency_hmac_secret "$(rand 64)";  put csrf_hmac_secret "$(rand 64)"
put mfa_totp_encryption_keys "totp1:$(fernet)"
put mfa_email_otp_hmac_keys "otp1:$(b64url)"
put mfa_email_delivery_keks "kek1:$(b64url)"
put mfa_trusted_device_hmac_keys "trusted1:$(b64url)"
put smtp_password "<password of your SMTP account>"
# Empty while Web Push is off.
: > "$S/vapid_private_key"

# RS256 signing key (backend) and public key (file processor), then the two
# Temporal credentials the stack mounts from the host.
openssl genrsa -out .secrets/jwt_rs256.pem 4096
openssl rsa -in .secrets/jwt_rs256.pem -pubout -out .secrets/jwt_rs256.pub.pem
b64u() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
jwt() {  # $1 = JSON claims, signed with the RS256 key under kid "primary"
  h=$(printf '{"alg":"RS256","kid":"primary","typ":"JWT"}' | b64u); p=$(printf '%s' "$1" | b64u)
  printf '%s.%s.%s' "$h" "$p" "$(printf '%s.%s' "$h" "$p" | openssl dgst -sha256 -sign .secrets/jwt_rs256.pem | b64u)"
}
now=$(date +%s)
printf '%s' "$(jwt "{\"sub\":\"file-processor-service\",\"aud\":\"temporal\",\"iat\":$now,\"exp\":$((now + 31536000)),\"jti\":\"$(rand 32)\",\"permissions\":[\"default:write\"]}")" > .secrets/temporal_api_key

# `.env` is the Compose interpolation source. Every key below is required, even
# those the production overlay resets for the Python services.
cat > .env <<ENV
PUBLIC_HOSTNAME=$HOST
ACME_EMAIL=ops@example.org
FRONTEND_ORIGIN=https://$HOST
FRONTEND_ORIGINS=https://$HOST
TRUSTED_PROXIES=10.210.12.0/24,10.210.11.0/24,10.210.10.0/24
GATEWAY_TRUSTED_PROXIES=10.210.12.0/24
WS_HUB_TRUSTED_PROXIES=10.210.12.0/24
INTERNAL_TLS_SOURCE_DIR=/etc/university/tls
MVP_TENANT_ID=$(cat /proc/sys/kernel/random/uuid)
MVP_TENANT_NAME="Example University"
MVP_TENANT_SLUG=example
SECRET_KEY=$SECRET_KEY
INTERNAL_HMAC_SECRET=$INTERNAL_HMAC_SECRET
WS_HUB_INTERNAL_SECRET=$WS_HUB_INTERNAL_SECRET
SPICEDB_PRESHARED_KEY=$SPICEDB_PRESHARED_KEY
NATS_PASSWORD=$NATS_PASSWORD
REDIS_PASSWORD=$REDIS_PASSWORD
REVOCATION_REDIS_PASSWORD=$REVOCATION_REDIS_PASSWORD
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
UE_SPICEDB_DB_PASSWORD=$UE_SPICEDB_DB_PASSWORD
UE_TEMPORAL_DB_PASSWORD=$UE_TEMPORAL_DB_PASSWORD
MINIO_ROOT_USER=$MINIO_ROOT_USER
MINIO_ROOT_PASSWORD=$MINIO_ROOT_PASSWORD
DATABASE_URL=$(cat "$S/database_url")
NOTIFICATIONS_DATABASE_URL=$(cat "$S/notifications_database_url")
MIGRATION_DATABASE_URL=$(cat "$S/migration_database_url")
MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID=totp1
MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID=otp1
MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID=kek1
MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID=trusted1
SMTP_HOST=smtp.example.org
SMTP_USER=mailer@example.org
MAIL_FROM=no-reply@example.org
SPICEDB_ENDPOINT=grpcs://spicedb.example.org:443
EVENT_FILE_SCANNER_HOST=clamd.example.org
ENV
# One <NAME>_SOURCE_FILE line per secret file: secret `smtp_password` -> SMTP_PASSWORD_SOURCE_FILE.
for f in "$S"/*; do
  printf '%s_SOURCE_FILE=%s\n' "$(basename "$f" | tr a-z A-Z)" "$f"
done >> .env

# Temporal namespace bootstrap profile: an admin token valid for five minutes.
# Run this last block again right before `up -d` if the profile may have expired.
now=$(date +%s)
printf "[profile.default]\naddress = '127.0.0.1:7233'\nnamespace = 'default'\napi_key = '%s'\n[profile.default.tls]\ndisabled = false\n" \
  "$(jwt "{\"sub\":\"temporal-namespace-bootstrap\",\"aud\":\"temporal\",\"iat\":$now,\"exp\":$((now + 300)),\"jti\":\"$(rand 32)\",\"permissions\":[\"default:admin\"]}")" \
  > .temporal-bootstrap/profile.toml
```

После этого дайте контейнерам доступ на чтение. Контейнеры backend, notifications,
outbox и migrations работают под UID 10001, инициализаторы PostgreSQL под 999,
PgBouncer под 70 (см. заголовок `docker-compose.prod.yml`), а gateway, ws-hub и
file-processor под 65532 и читают `internal_hmac_secret`, `ws_hub_internal_secret` и
`internal_auth_token`; с POSIX ACL:
`setfacl -m u:10001:r "$S"/* .secrets/jwt_rs256.pem`,
`setfacl -m u:10001:x .secrets`, `setfacl -m u:65532:r
"$S"/internal_hmac_secret "$S"/ws_hub_internal_secret "$S"/internal_auth_token`,
`setfacl -m u:999:r
"$S"/postgres_password "$S"/ue_*_db_password`, `setfacl -m u:70:r
"$S"/ue_app_db_password "$S"/ue_worker_db_password` и право выполнения (`x`) для
этих UID на `"$S"` и каждый родительский каталог. С `--profile temporal` сервис
`file-processor` (UID 65532) также читает `.secrets/jwt_rs256.pub.pem` и
`.secrets/temporal_api_key`, а `temporal-namespace-init` (UID 1000) читает
`.secrets/temporal_api_key` и `.temporal-bootstrap/profile.toml`; добавьте
`setfacl -m u:65532:r .secrets/jwt_rs256.pub.pem .secrets/temporal_api_key`,
`setfacl -m u:1000:r .secrets/temporal_api_key .temporal-bootstrap/profile.toml`,
`setfacl -m u:65532:x .secrets` и
`setfacl -m u:1000:x .secrets .temporal-bootstrap` (плюс право выполнения (`x`)
на родительские каталоги). Проверьте ключ под UID 10001 до
первого запуска (`test -r`): вне development нечитаемый `.secrets/jwt_rs256.pem`
завершает старт ошибкой `RuntimeError` (`Failed to load JWT_PRIVATE_KEY_PATH`);
в development backend пишет предупреждение и откатывается на `SECRET_KEY`.

### Tenant (организация)

Без активной строки tenant никто не может зарегистрироваться или войти: row-level
security скрывает всех пользователей (ADR-053). `docker-compose.prod.yml`
требует `MVP_TENANT_ID` для backend, обоих worker и `migrations`, а сервис
`migrations` после Alembic под логином мигратора запускает
`python -m app.services.tenant_bootstrap`. Он вставляет строку из `MVP_TENANT_NAME`
и `MVP_TENANT_SLUG`, если её нет, не трогает существующую активную строку и
завершается ошибкой, если строка неактивна или slug принадлежит другому tenant
(API никогда не создаёт и не реактивирует tenant). Выберите UUID один раз и
сохраните его; `MVP_TENANT_SLUG` — от 1 до 64 строчных букв, цифр или дефисов.
Helm chart принимает тот же UUID в `backend.config.mvpTenantId` и передаёт его как
`MVP_TENANT_ID` backend и обоим worker: пустое значение означает «не задано», как
в Compose, любое другое должно быть UUID в каноническом виде. Chart не создаёт
строку tenant: она должна существовать и быть активной до деплоя, иначе никто не
сможет зарегистрироваться или войти.

Workflow деплоя берёт UUID из переменной `MVP_TENANT_ID` GitHub Environment и
передаёт её в `.github/scripts/deploy-helm.sh` через `env:`, а скрипт — chart'у.
Это идентификатор, а не секрет: задайте её как Variable (не Secret) в Environment
`production`, например `gh variable set MVP_TENANT_ID --env production`. Для
production значение обязательно: если переменная не задана или не является UUID в
каноническом виде, деплой останавливается с ошибкой, которая называет
`MVP_TENANT_ID`, ещё до установки инструментов, получения доступа к кластеру и
любого вызова `helm` и `kubectl`. В staging и development пустое или неверное
значение даёт только предупреждение, и релиз выкатывается без tenant. Скрипт
проверяет только формат; наличие активной строки в `tenants` проверяет оператор.
Первого администратора создайте после запуска стенда:

```bash
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml \
  run --rm -e ADMIN_PASSWORD backend python -m app.cli db create-admin --email admin@example.org --full-name "Campus Admin"
```

### Ссылки, origin и хранилище

- `APP_BASE_URL` (ссылки сброса пароля и смены e-mail, URL клика по push) по умолчанию
  равен `https://${PUBLIC_HOSTNAME}`; задавайте его только для другого публичного
  origin. Явное значение должно быть публичным origin с `https://`, иначе API не
  запустится, а CORS в production больше не допускает `http://localhost:5173`.
- Загрузки идут в встроенный S3-совместимый сервис `minio` (`STORAGE_BACKEND=minio`,
  bucket `uploads`, URL объектов под `https://${PUBLIC_HOSTNAME}/api/v1/img`, если
  `STORAGE_S3_BASE_URL` не переопределён). Именно это хранилище читает парный
  snapshot БД и объектов, поэтому восстановление охватывает загрузки; см.
  [runbook резервного копирования](runbooks/database-backup-restore.md#production-compose-stack).
  Пара ключей берётся из двух файлов `STORAGE_S3_*_SOURCE_FILE`. С оверлеем TLS хранилище
  отвечает только по HTTPS: backend и outbox worker обращаются к `https://minio:9000` и
  проверяют его по внутреннему CA (`AWS_CA_BUNDLE`).
- Каждый долгоживущий сервис перезапускается политикой `unless-stopped`, поэтому
  перезагрузка хоста или убийство по памяти не оставляют стенд наполовину остановленным.
- Backend экспортирует трейсы только во встроенный Tempo: его OTLP-приёмник отклоняет
  логи и метрики, поэтому в production overlay `ENABLE_OTEL_LOGS` и
  `ENABLE_OTEL_METRICS` равны `false`. Включайте их только вместе с коллектором,
  который их принимает. Контейнеру backend с read-only корнем задан `HOME=/tmp`
  (tmpfs), чтобы у управляющего сокета Gunicorn было доступное для записи место.

### Запуск и проверка

Temporal и file-processor, единственный его пользователь, запускаются по запросу:
добавьте к команде `--profile temporal` (и ко всем следующим `ps` и `down`) и
задайте в `.env` `FILE_PROCESSING_ENABLED=true`. Без них стек полный и здоровый;
серверное изменение размера изображений (`POST /api/v1/files/process/sync`, ни
одна страница сайта им не пользуется) отвечает
`503 {"error":"file_processing_disabled"}`. После обновления с выпуска, где они
стартовали по умолчанию, старые контейнеры продолжают работать, пока вы их не
остановите:
`docker compose --profile prod --profile temporal <те же файлы> stop file-processor temporal temporal-admin-tools temporal-ui`.

Сначала создайте файлы внутреннего TLS (шаг 1 раздела
[Внутренний TLS для production Compose](#внутренний-tls-для-production-compose)) и укажите их каталог в `INTERNAL_TLS_SOURCE_DIR`. Если нужен Temporal, создайте
`profile.toml` в `.temporal-bootstrap/` (последний блок скрипта) прямо перед первым
запуском: токен живёт пять минут, а просроченный заставляет
`temporal-namespace-init` завершиться ошибкой, из-за чего file-processor не
стартует. Затем выполните команду выше, дождитесь завершения `migrations` (с
Temporal также `temporal-namespace-init`) со статусом 0 и состояния healthy у
остальных сервисов
(`docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml ps`)
и проверьте `https://<PUBLIC_HOSTNAME>/healthz` через Caddy. Первый запуск PostgreSQL
выполняет `initdb` и на медленном диске может занять время: healthcheck даёт две
минуты, прежде чем считать неудачи.

### Обслуживание партиций

API и worker входят под `ue_app` и не могут создавать партиции; это умеет только
сервис `migrations` под логином мигратора, а Compose после первого запуска его не
планирует. Baseline-миграция уже содержит помесячные партиции секционированных
таблиц до 2028-05; шаг обслуживания добавляет текущий и следующий месяц и удаляет
партиции старше `PARTITION_RETENTION_DAYS` (по умолчанию 365). Запускайте его из
cron хоста раз в сутки (Helm CronJob использует `30 3 * * *` UTC) и после каждого
обновления, из корня репозитория:

```bash
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml run --rm -T migrations python -m app.services.partition_manager
```

Если запусков нет, вставки с датой позже 2028-05 падают в таблицах без default-партиции,
например в журнале аудита `data_access_logs`. `-T` нужен, потому что у cron нет
терминала.

### Резервные копии базы данных

Production-файл сам делает резервные копии каждые 12 часов, в 02:00 и 14:00 по московскому
времени, с той же частотой, что и Helm CronJob (решения владельца 2026-12-20 и
2026-12-22). Sidecar `db-backup` из того же закреплённого образа, что и `postgres`, делает
дампы базы приложения, SpiceDB и обеих баз Temporal; `backup-agent` копирует загруженные
файлы из `minio`. На сервере хранятся 14 последних копий (7 суток); cron на хосте и новые
пакеты не нужны. Значения по умолчанию меняются через `DB_BACKUP_TIMES` (`02:00 14:00`),
`DB_BACKUP_TIMEZONE` (`Europe/Moscow`) и `DB_BACKUP_KEEP` (`14`).

Sidecar входит под `ue_backup` — ролью только на чтение, которую `postgres-roles-init`
создаёт по файлу секрета `ue_backup_db_password` (`UE_BACKUP_DB_PASSWORD_SOURCE_FILE`,
обязателен). **На уже работающем сервере создайте этот файл и переменную до следующего
`up`:** без них стек не рендерится. Используйте буквы и цифры, например
`openssl rand -hex 24`.

`docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml ps db-backup backup-agent`
показывает состояние. `unhealthy` значит, что какая-то часть не сохранялась 13 часов;
причина — строка `ERROR:` в `logs db-backup backup-agent`. Возраст и результат каждой части
отдаются метриками Prometheus с алертами `BackupStale`, `BackupFailed` и
`BackupMetricsMissing`; их проверяет только `docker-compose.observability.yml`.
Письмо о несделанной копии отправляется, только если добавить
`docker-compose.backup-alerts.yml` и задать `BACKUP_ALERT_EMAIL`
([письма об ошибках](runbooks/database-backup-restore.md#e-mail-alerts)). Если база или
бакет резко опустели (нет строк или объектов, либо осталось меньше половины), новая копия
не принимается, старые не удаляются; после намеренного удаления его подтверждают вручную —
[отклонённая копия](runbooks/database-backup-restore.md#a-refused-backup).

Копии лежат на том же хосте, что и данные: потеря хоста или `down -v` уничтожает и то и
другое. Чтобы копировать их наружу, добавьте `docker-compose.backup-offhost.yml` со своим
S3-совместимым хранилищем (по умолчанию выключено) или копируйте вручную. Порядок
восстановления, возможные расхождения между частями, хранение, внешняя копия и проверка
restore drill:
[runbook резервного копирования](runbooks/database-backup-restore.md#compose-database-backup-sidecar).

## Локальный Docker: режимы ресурсов

Обычный `.\start-docker.ps1` (и `-Build`/`-Rebuild`) остаётся полным production-like
стендом и запускает весь `docker-compose.full.yml`, кроме Temporal и
file-processor: их добавляет `-Temporal`. Для ноутбука или ограниченного Docker
Desktop используйте явный opt-in режим:

```powershell
.\start-docker.ps1 -Core        # или -Lean
.\start-docker.ps1 -Core -Build
```

Core-режим использует тот же проверенный Compose-файл, но запускает только
приложение и необходимые зависимости: PostgreSQL, Valkey, NATS, объектное
хранилище SeaweedFS, SpiceDB, backend, frontend, gateway, ws-hub, workers и Caddy.
Temporal и file-processor в него не входят (`-Core` и `-Temporal` исключают друг
друга). Он останавливает уже работающие контейнеры Temporal,
`partition-maintenance`, `docker-log-proxy` и observability
(`redis-exporter`, Grafana, Prometheus, Tempo, Loki, Alloy
и их probe-контейнеры) без удаления образов или именованных томов,
поэтому возврат к полному режиму безопасен. Health-check и Prometheus target
проверки для намеренно не запущенных сервисов не выполняются. Core-режим
предназначен только для локального resource-constrained запуска и не изменяет
production Compose/Helm defaults или CI quality gates.

### Ротация MFA-ключей через External Secrets Operator

Production-деплой ожидает установленный External Secrets Operator и переменную
GitHub Environment `APPLICATION_EXTERNAL_SECRET_NAME`. Указанный
`ExternalSecret` должен находиться в `K8S_NAMESPACE`, иметь
`spec.target.name`, равный `APPLICATION_SECRETS_NAME`, и публиковать Secret с
именами ключей из `applicationSecrets.keys`. Роль деплоя должна иметь
`get/patch` для `externalsecrets.external-secrets.io`; Helm Secret storage
требует `get/list/watch/create/update/patch/delete`; каждый ресурс, фактически
отрендеренный выбранными values, требует
`get/list/watch/create/update/patch/delete`.
Наблюдение за Deployment дополнительно требует `get/list/watch/patch`.
Workflow проверяет эти права до мутаций и принудительно запускает reconciliation,
ждёт condition `Ready`, новое `status.refreshTime` и изменение
`resourceVersion` целевого Secret. До upgrade он проверяет имена Secret и
необходимые наборы ключей из отрендеренного `deploymentContract`.

Порядок безопасной ротации:

1. В хранилище секретов сначала опубликуйте перекрывающиеся кольца
   `MFA_EMAIL_OTP_HMAC_KEYS`, `MFA_EMAIL_DELIVERY_KEKS` и
   `MFA_TRUSTED_DEVICE_HMAC_KEYS`: новый ключ становится active, предыдущий
   остаётся доступен для проверки или расшифровки. В application Secret должны
   измениться `MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID`,
   `MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID` и
   `MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID`.
2. Настройте обязательный путь к проверенному скрипту
   `MFA_OVERLAP_SMOKE_SCRIPT=.github/deployment-smoke/mfa-key-overlap.sh`, HTTPS
   endpoints `MFA_SMOKE_BASE_URL` и `MFA_SMOKE_MAILBOX_URL`, а также secrets
   окружения `MFA_SMOKE_EMAIL`, `MFA_SMOKE_PASSWORD` и
   `MFA_SMOKE_MAILBOX_TOKEN`. Mailbox probe должен обрабатывать запрос
   `await_email_otp` и возвращать challenge token, шестизначный код, delivery ID
   и время доставки. Пустой, отсутствующий, изменённый, untracked или выходящий
   из разрешённого каталога скрипт отклоняется.
3. Запустите deploy workflow с `rotate-mfa-keys=true`. До ротации он уменьшает
   outbox-worker до нуля и выпускает OTP старым ключом, оставляя зашифрованный
   delivery envelope в очереди. Затем workflow синхронизирует ExternalSecret и
   проверяет не только новое `resourceVersion`, но и переход всех трёх колец:
   каждый active ID обязан измениться и входить в новое кольцо, а предыдущий
   active ID обязан оставаться в post-rotation overlap ring с тем же key
   material. Валидатор сохраняет в закрытом mode-0600 state только SHA-256
   fingerprints и отклоняет одинаковый key material под разными ID, повторное
   использование любого pre-rotation material как нового active и замену
   материала overlap-ключа. Key material, ID и fingerprints не выводятся.
   Workflow восстанавливает outbox-worker, перезапускает backend и
   ограничивает ожидание consumers 90 секундами, чтобы незавершённый
   10-минутный OTP был проверен сразу, до несвязанного Helm/image rollout.
   Outbox-worker
   получает только `MFA_EMAIL_DELIVERY_KEKS`; OTP/trusted signing keys и active
   signing IDs ему не выдаются.
4. Только после успешной проверки старого OTP workflow выполняет атомарный Helm
   upgrade и остальные release gates, затем выпускает, доставляет и проверяет
   OTP новым ключом. Проверка одной только readiness не считается rotation
   smoke.
5. Удаляйте предыдущий OTP-ключ не раньше истечения 10 минут, delivery KEK —
   только после опустошения outbox и DLQ для старого key ID, а trusted-device
   ключ — не раньше максимального срока trusted device (по умолчанию 30 дней).
   После сужения колец повторите reconciliation, rollout и overlap smoke.
   Обычные deploy-запуски оставляют этот input выключенным и не
   требуют фиктивного изменения Secret.

Не используйте фиктивную checksum-аннотацию Pod: ExternalSecret не раскрывает
секретное содержимое Helm, поэтому источником истины служат Ready/refreshTime и
`resourceVersion`, а применение новых значений обеспечивается явным rollout.

- Healthcheck-и остаются внутри контейнеров (`127.0.0.1`), а единственная запись `extra_hosts` — `host.docker.internal`; удалите её в продакшене, если доступ к хосту не нужен.
- Prometheus-метрики выключены по умолчанию в `docker-compose.yml`. Чтобы их включить, установите `ENABLE_METRICS_ENDPOINT=true` **и** задайте собственные, стойкие значения `METRICS_BASIC_AUTH_USERNAME` и `METRICS_BASIC_AUTH_PASSWORD` (docker-compose больше не подставляет плейсхолдеры). Backend теперь падает на старте — или возвращает `503` во время запроса — если метрики включены без учётных данных, за исключением случаев, когда allowlist ограничен петлевыми адресами (`127.0.0.1`, `::1`, `localhost`).
- В `docker-compose.full.yml` и при подключении `docker-compose.observability.yml` метрики backend уже включены. Эти конфигурации Compose и [штатная конфигурация Prometheus](../infrastructure/observability/prometheus.yml) используют фиксированное имя `metrics_scraper`. Передайте `METRICS_BASIC_AUTH_PASSWORD` в Compose: один и тот же пароль получат backend и Prometheus. Настройки для базового Compose из предыдущего пункта не переопределяют это имя.
- В Kubernetes настройте селекторы `networkPolicy.prometheus` под свои поды Prometheus, чтобы они могли опрашивать `backend.metrics.port` (`9104`) и `outboxWorker.metrics.port` (`9105`), либо задайте этим портам `null`, чтобы отключить слушатели.
- Заголовок `Cross-Origin-Resource-Policy` включён по умолчанию (`ENABLE_CORP=true`); для отключения установите `ENABLE_CORP=false`. Значение задаётся через `CORP_VALUE` (по умолчанию `same-site`; также поддерживаются `same-origin` и `cross-origin`).

## Миграции базы данных

- Текущий baseline `202611020000` требует новую пустую PostgreSQL-базу в
  состоянии quiescent. Во время инициализации не допускайте записи приложения,
  работы других миграторов или параллельного изменения схемы. До DDL проверка
  отклоняет дополнительные несистемные схемы и существующие объекты в `public`,
  включая объекты заранее установленных extensions. Допускается штатный пустой
  журнал версий Alembic; проверка не подтверждает структуру произвольной
  существующей relation с именем `alembic_version`. Старая цепочка revisions
  удалена; для базы на этой цепочке поддерживаемого upgrade нет.
  Не выполняйте stamp существующей базы
  на новый baseline. См. [ADR-051](adr/ADR-051-mvp-migration-baseline-squash.md).
- Для баз с `202611020000` примените `202611200001` до запуска обновлённого
  приложения. На время замены приостановите запись подписок и новые Web Push-отправки.
  Дождитесь завершения начатых операций на старых экземплярах API, `outbox-worker`,
  работающем `notifications-worker` и других процессах, записывающих привязки или
  результаты доставки, либо остановите эти процессы. Возобновляйте запись и
  отправки, когда все такие процессы используют новые правила поколения подписки
  и запоздавший результат старого процесса больше не может записаться. Шаг схемы
  обеспечивают сервис `migrations` в Compose и включённый migration Job в Helm;
  завершение работы старых процессов обеспечивает оператор.
- Для баз с `202611200001` примените `202612130001` до запуска обновлённого
  приложения при остановленных процессах записи: ревизия блокирует 18 таблиц
  (`ACCESS EXCLUSIVE`) и через 10 секунд завершается ошибкой, не ожидая дольше.
  Она добавляет CHECK по длине и доменные CHECK, которые объявляют модели
  (ADR-036). Предпроверка называет строки, нарушающие их, и ничего не меняет;
  исправьте строки и повторите. Блокировки снимаются после добавления
  ограничений; затем они проверяются по одному без блокировки чтения и записи,
  а прерванную проверку завершает повторный запуск. Downgrade удаляет только эти
  ограничения.
- Для баз с `202612130001` примените `202612140001` до запуска обновлённого
  приложения. Ревизия добавляет `chat_participants.joined_at` и заполняет её
  временем создания чата, поэтому при выходе владельца группа переходит к
  участнику, вступившему раньше всех, а не к наименьшему user id (ADR-036).
  Колонка добавляется под кратким `ACCESS EXCLUSIVE`, который через 10 секунд
  завершается ошибкой, не ожидая дольше; затем заполнение идёт зафиксированными
  пачками по 1000 строк, и чат продолжает работать. Прежние экземпляры
  приложения работают во время и после обновления: новые участники получают
  `now()` из значения по умолчанию. Downgrade удаляет колонку, правило наследника
  возвращается к наименьшему user id; сначала остановите обновлённое приложение.
- Для баз с `202612220002` примените `202612220003` до запуска обновлённого
  приложения. Ревизия создаёт таблицу `known_login_devices` (отметки устройств,
  с которых уже входили, ADR-063) и на краткое время берёт
  `SHARE ROW EXCLUSIVE` на `users`; прежние экземпляры работают во время и после
  обновления. Downgrade удаляет таблицу, и устройства становятся неизвестными до
  следующего входа; сначала остановите обновлённое приложение.
- Для баз с `202612220005` остановите все экземпляры прежнего релиза, примените
  `202612260001` и следующие за ней ревизии (`alembic upgrade head`
  применяет все) и только потом запускайте новый релиз. **Это не rolling
  upgrade**, и запустить новые экземпляры первыми нельзя: приложение не
  стартует, пока база на другой ревизии. Прежний релиз читает удалённые
  колонки, поэтому после миграции он отвечает ошибкой на вход и на любой запрос,
  который загружает пользователя, новость или событие, а его `outbox-worker`
  падает на сообщениях о новостях и событиях.
  - Ревизия `202612260001` удаляет колонки `embedding` таблиц `events` и `news` вместе с
    индексами, таблицу `vector_chunks` (ADR-064) и колонку
    `user_profiles.cover_url`. Сами новости и события не меняются. Удалённые
    значения теряются: сначала сделайте резервную копию.
  - Compose: остановите `backend`, `outbox-worker` и работающий
    `notifications-worker`, выполните сервис `migrations`, запустите новые
    контейнеры.
  - Helm: migration Job идёт `pre-upgrade`-хуком, пока старые поды ещё
    обслуживают запросы. Действуйте по разделу
    [Обновление работающего Helm-релиза с версии 1.0](#обновление-работающего-helm-релиза-с-версии-10):
    он сначала проверяет values, а потом удаляет Deployment backend и
    `outbox-worker`; не масштабируйте их до нуля.
  - Загруженные ранее обложки профиля остаются в объектном хранилище в
    `covers/`. Они по-прежнему раздаются публично и больше не удаляются вместе с
    аккаунтом, поэтому после обновления удалите этот префикс. На
    production-стенде Compose, задав в shell `MINIO_ROOT_USER`,
    `MINIO_ROOT_PASSWORD` и `INTERNAL_TLS_SOURCE_DIR` значениями из `.env`:

    ```bash
    image=$(sed -n 's/^ *s3ClientImage: "\(.*\)"$/\1/p' charts/university-ecosystem/values.yaml)
    store=$(docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml ps -q minio)
    export RCLONE_CONFIG_STORE_ACCESS_KEY_ID="$MINIO_ROOT_USER"
    export RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY="$MINIO_ROOT_PASSWORD"
    docker run --rm --network "container:$store" \
      -v "$INTERNAL_TLS_SOURCE_DIR/internal-ca.crt:/internal-ca.crt:ro" \
      -e RCLONE_CONFIG_STORE_TYPE=s3 -e RCLONE_CONFIG_STORE_PROVIDER=SeaweedFS \
      -e RCLONE_CONFIG_STORE_ENDPOINT=https://localhost:9000 \
      -e RCLONE_CONFIG_STORE_ACCESS_KEY_ID -e RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY \
      "$image" --ca-cert /internal-ca.crt delete --dry-run store:uploads/covers
    ```

    Команда только перечисляет, что она удалила бы; чтобы удалить, запустите её
    ещё раз без `--dry-run`. С Helm так же удалите префикс `covers/` бакета
    `backend.config.storageS3Bucket` в вашем объектном хранилище.
  - Возврат требует downgrade: остановите новые экземпляры, сохраните отметки
    цепочек аудита ([runbook](runbooks/audit-chain.md#upgrade-and-rollback)),
    выполните `alembic downgrade 202612220005` и запустите прежний релиз.
    Downgrade воссоздаёт колонки, таблицы и индексы пустыми. С Helm downgrade
    выполняется отдельной Job, как в названном выше разделе.
  - Переменные `SEMANTIC_SEARCH_ENABLED`, `EMBEDDING_*`, `RATE_LIMIT_GRAPHQL` и
    `CWV_*` (а также секция `cwv` и ключ секрета `cwv-manual-tester-user-ids` в
    чарте) больше не читаются — удалите их из окружения и переопределений values.
- Ревизия `202612270001` добавляет nullable-колонку
  `push_subscriptions.session_id` без перезаписи таблицы; краткая блокировка
  через 10 секунд завершается ошибкой, не ожидая дольше. Для базы, уже стоящей
  на `202612260001`, примените её до запуска обновлённого приложения; прежние
  экземпляры продолжают работать. У существующих подписок сеанс не указан,
  поэтому первая смена или сброс пароля, смена e-mail или завершение сеанса их
  учётной записи удалит их; браузер регистрируется снова после следующего входа
  ([ADR-004](adr/ADR-004-notification-system.md)). Downgrade удаляет колонку;
  сначала остановите обновлённое приложение.
- Ревизия `202612270002` стирает строки `notification_queue_jobs`,
  администрирование dead-letter которой удалено; `dead_letter_jobs` не
  затрагивается. Пустая таблица остаётся, так что прежние экземпляры работают во
  время и после обновления; удалит её следующий релиз. Для базы, уже стоящей на
  `202612270001`, примените ревизию до запуска обновлённого приложения.
  Downgrade строки не восстанавливает. Переменные
  `NOTIFICATION_QUEUE_DEAD_LETTER_RETENTION_DAYS` и
  `NOTIFICATIONS_QUEUE_IN_MEMORY_ONLY` больше не читаются — удалите их из
  окружения.
- Значений чарта `backend.config.minioSecure` и
  `wsHub.config.jetstream.notificationsStream` больше нет, и схема чарта
  отклоняет файл переопределений, который всё ещё задаёт их: удалите их до
  `helm upgrade`. `fileProcessor.config.minioSecure` остаётся. Переменные
  `MINIO_SECURE`, `TRUSTED_HOSTS` и `NATS_STREAM_NOTIFICATIONS` backend и
  WebSocket-хаб больше не читают.
- Ревизия `202612270003` стирает строки `login_history` (адрес, user agent и
  местоположение каждого входа — приложение их больше не записывает); стёртые
  строки пропадают, поэтому, если они нужны, сначала сделайте резервную копию
  базы. Пустая таблица остаётся, так что прежние экземпляры работают во время и
  после обновления; удалит её следующий релиз. Для базы, уже стоящей на
  `202612270002`, примените ревизию до запуска обновлённого приложения.
  Downgrade строки не восстанавливает. Переменная `GEOIP_DATABASE_PATH` больше
  не читается — удалите её из окружения.
- Ревизия `202612270010` удаляет таблицу `cwv_observations` удалённого приёма
  замеров скорости в браузере; сохранённые замеры теряются, поэтому, если они
  нужны, сначала сделайте резервную копию базы. Прежний релиз пишет в эту
  таблицу, поэтому сначала остановите все его экземпляры. Для базы, уже стоящей
  на `202612270003`, примените ревизию до запуска обновлённого приложения.
  Downgrade создаёт таблицу заново, пустой.
- Для баз с `202612270010` примените `202612270020` перед запуском обновлённого
  приложения. После этого новости и события ищутся в PostgreSQL. **Нужен
  PostgreSQL 17 или новее**: последний шаг использует
  `ALTER COLUMN ... SET EXPRESSION`. Запуск миграции отказывает более старому
  серверу до того, как первая ревизия что-либо изменит (в Compose-файлах уже
  PostgreSQL 17). Роль миграции не должна фильтроваться row-level security
  (`ue_migrator` — суперпользователь и не фильтруется); такой роли эта ревизия
  отказывает до первого изменения. Ревизия добавляет `news.search_vector` с
  триггером `ue_search_vector`,
  заполняет колонку пачками по 500 строк с отдельными коммитами и удаляет
  неиспользуемый индекс `ix_events_search_vector`. Последним шагом она меняет
  генерируемую колонку `events.search_vector`: таблица `events` переписывается
  под эксклюзивной блокировкой (около 20 секунд на 100 000 событий). Блокировку ревизия ждёт не дольше 10 секунд,
  заполнению даёт 15 минут, остальным командам — по 60 секунд; после сбоя
  запустите её повторно. Уже запущенные прежние экземпляры продолжают работать
  (перезапуститься они не смогут). После последнего шага их поиск на странице
  событий ищет слова так, как они набраны, в колонке с основами слов, поэтому до
  замены этих экземпляров не находит большинство слов, в том числе набранные
  точно; ответы, закэшированные в это время, могут отдаваться ещё в течение
  срока жизни кэша (по умолчанию 5 минут). Downgrade возвращает прежнее
  выражение для событий и его индекс (снова переписывая `events` под
  эксклюзивной блокировкой) и удаляет колонку новостей; сначала остановите
  обновлённое приложение.
- Ревизия `202612270030` добавляет таблицу `audit_chain_heads` и индекс
  `ix_stored_events_chain_order` таблицы `stored_events`. Индекс строится
  concurrently, поэтому запись не останавливается; если построение прервано
  (через 15 минут или из-за того, что другая транзакция остаётся открытой дольше
  10 секунд), запустите миграции ещё раз: повторный запуск доведёт построение до
  конца. Для базы, уже стоящей на `202612270020`, примените ревизию до запуска
  обновлённого приложения.
  Downgrade удаляет и то и другое, а с таблицей — отметки цепочек: сначала
  сохраните их ([runbook](runbooks/audit-chain.md#upgrade-and-rollback)).
- Ревизия `202612280001` добавляет nullable-колонку
  `users.notification_language` (`ru` или `en`, проверяется базой) без
  перезаписи таблицы. Проверка добавляется как `NOT VALID` и проверяется в
  отдельной транзакции; ожидание блокировки через 10 секунд завершается
  ошибкой. Для базы, уже стоящей на `202612270030`, примените её до запуска
  обновлённого приложения; прежние экземпляры продолжают работать. Язык учётной
  записи не сохранён, пока не было следующего входа или переключения языка в
  настройках ([ADR-004](adr/ADR-004-notification-system.md)). Downgrade удаляет
  колонку вместе с сохранёнными значениями; сначала остановите обновлённое
  приложение.
- Ревизия `202612290001` добавляет nullable-колонку `events.is_published` без
  перезаписи таблицы; ожидание блокировки через 10 секунд завершается ошибкой.
  Для базы, уже стоящей на `202612280001`, примените её до запуска обновлённого
  приложения; прежние экземпляры продолжают работать. Уже существующие
  мероприятия считаются опубликованными, поэтому очистка брошенных черновиков их
  не трогает
  ([runbook](runbooks/event-image-retention.md#abandoned-event-drafts)).
  Downgrade удаляет колонку; сначала остановите обновлённое приложение.
- Ревизия `202612290002` добавляет nullable-колонку `chats.dm_key`
  (`varchar(73)`) без перезаписи таблицы и проверку
  `CHECK (dm_key IS NULL OR chat_type = 'dm')`, которая добавляется как
  `NOT VALID` и проверяется отдельным шагом. Частичный уникальный индекс
  `uq_chats_dm_key` строится concurrently, поэтому запись продолжается, и затем
  пакетное заполнение под `ue_rls_bypass` назначает ключ только самому старому
  личному чату в паре по `(created_at, id)`; существующие дубликаты личных чатов
  остаются необъединёнными с `dm_key = NULL`, а личные чаты с удалённой учётной
  записью также остаются с `dm_key = NULL` и не заполняются. Ожидание
  блокировки завершается ошибкой через 10 секунд, а
  `statement_timeout = '15min'` охватывает весь блок заполнения `DO $$` (не
  каждый коммит по 1000 строк), а также операции с индексом (после прерывания
  миграцию можно безопасно запустить повторно). Для базы, уже стоящей на `202612290001`, примените её до
  запуска обновлённого приложения; прежние экземпляры продолжают работать.
  Поскольку `alembic upgrade head` не запускает `202612290002` повторно после
  фиксации ревизии, по завершении плавного выката один раз выполните SQL
  заполнения (`_BACKFILL_DM_KEYS` из
  `202612290002_enforce_unique_dm_chat_per_pair.py`) напрямую под ролью с
  `ue_rls_bypass` вне явного блока транзакции (в режиме autocommit — он нужен
  для `COMMIT;` внутри `DO $$`), задав для сессии `lock_timeout = '10s'` и
  `statement_timeout = '15min'` и сбросив их в `DEFAULT` после выполнения;
  `_BACKFILL_DM_KEYS` сам проверяет защиту row-level security (`ue_rls_bypass`)
  при прямом запуске. Так как `uq_chats_dm_key` уже активен при уровне изоляции
  `READ COMMITTED`, предусмотрите обработку или повтор при `unique_violation`
  (`23505`), если обновлённые экземпляры параллельно создают личные чаты.
  Downgrade удаляет индекс concurrently, затем ограничение проверки и колонку;
  сначала остановите обновлённое приложение.
- Ревизия `202612290003` сужает проверку `ck_schedule_weekday_valid` таблицы
  `schedule` до шести дней (с понедельника по субботу). Перед заменой
  проверка preflight останавливает миграцию без удаления строк, если в базе
  остались занятия на воскресенье; исправьте или удалите их заранее. Новая
  проверка добавляется как `NOT VALID` и валидируется отдельно; ожидание
  блокировки ограничено 10 секундами. Роль должна видеть все занятия: если
  row-level security фильтрует для неё `schedule` и она не входит в
  `ue_rls_bypass`, миграция останавливается, ничего не меняя. Downgrade
  возвращает прежнюю проверку на семь дней.
- Ревизия `202612290004` удаляет двенадцать избыточных индексов concurrently
  (чтение и запись продолжаются; ожидание блокировки завершается ошибкой через
  10 секунд, `statement_timeout` — 15 минут с последующим сбросом в `DEFAULT`),
  затем в транзакции (10 секунд на блокировку, 60 секунд на выполнение) удаляет
  выведенную из эксплуатации таблицу `user_stats`, неиспользуемые колонки
  `stored_events.trace_context`, `messages.forwarded_from_chat_id`,
  `messages.forwarded_from_message_id`, `invite_codes.used_by_user_id` и
  `notification_deliveries.delivered_at`, а также три избыточных индекса на
  партиционированных таблицах уведомлений без `CONCURRENTLY`:
  `ix_notification_deliveries_notification_id`,
  `ix_notification_deliveries_notif_channel` и `ix_notifications_user_id`
  (покрыты префиксными индексами `ix_notification_deliveries_dedup`,
  `ix_notifications_user_id_read` и `ix_notifications_user_created`). Для базы,
  уже стоящей на `202612290003`, примените её до запуска обновлённого
  приложения; сначала остановите прежние экземпляры, так как они ещё используют
  или записывают эти колонки, и при необходимости сохраните резервную копию
  `user_stats`. Downgrade воссоздаёт пустую таблицу, колонки, внешние ключи и
  обычные индексы (без `ONLY` для `notification_deliveries` и `notifications`,
  чтобы все партиции получили `ix_notification_deliveries_delivered_at`,
  `ix_notification_deliveries_notification_id`,
  `ix_notification_deliveries_notif_channel` и `ix_notifications_user_id`), а
  затем заново строит двенадцать удалённых индексов concurrently.
- Ревизия `202612290005` добавляет индекс по
  `notification_deliveries.notification_created_at`. Каждая партиция получает
  свой индекс concurrently (чтение и запись продолжаются; ожидание блокировки
  завершается ошибкой через 10 секунд, `statement_timeout` — 15 минут), затем он
  присоединяется к родительскому. После прерывания запустите upgrade ещё раз: он
  удалит недостроенный индекс и построит его заново. Downgrade удаляет индекс.
- Обновляйте backend раньше ws-hub. Новый ws-hub сообщает backend о присутствии
  ([ADR-067](adr/ADR-067-presence-under-ws-hub.md)); прежний backend отклоняет
  эти сообщения и всё равно засчитывает их в лимит чата для ws-hub, поэтому до
  обновления backend вход в комнаты может отклоняться. При откате сначала
  верните прежний ws-hub и только потом прежний backend.
- Перед остановкой прежнего `outbox-worker` для смены версии сначала остановите
  прежний API и дождитесь опустошения outbox: метрика
  `outbox_pending_events_total` равна `0`, либо запрос
  `SELECT count(*) FROM stored_events WHERE processed_at IS NULL;` возвращает
  `0`. Если к запуску нового `outbox-worker` в очереди осталась необработанная
  запись `chat.participant_cache_invalidation`, он отклонит её и перенесёт в
  `failed_outbox_events` (`GET /api/v1/admin/dlq/outbox`); этот удалённый тип
  события больше не нужен, и такую запись можно удалить напрямую из
  `failed_outbox_events`.
- Запускайте Alembic в выделенном окружении мигратора, а не с runtime-логином
  приложения:

  ```bash
  # Передайте подключение ue_migrator через менеджер секретов.
  # Используйте DATABASE_URL_FILE либо DATABASE_URL, если файл не настроен.
  alembic upgrade head
  ```

- `DATABASE_URL_FILE` имеет приоритет; ошибка настроенного файла завершает
  запуск без fallback. Иначе Alembic использует действующий `DATABASE_URL`
  из environment/dotenv. Явно заданный `sqlalchemy.url` в `alembic.ini`
  используется только при отсутствии действующего настроенного URL; в
  репозиторном ini нет примерного адреса.
- Одноразовый Compose-сервис `migrations` получает `MIGRATION_DATABASE_URL`
  (production override использует отдельный secret file), выполняет upgrade
  и обслуживание партиций до запуска API/воркеров. Для ручного повтора
  используйте этот сервис с теми же Compose-файлами и настройками окружения,
  что и сам стенд:

  ```bash
  # Базовый Compose-стенд:
  docker compose run --rm migrations
  # Production-стенд:
  docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml run --rm migrations
  ```

  Не запускайте миграции в `backend`: его логин `ue_app` имеет runtime DML
  права, но не владеет схемой.

- Helm выполняет тот же переход автоматически блокирующим hook Job
  `pre-install,pre-upgrade`. Secret `connections.existingSecret` должен
  существовать до `helm install`; ключ `connections.migrationDatabaseURLKey`
  (по умолчанию `migration-database-url`) должен содержать отдельное подключение
  мигратора, а не runtime `database-url`. При ошибке миграции rollout приложения
  не начинается. Отключайте `migrations.enabled` только если миграциями
  управляет отдельный проверенный deployment pipeline.
- Резервное копирование в Helm включается через `backup.enabled=true`: init
  container создаёт custom-format `pg_dump`, после чего `rclone`
  (`backup.s3ClientImage`) загружает файл в настроенный bucket. Нужны `backup-database-url` в connection
  Secret и `minio-access-key`/`minio-secret-key` в application Secret.
  Расписание по умолчанию — `backup.schedule: "0 2,14 * * *"`, то есть каждые 12 часов
  (решение владельца 2026-12-17). В Compose та же частота обеспечивается sidecar `db-backup`
  (решение владельца 2026-12-20, [Резервные копии базы данных](#резервные-копии-базы-данных));
  см. [каденс резервного копирования](runbooks/database-backup-restore.md#backup-cadence).

### Обновление работающего Helm-релиза с версии 1.0

Ревизии `202612220002`, `202612260001` и `202612270010` удаляют таблицы и колонки,
которые использует релиз 1.0, а чарт выполняет миграции `pre-upgrade`-хуком, пока старые поды
ещё обслуживают запросы. Поэтому перед обновлением остановите два Deployment,
работающих с базой. API недоступен с шага 2 и до готовности новых подов.
`$RELEASE` и `$NAMESPACE` — имя и namespace релиза (`HELM_RELEASE_NAME` и
`K8S_NAMESPACE` environment `deploy.yml`).

1. До любых изменений:
   - База приложения должна работать на PostgreSQL 17 или новее (`SHOW
     server_version;`): миграция этого релиза отказывает более старому серверу
     до первого изменения.
   - С `deploy.yml` убедитесь, что у его environment есть обязательный
     проверяющий (настройки репозитория, Environments), и добавьте его до того,
     как запускать workflow. Без проверяющего job `deploy` не ждёт: она обновляет
     релиз под работающими подами 1.0, и тогда backend 1.0 падает на удалённых
     колонках, а его `outbox-worker` переносит сообщения в очередь DLQ.
   - Проверьте values по новому чарту в checkout релиза (зависимости чарта
     закоммичены вместе с ним). Команда должна завершиться с кодом 0. Для
     обновления вручную передайте все `--values` и `--set`, которые будут у вашего
     `helm upgrade`:

     ```bash
     helm template "$RELEASE" charts/university-ecosystem --namespace "$NAMESPACE" \
       --values <ваш файл values> > /dev/null
     ```

     С `deploy.yml` один файл values эту проверку не проходит: остальные значения
     подставляет `.github/scripts/deploy-helm.sh`. Запустите вместо этого сам
     скрипт:

     ```bash
     bash .github/scripts/deploy-helm.sh render > /dev/null
     ```

     Перед этим экспортируйте то, что перечислено в блоке `env` шага
     `Deploy Helm release atomically`, как задано в environment, а также `REGISTRY`
     и `GITHUB_REPOSITORY`. `DEPLOY_VERSION` и digest образов могут быть любыми
     корректного формата (40 шестнадцатеричных цифр; `sha256:` и 64 цифры).
     Режим `lint` этого скрипта, который выполняет workflow, не сообщает об
     отсутствии обязательного значения.

     Values от 1.0 проверку не проходят: уберите всю секцию `cwv`,
     `backend.config.spotifyTokenSecret`, `backend.config.minioSecure`,
     `backend.config.elasticsearchURL`, `backend.config.elasticsearchPassword`,
     `gateway.config.h3Enabled`, `wsHub.config.ticketTTLSeconds`,
     `wsHub.config.jetstream.notificationsStream`, `networkPolicy.elasticsearch` и
     `networkPolicy.outboxWorkerHTTPSEgress`, если они заданы в ваших values;
     при `internalHttpMTLS.enabled` задайте ещё новый
     `internalHttpMTLS.frontendSpiffeID`.
   - Проверьте кольцо ключей TOTP по разделу
     [Ротация ключа шифрования TOTP-enrollment](#ротация-ключа-шифрования-totp-enrollment):
     1.1 не стартует с лишним символом, который 1.0 пропускал.
   - Запишите ревизию релиза
     (`helm history "$RELEASE" --namespace "$NAMESPACE"`) и ревизию базы
     (`SELECT version_num FROM alembic_version;` в базе приложения: на 1.0.1 это
     `202612140001`, на 1.0.0 — `202612130001`).
   - Дайте 1.1 то, что она читает, а 1.0 не читала. Чарт теперь запускает worker
     напоминаний (`notifications-worker`). Он входит в базу как `ue_worker` — это
     `LOGIN NOSUPERUSER NOBYPASSRLS`, член `ue_rls_bypass`; этот логин создаёт уже
     `infrastructure/postgres-roles/bootstrap-app-roles.sql` из 1.0. В базе
     приложения `SELECT pg_has_role('ue_worker', 'ue_rls_bypass', 'MEMBER');`
     должен вернуть `t`. Если это не так, выполните ещё раз этот скрипт из 1.0, а
     не из 1.1: скрипт 1.1 ещё и урезает права `ue_app`, а 1.0 пока работает.
     Затем положите URL этого логина в Secret подключений под ключом
     `notifications-database-url` (с External Secrets — путь Vault
     `university/connections`): это значение `database-url`, где логином стоят
     `ue_worker` и его пароль. Без логина или ключа новый под не стартует, и
     обновление падает уже после миграции.

     Остальные логины и ключи те же, что в 1.0:

     - в Secret подключений — `database-url` (логин `ue_app`),
       `migration-database-url` (логин `ue_migrator`), `redis-backend-url`,
       `redis-gateway-url`, `rate-limit-storage-uri`, `redis-revocation-url`,
       `nats-url`, `nats-auth-token`, а если включены — `keda-postgresql-url`
       (PostgreSQL-scaler KEDA) и `backup-database-url` (`backup.enabled`);
     - в Secret приложения — `jwt-secret`, `jwt-rsa-private-key`, `jwt-rsa-public-key`, `internal-hmac-secret`, `ws-hub-internal-secret`, `csrf-hmac-secret`, `token-hmac-secret`, `idempotency-hmac-secret`, `audit-log-secret`, `spicedb-preshared-key`, `minio-access-key`, `minio-secret-key`, `temporal-api-key`, `mfa-totp-encryption-keys`, `mfa-email-otp-hmac-keys`, `mfa-email-otp-active-hmac-key-id`, `mfa-email-delivery-keks`, `mfa-email-delivery-active-kek-id`, `mfa-trusted-device-hmac-keys`, `mfa-trusted-device-active-hmac-key-id`, а также `smtp-password`, если задан `smtp.user`, и `vapid-private-key`, если включён Web Push (обе новые по сравнению с 1.0).
     - `redis-password`, `nats-server.conf`, а также `ca.crt`, `tls.crt`,
       `tls.key` в каждом из двух Secret внутреннего gRPC.

     Для staging и production нужны ещё переменные `SMTP_HOST` и `MAIL_FROM`
     GitHub Environment (новые по сравнению с 1.0).

     Сетевая политика чарта пускает только к подам PostgreSQL внутри кластера.
     Если база находится вне кластера, добавьте свою NetworkPolicy, разрешающую
     egress к ней из подов `app.kubernetes.io/component=notifications-worker`, как
     это сделано у вас для backend.

     Затем до любого удаления проверьте, что ни один ключ не пропущен. С
     `deploy.yml` запустите workflow с включённым `check-secrets-only` и
     подтвердите его: запуск читает Secret, ничего не развёртывает и должен
     завершиться успешно. При обновлении вручную — с values вашего `helm upgrade`
     (команда печатает имена, но не значения):

     ```bash
     helm template "$RELEASE" charts/university-ecosystem --namespace "$NAMESPACE" \
       --values <ваш файл values> --set deploymentContract.enabled=true \
       --show-only templates/deployment-contract.yaml \
       | python3 -I .github/scripts/check_secret_keys.py "$NAMESPACE"
     ```
2. С `deploy.yml` теперь запустите развёртывающий workflow с выключенными
   `rotate-mfa-keys` (ротации нужен работающий `outbox-worker`) и
   `check-secrets-only` и продолжайте, только когда job
   `deploy` ждёт подтверждения своего environment: раньше API простаивал бы всё
   время тестов и проверки образов. Затем удалите два Deployment; обновление
   создаст их заново:

   ```bash
   kubectl delete deployment --namespace "$NAMESPACE" \
     --selector "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component in (backend,outbox-worker)" \
     --cascade=foreground --wait=true --timeout=5m
   ```

   Ожидаются две строки `deleted`; `No resources found` значит, что имя неверно,
   и тогда обновление пошло бы под старыми подами.

   Не масштабируйте их вместо этого до нуля. При `backend.autoscaling.enabled`
   чарт не задаёт `replicas`, поэтому после обновления backend останется с нулём
   реплик, HPA не запускает цель с нуля, и smoke-тест не пройдёт.
3. Сделайте резервную копию базы: приложение в неё больше не пишет.
4. Выполните обновление: подтвердите job `deploy` или запустите `helm upgrade` с
   флагами из
   [порядка выпуска в README чарта](../charts/university-ecosystem/README.md#safe-render-and-release-sequence);
   без `--rollback-on-failure` неудачное обновление не откатывается. Backend
   стартует с одной репликой, HPA поднимает её до своего минимума.

Если вы останавливаетесь до шага 4 (копия не удалась или подтвердить запуск
некому), отмените ожидающий запуск и выполните
`helm rollback "$RELEASE" <ревизия релиза из шага 1> --namespace "$NAMESPACE" --wait`:
он вернёт 1.0.

**Если запуск упал**, дождитесь, пока не останется работающей migration Job
(`kubectl get jobs --namespace "$NAMESPACE"`), и снова прочитайте ревизию базы
(`SELECT version_num FROM alembic_version;`).

- **Та же, что в шаге 1.** База не изменилась, и 1.0 на ней работает. Выполните
  `helm rollback "$RELEASE" <ревизия релиза из шага 1> --namespace "$NAMESPACE" --wait`:
  он снова создаст два Deployment, если их нет. Не удаляйте их. Устраните причину
  и начните снова с шага 1.
- **Другая, а обновление не завершилось** (`helm history` не показывает новую
  ревизию как `deployed`). 1.0 на такой базе не стартует (`DB schema mismatch`), а
  его `outbox-worker` работает и переносит сообщения, с которыми больше не
  справляется, в очередь DLQ. Сразу повторите команду шага 2, устраните причину и
  повторите шаг 4. Уже применённые ревизии повторно не применяются. Прерванный
  запуск может оставить ревизию в состоянии `pending-upgrade` или
  `pending-rollback`, и тогда Helm отказывается от нового обновления: в этом
  случае сначала выполните
  `helm rollback "$RELEASE" <ревизия релиза из шага 1> --namespace "$NAMESPACE"`
  без `--wait`, а затем команду шага 2.
- **Обновление завершилось (`Upgrade complete`), а потом не прошла проверка**
  (smoke-тест, Kyverno): workflow откатывает релиз на 1.0. Новые поды backend
  продолжают обслуживать, потому что поды 1.0 не становятся готовыми, но
  `outbox-worker` 1.0 заменяет новый. Выполните
  `helm rollback "$RELEASE" <ревизия обновления> --namespace "$NAMESPACE" --wait`:
  снова 1.1, без простоя и без миграции. Потом устраните причину.

После успешного обновления отправьте сообщения из DLQ заново:
`GET /api/v1/admin/dlq/outbox` перечисляет их, а
`POST /api/v1/admin/dlq/outbox/{failure_id}/requeue` возвращает одно в очередь
(запрос администратора с заголовком `X-Internal-Token`). Письмо с кодом MFA
вернуть в очередь нельзя: пользователь запрашивает новый код.

**Чтобы вернуться на 1.0**, сначала откатите базу новым образом: в образе 1.0
новых ревизий нет. Downgrade удаляет то, что есть только в 1.1: привязки занятий
к аккаунтам преподавателей, известные устройства входа, привязки push-подписок
ко входу и отметки цепочек аудита, а на 1.0.0 ещё и время вступления в чаты.
Удалённые таблицы и колонки возвращаются пустыми. Чтобы позже обновиться снова,
до downgrade сохраните отметки
([runbook](runbooks/audit-chain.md#upgrade-and-rollback)). Резервную копию из
шага 3 обновления восстанавливайте, только если downgrade не прошёл: всё
записанное после неё будет потеряно.

1. Удалите Deployment, которые работают с базой. В 1.1 есть третий — worker
   напоминаний:

   ```bash
   kubectl delete deployment --namespace "$NAMESPACE" \
     --selector "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component in (backend,outbox-worker,notifications-worker)" \
     --cascade=foreground --wait=true --timeout=5m
   ```
2. Запишите хуки обновления в файл:
   `helm get hooks "$RELEASE" --namespace "$NAMESPACE" --revision <ревизия> > downgrade.yaml`.
   Берите самую новую ревизию, созданную обновлением, а не ревизию `Rollback to`:
   в её Job образ 1.0. Оставьте в файле только Job, назовите её `schema-downgrade`
   и задайте команду `["alembic", "downgrade", "<ревизия базы>"]`: `202612140001`
   для 1.0.1 и `202612130001` для 1.0.0. Метки её подов оставьте: по ним их
   выбирает сетевая политика миграции.
3. Выполните `kubectl apply --namespace "$NAMESPACE" -f downgrade.yaml`, затем
   `kubectl wait --namespace "$NAMESPACE" --for=condition=complete --timeout=15m job/schema-downgrade`.
   Если Job не завершилась, прочитайте
   `kubectl logs --namespace "$NAMESPACE" job/schema-downgrade` и перед повторным
   `apply` удалите её: `kubectl delete job schema-downgrade --namespace "$NAMESPACE"`.
   Под тем же именем `apply` не запустит её заново.
4. Выполните
   `helm rollback "$RELEASE" <ревизия релиза из шага 1 обновления> --namespace "$NAMESPACE" --wait`.
   `--history-max 10` хранит десять ревизий: вернитесь, пока эта не удалена.

Подам 1.0 нужны записи `spotify-token-secret` и `elasticsearch-password` во
внешнем Secret. После возврата перестройте поисковые индексы 1.0, приостановив
изменения контента (`python -m app.cli search reindex` в поде backend): в них
нет написанного на 1.1, но есть то, что там удалили или скрыли.

### Пул соединений базы данных

- В production средах используйте пул SQLAlchemy: задайте `DATABASE_POOL_SIZE` (основной размер пула), `DATABASE_MAX_OVERFLOW` (дополнительные соединения поверх пула), `DATABASE_POOL_TIMEOUT` (секунды ожидания свободного соединения) и `DATABASE_POOL_RECYCLE` (период принудительного закрытия соединений, секунды). `_CPU_COUNT` — число CPU, определённое приложением. Значения по умолчанию — `_CPU_COUNT * 2 + 1`, `_CPU_COUNT * 4`, `30` и `540` соответственно. Эти значения относятся к одному процессу; общий бюджет соединений должен учитывать процессы и реплики.
- Для SQLite используется `NullPool`: каждое соединение открывается заново, а настройки размера пула, дополнительных соединений, времени ожидания и периода переоткрытия игнорируются. PostgreSQL использует настроенный пул SQLAlchemy и в development/testing, и в production; учитывайте эти процессы в общем бюджете соединений.
- Перед деплоем на PostgreSQL или другой продакшн-базе подберите значения в пределах возможностей СУБД. Например, для сервера с ограничением в 20 подключений можно выставить `DATABASE_POOL_SIZE=5` и `DATABASE_MAX_OVERFLOW=5`, оставив запас для фоновых задач и внешних инструментов.

### Поиск по новостям и событиям

- `GET /api/v1/search` и поиск на странице событий используют полнотекстовый
  поиск PostgreSQL по хранимым колонкам: `events.search_vector` генерируется, а
  `news.search_vector` заполняет триггер `ue_search_vector`. Формы русских и
  английских слов находятся, опечатки не прощаются. После развёртывания или
  восстановления базы ничего строить не нужно; fallback для SQLite нет: поиск
  выполняется только на PostgreSQL. Индекс здесь не помогает: под row-level
  security каждый запрос читает таблицу целиком.
- Сервер Elasticsearch релиза 1.0 удалён, см.
  [Обновление с релиза, где был Elasticsearch](#обновление-с-релиза-где-был-elasticsearch).

### Поисковый текст в трассах и журналах

- Из адресов в трассах и отчётах Sentry backend и gateway убирают набранный
  текст (`q`, `search`, `query`, `full_name`, `location`, `loc`), браузер — тоже
  из своих трасс OpenTelemetry и отчётов Sentry. Журналы gateway и Caddy
  скрывают те же параметры. Этот текст ещё могут содержать сообщения серверных
  ошибок (например, базы данных) в трассах и отчётах Sentry.
- Журнал доступа ingress-nginx по умолчанию содержит строку запроса (поля
  `$request` и `$http_referer`): чтобы она не записывалась, задайте в ConfigMap
  контроллера свой `log-format-upstream`, где вместо `$request` стоят
  `$request_method $uri`, а поля `$http_referer` нет.

### Тексты новостей

- В `news.content` и `news.content_en` лежит Markdown в том виде, в каком его
  ввели. Санитайзер по-прежнему удаляет все теги и атрибуты вне списка
  разрешённых, но больше не сохраняет `&`, `>` и безопасный `<` в виде
  HTML-сущностей. Значит, это не HTML: потребитель, собирающий из него HTML,
  обязан санитизировать или экранировать его сам (веб-рендерер строит
  React-узлы по собственному списку разрешённых).
- Символ `<` перед латинской буквой, не относящийся ни к одному HTML-элементу
  (например, `x <y`, `List<String>`, `<name@host>`, `<https://...>`), остаётся
  в том виде, в каком был введён, в сохранённых текстах новостей и кратких
  текстах push-уведомлений и остаётся видимым в веб-клиенте (автоссылки
  `http` и `https` становятся ссылками; адрес электронной почты в угловых
  скобках отображается как обычный текст, а не ссылка `mailto:`). То же самое
  относится к букве форматирования в обычном тексте (`a <b и c = d`): это тег,
  только если он закрыт в своей строке (`x <b word>`) или занимает несколько
  строк и составлен правильно (значения атрибутов только в кавычках либо есть
  активный атрибут, нет другого `<` и пустой строки).
- Символ `<`, тег после которого получил бы активный атрибут (см. ниже), но не
  закрывается символом `>`, сохраняется как `&lt;`: текст после него не
  теряется и ничего не может выполниться. В тексте без Markdown такая ссылка на
  символ показывается буквально.
- Остальные настоящие имена HTML-элементов по-прежнему обрабатываются как теги,
  включая фрагменты внутри строчного кода Markdown (`List<Map>`,
  `Optional<Object>`), даже если их не закрывает `>`.
- Законченные неизвестные псевдотеги со значением для `on…`, `style`, `class`, `id`,
  `href`, `xlink:href`, `src`, `srcdoc`, `action` или `formaction`, а также с
  опасной URL-схемой (`javascript:`, `data:`, `vbscript:`, `file:`) в значении
  любого атрибута, ссылки в угловых скобках с опасными схемами, HTML-комментарии
  и объявления (`<!--`, `<!`, `<?`), а также HTML-элементы вне списка разрешённых
  по-прежнему удаляются, как и раньше, и обрабатываются как теги в веб-клиенте.
- Потребители, собирающие HTML из сохранённых текстов новостей, по-прежнему
  обязаны санитизировать или экранировать их и использовать тот же список
  HTML-элементов (`frontend/src/utils/htmlTags.ts` повторяет
  `app/utils/sanitization.py`).
- Обновление: ревизия `202612220005` один раз исправляет существующие строки,
  пакетами и без изменения смысла. Ей нужна роль, которую не фильтрует row-level
  security (`ue_migrator`), иначе она останавливается. Экземпляр прежней версии,
  сохраняющий новость во время поэтапного обновления, запишет старую форму;
  повторное сохранение новости это исправляет. Кэш списка новостей показывает
  старый текст до истечения. Откат данные не меняет. Для правила угловой скобки
  новая миграция не требуется, а новости, обрезанные до обновления,
  автоматически не восстанавливаются.

### Метрики фоновых задач

- `/metrics` публикует счётчики и гистограммы для фоновых очисток:
  - `periodic_task_event_image_cleanup_*` — удаление неиспользуемых изображений событий.
  - `periodic_task_privacy_cleanup_*` — очистка артефактов приватности.
- Остальные запланированные очистки не имеют отдельных метрик
  `periodic_task_*`.
- `periodic_task_event_image_cleanup_*` увеличивает только `*_errors_total`
  (когда очистка отклоняется, пока старые загрузки выглядят неиспользуемыми).
- `periodic_task_privacy_cleanup_*` отслеживает все четыре серии через
  `track_execution()`:
  - `*_runs_total` — количество успешных итераций.
  - `*_errors_total` — количество завершений с исключением.
  - `*_deleted_total` — суммарное число удалённых записей за всё время.
  - `*_duration_seconds{_bucket,_sum,_count}` — гистограмма продолжительности выполнения.

### Сборка фронтенда

```bash
# пример
cd frontend
cp .env.example .env.local      # при необходимости
VITE_APP_RELEASE=$(git rev-parse --short HEAD) \
  VITE_BACKEND_ORIGIN=https://api.example.com npm run build
```

- Локализованные PWA-манифесты собираются из
  `frontend/public/manifest.source.json` (путь от корня репозитория; из каталога
  `frontend`, показанного выше, это `public/manifest.source.json`). Выполните
  `npm run generate:manifests` перед сборкой или запустите
  `npm run manifests:check`, чтобы убедиться, что сгенерированные файлы в
  `frontend/public/` не устарели.

### Офлайн-режим PWA

- При ошибке сетевой навигации Service Worker возвращает precache SPA-shell
  (`_shell.html`); если shell недоступен, обработчик возвращает ошибку. Отдельную
  страницу `offline.html` можно открыть напрямую, но это не навигационный fallback.
- Кешируемые GET-запросы в `/api/` используют NetworkFirst-кеш в области текущей
  сессии только после подтверждения её Service Worker. Предел — 100 записей и один
  час; запросы без подтверждённой идентичности и с `no-store` идут в сеть без этого
  кеша. Worker не создаёт пустые API-плейсхолдеры и заголовки
  `X-Offline-Fallback`/`X-Offline-Resource`.
- Ресурсы `/static/` используют StaleWhileRevalidate (100 записей, семь дней).
  Для явных `/media/` действуют правила публичного или приватного кеша сессии,
  а обычные изображения используют CacheFirst (200 записей, 30 дней).
- Интерактивная карта и её lazy-чанки MapLibre намеренно не входят в install-time precache:
  это удерживает манифест ниже консервативного лимита CacheStorage. Offline-shell и
  общая fallback-страница остаются доступными без сети; маршрут карты (включая
  статический список) при холодной офлайн-загрузке требует сети.
- Production-сборка завершается с ошибкой, если суммарный precache превышает 4 800 000 байт. Это
  оставляет запас для Firefox и WebKit и защищает от незаметного возврата тяжёлых lazy-чанков.
  Chromium E2E-сборка с покрытием (`E2E_COVERAGE=true` и
  `FRONTEND_BUILD_UNMINIFIED=true`) использует отдельный диагностический предел 9 000 000 байт;
  такой unminified-артефакт не предназначен для деплоя.
- Эти E2E-тесты Chromium проверяют, что кешированные данные доступны без сети, а ранее не посещённый маршрут открывается из precached shell и гидратируется. Тесты используют подменённые ответы API; проверки развёрнутого Core описаны в [разделе live acceptance](../TESTING.md).

  ```bash
  cd frontend
  npm run test:e2e -- --project=chromium offline.spec.ts offline-shell-fallback.spec.ts
  ```

### Ротация ключа шифрования TOTP-enrollment

Обновление с v1.0.x: проверьте кольцо ключей до обновления. Прежние релизы
пропускали лишние символы в ключе (второй `:`, пробел, перевод строки); теперь
развёртывание с таким символом останавливается при старте и называет номер записи.
Удалите лишние символы или добавьте пропущенную `,` между двумя записями. Сам ключ
не меняется.

В staging и production application Secret должен содержать
`MFA_TOTP_ENCRYPTION_KEYS` для API и migration Job. Несекретный
`MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID` задаётся напрямую в окружении deployment и не
передаётся через файл Secret. Явные роли `outbox-worker` и
`notifications-worker` остаются без TOTP-ключей; вызов TOTP crypto в них
завершается fail-closed. Активный ключ
обязан отличаться от ключа, который старые релизы выводили из `SECRET_KEY`;
неактивные записи кольца нужны только для расшифровки старых enrollment. Если
существующие строки TOTP были зашифрованы ключом удалённой интеграции Spotify
(значением бывшей настройки `SPOTIFY_TOKEN_SECRET`), временно сохраните тот же
материал под неактивным TOTP key ID, опубликуйте новый независимый активный
ключ и не удаляйте старое значение, пока строки не перешифрованы. Не вставляйте
ключи в команды, shell history, логи или документацию.

До любого сканирования или ротации остановите все экземпляры backend API со
старым кодом, который ещё может записывать TOTP ciphertext бывшим ключом Spotify
или fallback от `SECRET_KEY`. Продолжайте только когда все активные процессы,
записывающие enrollment, используют изолированный релиз, который всегда
шифрует новые enrollment активным TOTP-ключом. Сохраняйте этот состав
процессов и версию кода неизменными с первого сканирования до всех партий
ротации, финального полного dry run без legacy-ключа и его удаления из кольца.
Не делайте откат, не масштабируйте старый ReplicaSet и не запускайте смешанный
релиз в это время. Если состав процессов изменился, оставьте legacy-ключ и
повторите последовательность проверок после восстановления стабильного
изолированного состава.

После публикации нового кольца и стабилизации изолированного состава сначала
выполните ограниченное чтение без записи:

```bash
python scripts/rotate_totp_encryption_keys.py --batch-size 100
```

Проверьте только сводные счётчики, затем явно запустите ротацию небольшими
транзакциями:

```bash
python scripts/rotate_totp_encryption_keys.py --apply --batch-size 100
```

В PostgreSQL скрипт блокирует выбранные строки и обновляет их через точное
сравнение ID и старого ciphertext. Нерасшифровываемая строка или изменившаяся
строка отменяет текущую партию. Ранее подтверждённые партии можно безопасно
обработать повторно: ротация идемпотентна.

После успешного применения оставьте legacy-запись в обычном кольце расшифровки,
пока готовите проверочное кольцо без неё. Запустите read-only сканирование на той же БД с тем же активным TOTP-ключом.
Убедитесь, что команда завершилась успешно, `scanned` соответствует полному
числу enrollment, а `would_rotate=0`; любая ошибка расшифровки или изменение
числа строк блокирует удаление ключа. Только после этого удалите legacy-материал
из TOTP-кольца всех API и процессов миграции.

Provisioning production-ключей, dry run и применение на полной таблице,
постротационная проверка и удаление legacy-ключа требуют действий оператора и
пока остаются незавершёнными. Изменение исходного кода не означает, что данные
production уже были перешифрованы.

### Обновление с релиза, где был imgproxy

Неиспользуемый сервис imgproxy удалён: уберите `IMGPROXY_KEY`, `IMGPROXY_SALT` и
`IMGPROXY_BASE_URL` из `.env` и `.env.docker` (оставшиеся значения игнорируются)
и удалите старый контейнер: само обновление его не останавливает.

### Обновление: имя издателя в приложении-аутентификаторе

Значение `MFA_TOTP_ISSUER` по умолчанию теперь `GUU Ecosystem`: уже
подключённые аутентификаторы сохраняют прежнюю подпись, их коды продолжают
работать, а установка со своим `MFA_TOTP_ISSUER` не меняется.

### Обновление: два значения чарта удалены

Схема чарта больше не принимает `gateway.config.h3Enabled` и
`wsHub.config.ticketTTLSeconds`: до обновления удалите их из своих Helm values.
Gateway отдаёт обычный HTTP; TLS и HTTP/3 — задача ingress или Caddy перед ним.
Срок жизни WebSocket-тикета задаёт только backend.

### Обновление: из схемы SpiceDB убраны неиспользуемые определения

В `schema.zed` больше нет `folder`, `document`, `resource`, `tenant`, `campus` и
`course`, а также `semester#campus`, `group#course`, `group#campus`, `group#manage`,
`event#tenant` и `event#campus`. Запишите новую схему своим обычным инструментом. SpiceDB
отклоняет запись (`INVALID_ARGUMENT`), пока существует хотя бы одна связь такого
типа; появиться она могла только вручную. Сначала удалите такие связи, а перед этим
выгрузите их, если они могут понадобиться. Команды и откат описаны в
[ADR-008](adr/ADR-008-spicedb-rebac.md#2026-12-27-unused-definitions-and-relations-are-removed).

### Обновление с релиза, где был Pyroscope

Непрерывное профилирование удалено: уберите `ENABLE_PROFILING` и
`PYROSCOPE_SERVER_ADDRESS` из `.env` и `.env.docker` (оставшиеся значения
игнорируются). Если вы запускали `docker-compose.observability.yml`, удалите старый
контейнер `pyroscope` (само обновление его не останавливает) и, когда старые
профили не нужны, том `pyroscope-data`.

### Обновление: том трассировок observability-оверлея

`docker-compose.observability.yml` больше не подключает для Tempo собственный том:
поверх `docker-compose.yml` трассировки теперь хранятся в томе `tempo_data`
базового файла. Трассировки, записанные прежним релизом, после обновления не
видны. Они остаются на диске в томе `tempo-data` (Compose добавляет перед именем
имя проекта). Удалите этот том, когда они больше не нужны, если вы не запускаете
ещё и `docker-compose.full.yml`: он по-прежнему хранит трассировки там.

### Обновление с релиза, где была интеграция Spotify

Интеграция удалена ([ADR-062](adr/ADR-062-remove-spotify-integration.md)).

1. До обновления остановите все экземпляры релизов, где интеграция ещё была:
   ревизия `202612220002` удаляет таблицу `spotify_integrations`, а такие
   экземпляры её читают. С Helm действуйте по разделу
   [Обновление работающего Helm-релиза с версии 1.0](#обновление-работающего-helm-релиза-с-версии-10).
2. Миграция удаляет все сохранённые токены Spotify, имена профилей и последние
   прослушанные треки. Downgrade их не возвращает. Резервные копии, снятые до
   обновления, всё ещё содержат эти данные, поэтому защищайте их, пока они не
   истекут.
3. Уберите `backend.config.spotifyTokenSecret` из своих values для Helm: схема чарта
   его отклоняет. Запись `spotify-token-secret` во внешнем Secret игнорируется;
   удалите её, когда возврат на 1.0 больше не понадобится: без неё поды 1.0 не
   стартуют.
4. `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REDIRECT_URI`,
   `SPOTIFY_SCOPES`, `SPOTIFY_OAUTH_STATE_SECRET`, `SPOTIFY_TOKEN_SECRET` и их формы
   `_FILE` / `_SOURCE_FILE` больше не читаются. Старый ключ токенов сохраняйте, пока
   от него зависит хотя бы один TOTP enrollment (см. раздел о ротации ключа TOTP
   выше), после этого удалите его и отзовите приложение в панели разработчика
   Spotify.

### Обновление с релиза, где был Elasticsearch

Поисковый сервер удалён
([ADR-066](adr/ADR-066-search-in-postgresql.md)): новости и события ищутся в
PostgreSQL, и индексы `news` и `events` больше никто не читает и не пишет. В них
лежали копии строк, которые есть в PostgreSQL, поэтому выгружать и перестраивать
нечего, а команды `python -m app.cli search reindex` больше нет.
`ELASTICSEARCH_URL`, `ELASTICSEARCH_USER`, `ELASTICSEARCH_PASSWORD` вместе с
формами `_FILE` / `_SOURCE_FILE` и `ELASTIC_PASSWORD` больше не читаются;
оставшиеся значения игнорируются.

Само обновление ничего из старого сервера не удаляет. Сделайте это вручную:

- Локальный стенд (`start-docker.ps1`): старый контейнер продолжает работать и
  держит свой том. Удалите оба:

  ```bash
  docker rm -f university_ecosystem-elasticsearch-1
  docker volume rm university_ecosystem_elasticsearch-data
  ```

- Production Compose: поисковый сервер был вашим. Остановите его, удалите файл
  пароля, на который указывает `ELASTICSEARCH_PASSWORD_SOURCE_FILE`, и уберите из
  `.env` эту переменную и `ELASTICSEARCH_URL`.
- Helm: схема чарта отвергает четыре значения, названные в шаге 1 обновления с
  1.0. Приватный адрес из `networkPolicy.outboxWorkerHTTPSEgress`, если это не
  поисковый сервер, перенесите в `networkPolicy.httpsEgress.privateCIDRs`
  (публичные адреса на порту 443 и так открыты). Поисковый сервер и запись
  `elasticsearch-password` внешнего Secret держите, пока может понадобиться
  вернуться на 1.0, чьи поды без этой записи не стартуют; потом удалите и то и
  другое. С `deploy.yml` тогда же удалите переменные environment
  `ELASTICSEARCH_URL` и `ELASTICSEARCH_EGRESS_CIDRS`.

### Обновление с релиза, где была очередь `files.process`

file-processor получает работу только по gRPC и через Temporal. В существующей установке
остаётся пустой поток NATS `FILES_PROCESS` с консьюмером `file-processors-temporal`; они
не мешают. `FP_NATS_URL` и `FP_NATS_URL_FILE` больше не читаются. Уберите
`fileProcessor.config.natsURL` из своих values для Helm: схема чарта его отклоняет.
`keda.fileProcessor.natsJetstream` и `keda.fileProcessor.minReplicas` игнорируются.

### Обновление: очистка старых текстов ошибок в базе

Прежние релизы сохраняли исходный текст ошибки в `stored_events.last_error`,
`failed_outbox_events.error_message` и `dead_letter_jobs.error_message`. В таком
тексте могут быть значения из базы, а admin API его показывает
([ADR-012](adr/ADR-012-centralized-logging.md#database-error-text)). Новый релиз
очищает только то, что сохраняет сам; миграция старые строки не переписывает.
Выполните очистку один раз:

1. Кто: администратор базы под логином `ue_migrator`. У этих трёх таблиц нет
   row level security, поэтому запросы затрагивают все строки всех tenant.
2. Когда: после остановки всех экземпляров старого релиза (API, outbox- и
   task-воркеры) и до запуска нового. Позже будут заменены и тексты, записанные
   новым релизом.
3. Выполните:

   ```sql
   BEGIN;
   UPDATE stored_events SET last_error = 'Removed at the upgrade: the old text could hold database values'
    WHERE last_error IS NOT NULL;
   UPDATE failed_outbox_events SET error_message = 'Removed at the upgrade: the old text could hold database values';
   UPDATE dead_letter_jobs SET error_message = 'Removed at the upgrade: the old text could hold database values'
    WHERE error_message IS NOT NULL;
   COMMIT;
   ```

4. Что теряется: старый текст ошибки, то есть по нему уже не узнать, почему
   событие или задача не выполнились. Строки, их статус, счётчики повторов и
   ошибок, payload и время остаются, так что повторный запуск по-прежнему
   возможен. Нужное для диагностики скопируйте заранее. Резервные копии, снятые
   раньше, всё ещё содержат старые тексты.

### Подпись аудит-логов

- `AUDIT_LOG_SECRET` используется для подписи записей журнала аудита (HMAC-SHA256) и должен отличаться от `SECRET_KEY`.
- `AUDIT_LOG_SECRET` принимает список ключей через запятую: первый подписывает новые записи, настроенные ключи проверяют существующие поддерживаемые подписи. Поддерживаемой миграции одновременно для аудит-логов и цепочек `StoredEvent` нет. Не удаляйте ключ, необходимый для сохранённых записей, до проверенной миграции и подтверждения каждой затронутой записи; не возвращайте скомпрометированный исторический ключ в serving configuration. Требования к инвентаризации и ограничения legacy-подписей описаны в [MVP master plan](superpowers/plans/MVP_MASTER_PLAN.md).
- Для каждой hash-цепочки `stored_events` хранится подписанная отметка её последней записи, поэтому удаление записей с конца цепочки обнаруживается ([ADR-068](adr/ADR-068-signed-audit-chain-head.md)). После обновления до ревизии `202612270030` один раз выполните `python -m app.management.audit_chain mark` в сервисе `migrations`; проверка цепочек описана в [runbook по цепочкам аудита](runbooks/audit-chain.md).

## Внутренний TLS для production Compose

В production Go-сервисы работают с `VITE_ENVIRONMENT=production` (gateway и ws-hub) и `FP_ENVIRONMENT=production` (file-processor). Production-режим отказывается от plaintext, поэтому `docker-compose.prod-tls.yml` обслуживает все используемые ими соединения по TLS от одного приватного CA ([ADR-058](adr/ADR-058-production-internal-tls.md)):

| Соединение | Сертификат сервера | Идентичность клиента |
|---|---|---|
| gateway -> file-processor (gRPC) | `file-processor-grpc-server`, SAN `file-processor` | `gateway-grpc-client`, URI SAN `spiffe://university.ecosystem/ns/default/sa/gateway` |
| health probe file-processor | тот же сервер | `file-processor-health-client`, URI SAN `spiffe://university.ecosystem/ns/default/sa/file-processor-health` |
| file-processor -> Temporal frontend | `temporal-frontend`, SAN `temporal` | нет; доступ даёт JWT Temporal |
| gateway, ws-hub, file-processor, backend, notifications-worker -> Tempo (OTLP) | `tempo-otlp`, SAN `tempo` | нет |
| backend, outbox-worker, file-processor, backup-agent, minio-init и Caddy -> объектное хранилище S3 | `object-storage`, SAN `minio` (и `localhost`, `127.0.0.1` для health probe) | нет |

File-processor принимает ровно два URI SAN клиента из таблицы; сертификат того же CA с другой идентичностью отклоняется.

Шаги оператора:

1. Создайте сертификаты на доверенной машине. Ключ CA остаётся в `--ca-dir`, вне каталога, который читает Compose; храните его офлайн и сделайте резервную копию:

   ```bash
   uv run --frozen python scripts/generate_internal_tls.py \
     --output-dir /etc/university/tls --ca-dir /root/university-internal-ca
   ```

   Утилита пишет в `--output-dir` тринадцать файлов (сертификат CA, а также сертификат и ключ каждого сервиса). Листовые сертификаты действуют 180 дней (`--leaf-days`), CA пять лет (`--ca-days`).
2. Задайте `INTERNAL_TLS_SOURCE_DIR=/etc/university/tls`. Compose монтирует файлы как file secrets и не меняет uid, gid и режим, поэтому выдайте чтение каждого ключа тому пользователю, который его читает: `gateway-grpc-client.key` для gateway, `file-processor-grpc-server.key` и `file-processor-health-client.key` только для file-processor (оба UID 65532 в штатных образах), `temporal-frontend.key` для Temporal (UID 1000), `tempo-otlp.key` для Tempo (UID 10001), `object-storage.key` для объектного хранилища (root). Сертификаты публичные. Не делайте ключи доступными всем.
3. Запускайте командой из четырёх файлов выше. Если любое production-требование не выполнено, gateway, ws-hub и file-processor останавливаются при старте и называют недостающую переменную; с `--profile temporal` `docker compose ps` показывает file-processor healthy только после успешного TLS health probe.
4. Обновляйте до истечения листовых сертификатов: повторите ту же команду с тем же `--ca-dir` и `--force`, затем перезапустите затронутые сервисы (они читают сертификаты один раз). Чтобы заменить сам CA, создайте новый `--ca-dir`, выпустите новые листовые сертификаты и перезапустите всё вместе.

Контейнеры Go-сервисов доверяют только внутреннему CA (`SSL_CERT_FILE` указывает на него). Сервису, которому нужен публичный HTTPS-адрес (например, Sentry DSN на gateway), нужен набор, содержащий и публичные корневые сертификаты.

Plaintext остаётся в двух местах, не входящих в это решение: внутренний HTTP к backend (`http://backend:8000` от gateway, ws-hub, frontend и file-processor, [ADR-054](adr/ADR-054-mvp-docker-compose-deployment-target.md)) и соединения NATS, Redis и PostgreSQL. Стеки разработки, тестов и live (`docker-compose.full.yml`, `docker-compose.live.yml`, `docker-compose.test*.yml`, `start-docker.ps1`) остаются явно непроизводственными и без TLS.

### Один источник внутреннего HMAC-секрета

`INTERNAL_HMAC_SECRET` подписывает заголовки идентичности, которые добавляет gateway, и доказательства права на обработку файлов. В production-стеке backend, gateway (`INTERNAL_HMAC_SECRET_FILE`, `FILE_PROCESSING_CAPABILITY_SECRET_FILE`) и file-processor (`FP_PROCESSING_CAPABILITY_SECRET_FILE`) читают один и тот же секрет Compose `internal_hmac_secret`, поэтому значения не могут разойтись. Helm делает то же через ключ `internal-hmac-secret` application Secret. Отсутствующее, пустое или слабое значение останавливает каждый Go-сервис при старте в production-режиме.

## Docker image

- `frontend.Dockerfile` использует отдельные stages для сборки Rust/WASM, установки build/runtime-зависимостей и TanStack Start SSR. Финальный образ использует закреплённую по digest ссылку `node:24.24.0-alpine3.24`, запускается непривилегированным пользователем `app` (UID `10001`) и содержит только production-зависимости, WASM-пакеты, `dist/` и SSR launcher.
- `VITE_BACKEND_ORIGIN` остаётся build-time fallback для фронтенда. Node SSR сначала читает runtime-переменную `BACKEND_ORIGIN`, поэтому один immutable image можно безопасно использовать с разными Compose/Helm service names; chart и Compose уже задают внутренний адрес backend. Браузерные API-запросы остаются same-origin и идут через gateway.
- Статику и SSR отдаёт `frontend/scripts/server-prod.mjs`: файлы в `/assets/` и `/fonts/` получают `Cache-Control: public, max-age=31536000, immutable`, HTML — `no-store, private, max-age=0`, `/sw.js` и `/registerSW.js` — `no-store, no-cache, must-revalidate, max-age=0`, прочая статика — `no-cache`.
- Контейнер слушает порт `3000` во внутренней сети `frontend_net`; Compose публикует Caddy на хостовых портах `80` и `443`. Локальный full-Compose Caddyfile обслуживает приложение на `:80` без HTTPS redirect; в production браузерный трафик должен идти через HTTPS. Caddy проксирует запросы на `frontend:3000`. Docker healthcheck проверяет `/healthz` внутри контейнера, а `start-docker.ps1` отдельно проверяет отрисованный `/login` через Caddy.

Используйте [инструкцию по запуску полного стека Compose](../README.md#2-ignition), чтобы собрать фронтенд и запустить его через Caddy вместе с API-шлюзом и WebSocket-сервисом.

## Edge reverse proxy

Конфигурация edge-маршрутизации — `infrastructure/Caddyfile` для полного стека (`docker-compose.full.yml`, его запускает `start-docker.ps1`) и `services/caddy/Caddyfile` для базового `docker-compose.yml`: Caddy проксирует SSR на `frontend:3000`, API на gateway/backend и WebSocket-трафик на ws-hub под одним origin. Это исключает CORS/Service Worker расхождения. Если окружение требует Nginx, он должен проксировать Node SSR, а не отдавать `dist/client` как SPA:

```nginx
server {
    listen 443 ssl;
    server_name app.example.com;

    location / {
        proxy_pass http://frontend:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /static/ {
        proxy_pass https://api.example.com/static/;
        proxy_set_header Host api.example.com;
        proxy_set_header X-Forwarded-Proto https;
        proxy_redirect off;
    }
}
```

> Для браузера предпочтителен same-origin edge. `BACKEND_ORIGIN` предназначен для runtime SSR, а `VITE_BACKEND_ORIGIN` — только build-time fallback; внутренние service DNS нельзя публиковать в клиентский bundle.

## Часовой пояс кампуса

`CAMPUS_TIMEZONE` задаёт часовой пояс IANA для повторяющихся занятий,
напоминаний и экспорта календаря; значение по умолчанию — `UTC`.
В production используется `Europe/Moscow`: `docker-compose.prod.yml` задаёт его
для backend и обоих worker, а `.github/scripts/deploy-helm.sh` задаёт
`backend.config.campusTimezone` для production-релизов Helm, и chart передаёт
его backend и обоим worker. Development, CI и staging сохраняют `UTC`.
Для других локальных Compose-стеков задайте его в `.env.docker`, в Helm —
в `backend.config.campusTimezone`, поскольку staging и production отклоняют
`backend.env`. Сервер рассчитывает даты занятий по часовому поясу кампуса,
браузер форматирует полученные моменты времени для отображения. Тихие часы —
это локальное время в поясе, который браузер пользователя передаёт вместе с
настройками уведомлений (`preferences.timezone`, проверяется как ключ IANA);
для аккаунта без такого пояса тихие часы считаются в `CAMPUS_TIMEZONE`.

## Настройка доверия к proxy IP для rate limit

Код rate limit использует forwarded-заголовки только при явной настройке
непосредственного peer и цепочки proxy. В Compose GATEWAY_TRUSTED_PROXIES
задаёт точные адреса proxy, видимые Gateway, WS_HUB_TRUSTED_PROXIES — адреса,
видимые ws-hub, а backend получает TRUSTED_PROXIES из .env.docker. Полный
Compose-стек использует динамические адреса общих сетей (`scripts/live_stand.py`
автоматически определяет и обновляет адреса proxy для owned live-стенда; обычный
запуск `start-docker.ps1` адреса proxy не обнаруживает). Не доверяйте всей сети
public или широкой private-сети. Задавайте адреса по фактической топологии и
обновляйте настройки при их изменении. Если перед Caddy стоит внешний
балансировщик, настройте доверие Caddy только к его реальным адресам и
проверьте очищенную forwarded-цепочку.

В Helm задайте `gateway.config.trustedProxies` и `wsHub.config.trustedProxies` по
реальным адресам/CIDR ingress. В `backend.config.trustedProxies` задайте Gateway и
только те upstream hops, которые остаются в очищенной цепочке. NetworkPolicy
ограничивает доступ, но не настраивает доверие приложения к заголовкам.
Не используйте предполагаемые адреса или CIDR всего кластера/private-сети.
Staging values намеренно не содержат предположительных внешних адресов. В
staging/production Helm render проверяет значения `trustedProxies` для каждого
включённого Ingress-маршрута к Gateway или ws-hub. Перед проверкой длина CIDR
префикса нормализуется, включая запись с ведущими нулями. Render завершается
ошибкой, если после нормализации список пуст или содержит только loopback,
универсальный маршрут `/0`, любую половину IPv6 `/1`, полный RFC1918-блок или
суперсеть, покрывающую `10.0.0.0/8`, `172.16.0.0/12` или `192.168.0.0/16`,
полный IPv6 ULA-блок `fc00::/7` или суперсеть, покрывающую его, либо полный блок
IPv6 Global Unicast `2000::/3` или суперсеть, покрывающую его (см. [реестр
адресного пространства IPv6 IANA](https://www.iana.org/assignments/ipv6-address-space/)),
IPv4-mapped диапазон, покрывающий все IPv4 адреса, либо IPv4-mapped peer вне
loopback. Для mapped non-loopback peer задавайте native IPv4 адрес или CIDR.
IPv4-mapped `127.0.0.0/8` считается loopback: сам по себе он не удовлетворяет
требованию non-loopback peer, но может сосуществовать с отдельным допустимым
non-loopback адресом. Более узкие private IPv4 и IPv6 CIDR остаются допустимыми;
произвольного минимального размера подсети нет.

Эта fail-closed проверка валидирует входные значения, но не обнаруживает и не
подтверждает текущую топологию или фактические source IP ingress. Оператор должен
получить реальные peers из конфигурации развертывания. Адреса TEST-NET и IPv6
documentation prefixes в contract tests являются только тестовыми фикстурами и
не предназначены для deployment. Для development и direct-mode render диапазоны
ingress proxy не требуются.

## Системные зависимости backend

- Для серверной проверки контента файлов используется `python-magic`, поэтому на хостах с backend нужно установить пакеты `libmagic` (например, `apt install libmagic1 libmagic-dev` для Debian/Ubuntu или `apk add file` в Alpine).
- Для антивирусной проверки загружаемых файлов поднимите сервис `clamd` (например, из пакета `clamav-daemon` или Docker-образа `clamav/clamav`).
  - Включите проверку, установив `EVENT_FILE_SCANNER_ENABLED=true`.
  - По умолчанию backend подключается к `clamd` по TCP (`EVENT_FILE_SCANNER_HOST` и `EVENT_FILE_SCANNER_PORT`, стандартно `127.0.0.1:3310`).
  - Для Unix-сокета укажите путь через `EVENT_FILE_SCANNER_SOCKET` (приоритетнее хоста/порта).
  - Таймаут подключения задаётся переменной `EVENT_FILE_SCANNER_TIMEOUT` (секунды).
  - Эндпоинт `/healthz` проверяет доступность сканера лёгкой командой `PING` без загрузки тестовых данных.
  - Он же помечает `db` как `error`, если `alembic_version` в базе не совпадает с текущим `head`.
  - При недоступности сканера запросы загрузки файлов вернут HTTP 503, а при обнаружении угрозы — HTTP 422 с локализованным сообщением.
- Отправка писем (например, восстановления пароля) должна выполняться неблокирующе. Письма из очереди отправляются через асинхронный `aiosmtplib.SMTP` (`app/tasks/email.py`), не блокируя event loop; при кастомизации не вызывайте синхронный `smtplib` напрямую из корутин.

## Notifications worker

- Для корректной отправки push-уведомлений запустите отдельный воркер: `python -m app.workers.notifications`.
- Отдельный воркер по умолчанию слушает `127.0.0.1:9101` для `/healthz` и `/metrics`. Адрес задаётся через `NOTIFICATIONS_WORKER_METRICS_HOST`, порт — через `NOTIFICATIONS_WORKER_METRICS_PORT`; порт `0` отключает listener. `docker-compose.yml` слушает внутри контейнера и публикует доступ на хосте через `127.0.0.1:9102`; `docker-compose.full.yml` не публикует порт воркера на хосте.
- В docker-compose уже добавлен сервис `notifications-worker` с политикой перезапуска `unless-stopped`.
- Этот же воркер проверяет цепочки аудита после запуска и каждую ночь в 02:00 UTC ([ночная проверка](runbooks/audit-chain.md#nightly-check)).
- Helm chart тоже запускает этот воркер (`notificationsWorker`): всегда один pod, стратегия `Recreate`. Перед обновлением существующего релиза добавьте в connection Secret ключ `notifications-database-url` с логином `ue_worker` или задайте `notificationsWorker.enabled=false`.

## Файлы, которые не удалось убрать из хранилища

Файлы удалённых сообщений и чатов (очищенная история, удалённый чат, группа,
из которой вышел последний участник) убирает outbox worker после фиксации в базе
(событие `chat.attachment_cleanup_requested`). Пока хранилище недоступно, worker
делает `OUTBOX_MAX_RETRIES` попыток (по умолчанию 5, за считаные секунды) и
переносит событие в таблицу dead letter. Само оно повторно не выполняется: чата и
сообщений уже нет, а файлы лежат в хранилище, пока администратор не вернёт
событие в очередь.

- Где это видно: `GET /api/v1/admin/dlq/outbox` перечисляет открытые записи,
  начиная с новых; worker пишет в лог `OutboxWorker: event moved to DLQ`.
- Как вернуть в очередь: когда хранилище снова работает, вызовите
  `POST /api/v1/admin/dlq/outbox/{failure_id}/requeue` для каждой записи (запрос
  администратора с заголовком `X-Internal-Token`).

## Расписание периодической очистки

API запускает один почасовой планировщик (`app/core/lifespan.py::_periodic_scheduler_loop`; стартовый джиттер 0–60 с разносит нагрузку при rolling deploy). Периодичность задана в коде и не настраивается для отдельных задач:

| Периодичность         | Задачи                                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| каждый час            | stories, истёкшие не менее 90 дней назад, устаревшие токены сброса пароля, токены смены e-mail, MFA-челленджи                                  |
| каждые 6 часов        | истёкшие и отозванные сессии                                                                                                                   |
| ежедневно в 02:00 UTC | устаревшие уведомления, privacy-артефакты, изображения событий без ссылок на них                                                               |

Окна хранения настраиваются (`NOTIFICATIONS_RETENTION_DAYS`, `PASSWORD_RESET_CLEANUP_RETENTION_MINUTES`, `EMAIL_CHANGE_CLEANUP_RETENTION_MINUTES`, `MFA_CHALLENGE_CLEANUP_GRACE_PERIOD_SECONDS`, `SESSION_RETENTION_DAYS`, `EVENT_IMAGE_ORPHAN_RETENTION_HOURS`, ...).
Задачи с точкой входа модуля можно запустить вручную, например `python -m app.services.session_cleanup` или `python -m app.services.mfa_challenge_cleanup`.
Следите за метриками `periodic_task_*_runs_total`, `_errors_total` и `_deleted_total` для задач, которые их публикуют (см. [Метрики фоновых задач](#метрики-фоновых-задач)).
Очистка изображений событий (`app/services/event_image_cleanup.py`) не имеет точки входа `__main__` (`python -m app.services.event_image_cleanup` завершается с кодом 0 и ничего не делает), а из метрик `periodic_task_*` регистрирует все четыре, но увеличивает только `errors_total`. Если row-level security фильтрует её сессию или не видно ни одного события, она ничего не удаляет, а пока какая-то старая загрузка выглядит неиспользуемой, пишет в лог `event_image_cleanup_refused` и увеличивает `periodic_task_event_image_cleanup_errors_total`; поэтому под обычными ролями приложения она ничего не удаляет (`event_image_orphans_removed` — строка запуска, который удаляет). Чтобы освободить место, запустите `python -m app.management.reclaim_event_images` с учётной записью миграций ([хранение изображений событий](runbooks/event-image-retention.md#reclaiming-by-hand), на английском).

Успешный logout и операции отзыва сессий помечают существующие строки сессий полем `revoked_at`, а не удаляют их сразу. `/auth/sessions` отфильтровывает отозванные строки. Плановая или ручная очистка сессий удаляет истёкшие или отозванные строки; наличие отозванной строки само по себе не означает, что отзыв не сработал.

### Workflow «Weekly cleanup» до первого развёртывания

Workflow GitHub Actions `weekly-cleanup.yml` запускает `python -m app.management.weekly_cleanup`: проверяет внешний ключ push-подписок и удаляет подписки, не использовавшиеся 180 дней. Развёрнутой базы данных пока нет, поэтому workflow запускается только вручную. Без секретов `DATABASE_URL` и `SECRET_KEY` он намеренно завершается ошибкой. При первом развёртывании:

1. добавьте в репозиторий секреты `DATABASE_URL` и `SECRET_KEY` этого развёртывания (база должна быть доступна из GitHub-hosted runner);
2. запустите workflow вручную из `main` (`gh workflow run weekly-cleanup.yml --ref main`) и проверьте лог;
3. верните еженедельный триггер (`schedule` с `cron: "0 3 * * 1"`), в `quality/ci-check-catalog.json` — событие `schedule` и профиль `nightly`, и обновите контрактный тест `tests/test_workflow_gate_hardening_contract.py`.
