import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import process from "node:process"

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
  return {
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
        const name = env.COMPOSE_PROJECT_NAME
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
      try {
        emit(
          `UE_LIVE_PUSH_LEDGER_V1 project=${project} retry=${retry} scenario=${scenario} ${
            result ?? `row=unavailable reason=${reason}`
          }\n`
        )
      } catch {
        // Nor may its sink.
      }
    },
  }
}
