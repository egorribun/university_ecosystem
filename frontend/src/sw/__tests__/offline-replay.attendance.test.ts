import { IDBFactory } from "fake-indexeddb"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { OFFLINE_DEAD_LETTER_MESSAGE_TYPE } from "@/constants/serviceWorkerMessages"
import { reportRecord } from "@/tests/helpers/offlineQueue"
import { warn } from "../logger"
import {
  addRecord,
  initOfflineQueue,
  processOfflineQueues,
  readPendingReports,
  STORES,
} from "../offline"
import { isRetryableReplayStatus } from "../replayPolicy"
import * as swUtils from "../utils"

vi.mock("../logger", () => ({ warn: vi.fn(), error: vi.fn() }))

const NOW = 1_800_000_000_000
const SESSION = "session-A"
const CSRF = "csrf-token-A"
const ORIGIN = window.location.origin
const CONFLICT_DETAIL = "Cannot cancel registration after the event has ended"

function answeringWindow(answer: unknown = { csrfToken: CSRF, sessionNonce: SESSION }) {
  return {
    url: "http://localhost/",
    postMessage: vi.fn((_message: unknown, transfer?: MessagePort[]) => {
      transfer?.[0]?.postMessage(answer)
    }),
  }
}

function stubWindows(windows: unknown[]) {
  vi.stubGlobal("clients", { matchAll: vi.fn().mockResolvedValue(windows) })
}

describe("offline replay for event attendance cancellation", () => {
  let broadcastSpy: MockInstance<typeof swUtils.broadcastMessage>

  beforeEach(async () => {
    vi.stubGlobal("indexedDB", new IDBFactory())
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    vi.spyOn(Date, "now").mockReturnValue(NOW)
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    broadcastSpy = vi.spyOn(swUtils, "broadcastMessage").mockResolvedValue(undefined)
    await initOfflineQueue()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, "locks")
  })

  it("treats HTTP 409 as non-retryable", () => {
    expect(isRetryableReplayStatus(409)).toBe(false)
  })

  it("dead-letters a queued DELETE /api/v1/events/attendance on HTTP 409 without retrying", async () => {
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord({
        url: "/api/v1/events/attendance",
        method: "DELETE" as const,
        payload: { event_id: "event-1" },
        label: "attendance-cancel-1",
        idempotencyKey: "op-attendance-1",
        timestamp: 1,
        sessionNonce: SESSION,
      })
    )
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: CONFLICT_DETAIL }), {
        status: 409,
        statusText: "Conflict",
        headers: { "Content-Type": "application/json" },
      })
    )
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()
    await processOfflineQueues()

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/api/v1/events/attendance`, {
      method: "DELETE",
      headers: {
        Accept: "application/json",
        "X-CSRF-Token": CSRF,
        "Content-Type": "application/json",
        "Idempotency-Key": "op-attendance-1",
      },
      body: JSON.stringify({ event_id: "event-1" }),
      redirect: "manual",
      signal: expect.any(AbortSignal),
    })
    expect(await readPendingReports()).toEqual([])
    expect(broadcastSpy).toHaveBeenCalledExactlyOnceWith({
      type: OFFLINE_DEAD_LETTER_MESSAGE_TYPE,
      store: STORES.REPORT,
      reason: "status-409",
    })
    expect(warn).toHaveBeenCalledWith(
      "Dead-lettered offline record",
      expect.objectContaining({ store: STORES.REPORT, reason: "status-409" })
    )
  })
})
