import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

type HeartbeatPing = { connection: number; nonce: string }
type ClientClose = { code: number | undefined; reason: string | undefined }

const HEARTBEAT_INTERVAL_MS = 30_000
const HEARTBEAT_ACK_TIMEOUT_MS = 10_000
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const RECONNECT_JITTER_FACTOR = 0.5
const CAPPED_RECONNECT_DELAY_MS = RECONNECT_MAX_DELAY_MS * RECONNECT_JITTER_FACTOR
const CONTINUED_RECONNECT_ATTEMPTS = 12
const URL_STATE_E2E_ACTIVE = process.env.URL_STATE_E2E === "true"

test.describe("messenger heartbeat blackhole", () => {
  test.skip(
    !URL_STATE_E2E_ACTIVE,
    "Requires URL_STATE_E2E=true build with VITE_LHCI=true auth bypass and messenger realtime enabled"
  )
  test.skip(
    ({ browserName }) => browserName !== "chromium",
    "clock-controlled WebSocket proof is chromium-only"
  )

  test("native browser WebSocket keeps retrying at capped backoff through a silent heartbeat blackhole", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
    await page.clock.install({ time: new Date("2026-10-23T10:00:00Z") })
    await page.addInitScript(() => {
      // Reconnect delay uses full jitter; keep Math.random at 0.5 for deterministic
      // backoff delays (500, 1000, 2000, 4000, 8000, then capped at 15000 ms)
      // while leaving the cryptographic heartbeat nonce source intact.
      Math.random = () => 0.5
    })

    const pings: HeartbeatPing[] = []
    const clientCloses: ClientClose[] = []
    let routedConnections = 0

    try {
      await useMockApi(page, { mockWebSocket: false })
      await page.routeWebSocket("**/ws/chat*", (socket) => {
        const connection = ++routedConnections
        // Deliberately blackhole every application message: no pong, no
        // server-originated data, and no server-originated close frame.
        socket.onMessage((message) => {
          if (typeof message !== "string") return
          try {
            const parsed = JSON.parse(message) as { type?: unknown; nonce?: unknown }
            if (parsed.type === "heartbeat_ping" && typeof parsed.nonce === "string") {
              pings.push({ connection, nonce: parsed.nonce })
            }
          } catch {
            // Other valid client messages are irrelevant to this transport proof.
          }
        })
        socket.onClose((code, reason) => {
          clientCloses.push({ code, reason })
        })
      })

      await page.goto("/messenger", { waitUntil: "domcontentloaded", timeout: 30_000 })
      await expect.poll(() => routedConnections).toBe(1)

      for (let attempt = 0; attempt < CONTINUED_RECONNECT_ATTEMPTS; attempt += 1) {
        await page.clock.runFor(HEARTBEAT_INTERVAL_MS + 1)
        await expect.poll(() => pings.length).toBe(attempt + 1)
        expect(pings[attempt]?.nonce).toMatch(/^[0-9a-f]{32}$/)

        await page.clock.runFor(HEARTBEAT_ACK_TIMEOUT_MS + 1)
        await expect.poll(() => clientCloses.length).toBe(attempt + 1)
        expect(clientCloses[attempt]).toEqual({ code: 4000, reason: "heartbeat_timeout" })

        const expectedDelay = Math.floor(
          RECONNECT_JITTER_FACTOR *
            Math.min(RECONNECT_BASE_DELAY_MS * 2 ** attempt, RECONNECT_MAX_DELAY_MS)
        )
        if (expectedDelay === CAPPED_RECONNECT_DELAY_MS) {
          await page.clock.runFor(CAPPED_RECONNECT_DELAY_MS - 1_000)
          expect(routedConnections).toBe(attempt + 1)
          await page.clock.runFor(1_000 + 2)
          await expect.poll(() => routedConnections).toBe(attempt + 2)
        } else {
          await page.clock.runFor(expectedDelay + 2)
          await expect.poll(() => routedConnections).toBe(attempt + 2)
        }
      }

      expect(routedConnections).toBe(CONTINUED_RECONNECT_ATTEMPTS + 1)
      await page.clock.runFor(HEARTBEAT_INTERVAL_MS + 1)
      await expect.poll(() => pings.length).toBe(CONTINUED_RECONNECT_ATTEMPTS + 1)
      expect(pings[CONTINUED_RECONNECT_ATTEMPTS]?.nonce).toMatch(/^[0-9a-f]{32}$/)
    } finally {
      await page.clock.resume()
    }
  })
})
