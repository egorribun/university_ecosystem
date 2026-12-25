import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import process from "node:process"
import { clearTimeout, setTimeout } from "node:timers"
import { URL } from "node:url"

// Read what the owned stand's own database recorded about one notification's
// Web Push, after a native notification did not appear. Read only. The protocol
// carries fixed classes, small numbers and the attempt time: never an endpoint,
// key, identity or error text. The record says what our server saw, not whether
// the push service later delivered an accepted push.
const scenarios = new Set(["chat", "reply"])
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const composeProject = /^[a-z0-9][a-z0-9_-]{0,62}$/u
const containerId = /^[0-9a-f]{64}$/u
const utcSecond = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u
const statuses = new Set(["sent", "gone", "error", "skipped_topic", "skipped_no_subscription"])
const outboxStatuses = new Set(["pending", "processed", "failed"])

export function pushLedgerQuery(notificationId, endpointSha256) {
  return `
WITH notification AS (
  SELECT created_at FROM notifications WHERE id = '${notificationId}'
), delivery AS (
  SELECT d.status, d.status_code, d.attempted_at, d.detail, d.subscription_id,
    encode(sha256(convert_to(s.endpoint, 'UTF8')), 'hex') = '${endpointSha256}' AS current
  FROM notification_deliveries d
  LEFT JOIN push_subscriptions s ON s.id = d.subscription_id
  WHERE d.notification_id = '${notificationId}' AND d.channel = 'webpush'
)
SELECT json_build_object(
  'notification', EXISTS (SELECT 1 FROM notification),
  'rows', (SELECT count(*) FROM delivery),
  'delivery', (SELECT row_to_json(found) FROM (
    SELECT COALESCE(delivery.current, false) AS current, delivery.status, delivery.status_code AS code, delivery.detail,
      to_char(delivery.attempted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS attempted,
      round(extract(epoch FROM delivery.attempted_at - notification.created_at) * 1000) AS after_ms,
      EXISTS (
        SELECT 1 FROM notification_delivery_once claim
        WHERE claim.notification_id = '${notificationId}'
          AND claim.subscription_id = delivery.subscription_id AND claim.channel = 'webpush'
      ) AS claimed
    FROM delivery, notification
    -- A subscription the provider reported gone is removed, so its row stays
    -- readable when no row matches the browser's endpoint.
    ORDER BY delivery.current DESC NULLS LAST, delivery.attempted_at DESC LIMIT 1
  ) found),
  'outbox', (SELECT row_to_json(found) FROM (
    SELECT status, error_count AS errors FROM stored_events
    WHERE event_type = 'notification.delivery_requested'
      AND (payload::jsonb -> 'notification_ids') ? '${notificationId}'
    ORDER BY created_at DESC LIMIT 1
  ) found)
);
`
}

const bounded = (value, minimum, maximum) =>
  Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : "none"

// The stored detail can hold transport error text, so only its class leaves.
const failureClass = (detail) => {
  if (detail === null || detail === "") return "none"
  if (detail === "push provider rejected delivery") return "provider-rejected"
  if (detail === "push delivery timed out") return "timeout"
  return typeof detail === "string" && detail.startsWith("exception:") ? "exception" : "transport"
}

export function describePushLedger(record) {
  const { delivery, outbox } = record
  const row = !record.notification
    ? "no-notification"
    : !delivery
      ? "none"
      : delivery.current === true
        ? "current"
        : "other-subscription"
  const fields = [
    `row=${row}`,
    `rows=${bounded(record.rows, 0, 99)}`,
    `status=${delivery ? (statuses.has(delivery.status) ? delivery.status : "other") : "none"}`,
    `code=${bounded(delivery?.code, 100, 599)}`,
    `attempted=${utcSecond.test(delivery?.attempted) ? delivery.attempted : "none"}`,
    `after-ms=${bounded(delivery?.after_ms, 0, 86_400_000)}`,
    `failure=${delivery ? failureClass(delivery.detail) : "none"}`,
    `claim=${delivery?.claimed === true ? "held" : "none"}`,
    `outbox=${outbox ? (outboxStatuses.has(outbox.status) ? outbox.status : "other") : "missing"}`,
    `outbox-errors=${bounded(outbox?.errors, 0, 99)}`,
  ]
  return fields.join(" ")
}

// Runs inside the service worker. It only counts and passes every call through:
// push events, the status of the worker's recipient check and the outcome of
// showNotification. Nothing of a message, request or response is kept.
export function installPushWorkerProbe() {
  const worker = globalThis
  worker.__uePushProbe = { push: 0, check: "none", show: 0, rejected: 0 }
  if (worker.__uePushProbeInstalled) return
  worker.__uePushProbeInstalled = true
  worker.addEventListener("push", () => {
    worker.__uePushProbe.push += 1
  })
  const fetch = worker.fetch.bind(worker)
  worker.fetch = (input, init) => {
    const response = fetch(input, init)
    if (String(input?.url ?? input).endsWith("/api/v1/users/me")) {
      response.then(
        ({ status }) => {
          worker.__uePushProbe.check = status
        },
        () => {
          worker.__uePushProbe.check = "network"
        }
      )
    }
    return response
  }
  const registration = worker.registration
  const show = registration.showNotification.bind(registration)
  registration.showNotification = (title, options) => {
    worker.__uePushProbe.show += 1
    const shown = show(title, options)
    shown.catch(() => {
      worker.__uePushProbe.rejected += 1
    })
    return shown
  }
}

const readPushWorkerProbe = () => globalThis.__uePushProbe ?? null

export function describePushWorker(state) {
  if (!state) return "sw=gone"
  const check = state.check === "network" ? "network" : bounded(state.check, 100, 599)
  return `sw=watched sw-push=${bounded(state.push, 0, 99)} sw-check=${check} sw-show=${bounded(
    state.show,
    0,
    99
  )} sw-rejected=${bounded(state.rejected, 0, 99)}`
}

// A worker that stopped answers nothing, so every call into it is time-bounded.
const within = (promise, timeoutMs) => {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("service worker timeout")), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

const runDocker = (args, input, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "docker",
      args,
      { timeout: timeoutMs, maxBuffer: 16_384, windowsHide: true },
      (error, stdout) => (error ? reject(new Error("docker read failed")) : resolve(stdout))
    )
    // A child that exits before reading closes the pipe; the callback reports it.
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  })

export function createPushLedgerObservation(
  project,
  retry,
  { env = process.env, run = runDocker, emit = (line) => process.stdout.write(line) } = {}
) {
  const reported = new Set()
  let watched = null
  return {
    // Call before the message is sent: the probe sees only what follows.
    async watchWorker(page) {
      watched = null
      try {
        const origin = `${new URL(page.url()).origin}/`
        const worker = page
          .context()
          .serviceWorkers()
          .find((candidate) => candidate.url().startsWith(origin))
        if (!worker) return
        await within(worker.evaluate(installPushWorkerProbe), 2_000)
        watched = worker
      } catch {
        // Without the probe the record states that the worker was not watched.
      }
    },
    async report(scenario, notificationId, expectedEndpoint, timeoutMs) {
      if (
        !scenarios.has(scenario) ||
        reported.has(scenario) ||
        (project !== "desktop" && project !== "mobile") ||
        (retry !== 0 && retry !== 1)
      )
        return
      reported.add(scenario)
      let reason = "input"
      let result
      try {
        const name = env.LIVE_STAND_PROJECT
        if (
          uuid.test(notificationId) &&
          typeof expectedEndpoint === "string" &&
          expectedEndpoint.length > 0 &&
          typeof name === "string" &&
          composeProject.test(name) &&
          timeoutMs >= 1
        ) {
          const deadline = Date.now() + timeoutMs
          const remaining = () => Math.max(1, deadline - Date.now())
          reason = "container"
          const found = await run(
            [
              "ps",
              "--quiet",
              "--no-trunc",
              "--filter",
              `label=com.docker.compose.project=${name}`,
              "--filter",
              "label=com.docker.compose.service=postgres",
            ],
            "",
            remaining()
          )
          const id = found.trim()
          if (containerId.test(id)) {
            reason = "query"
            const digest = createHash("sha256").update(expectedEndpoint).digest("hex")
            const output = await run(
              [
                "exec",
                "--interactive",
                id,
                "sh",
                "-c",
                'exec psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
              ],
              pushLedgerQuery(notificationId, digest),
              remaining()
            )
            reason = "output"
            result = describePushLedger(JSON.parse(output))
          }
        }
      } catch {
        // The diagnostic must never replace the delivery failure.
      }
      let workerRecord = "sw=unavailable"
      if (watched) {
        try {
          const state = await within(watched.evaluate(readPushWorkerProbe), 1_000)
          workerRecord = describePushWorker(state)
        } catch {
          workerRecord = "sw=gone"
        }
      }
      try {
        emit(
          `UE_LIVE_PUSH_LEDGER_V1 project=${project} retry=${retry} scenario=${scenario} ${
            result ?? `row=unavailable reason=${reason}`
          } ${workerRecord}\n`
        )
      } catch {
        // Nor may its sink.
      }
    },
  }
}
