import { IDBFactory } from "fake-indexeddb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  initOfflineQueue,
  processPendingReports,
  readPendingReports,
  addRecord,
  STORES,
} from "../offline"
import { reportRecord } from "@/tests/helpers/offlineQueue"

vi.mock("../logger", () => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

const enqueue = (overrides: Record<string, unknown> = {}) =>
  addRecord(
    STORES.REPORT,
    reportRecord({
      url: "http://localhost/api/write",
      payload: { value: 1 },
      label: "queued",
      ...overrides,
    })
  )

describe("replay never sends an unbound record", () => {
  let onlineSpy: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory() as unknown as typeof globalThis.indexedDB
    onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    await initOfflineQueue()
    // A live window vouches for a session, so only the missing binding holds a record.
    const answeringWindow = {
      postMessage: (_message: unknown, transfer: MessagePort[]) =>
        transfer[0]?.postMessage({ csrfToken: "csrf-live", sessionNonce: "session-live" }),
    }
    vi.stubGlobal("clients", { matchAll: async () => [answeringWindow] })
  })

  afterEach(() => {
    onlineSpy.mockRestore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    globalThis.indexedDB = new IDBFactory() as unknown as typeof globalThis.indexedDB
  })

  it("does nothing while offline and when the queue is empty", async () => {
    onlineSpy.mockReturnValue(false)
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    await processPendingReports()
    expect(fetchMock).not.toHaveBeenCalled()

    onlineSpy.mockReturnValue(true)
    await processPendingReports()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("does not open a channel or send an unbound record even if the server would succeed", async () => {
    const closeMock = vi.fn()
    class ThrowingBroadcastChannel {
      postMessage() {
        throw new Error("channel unavailable")
      }

      close() {
        closeMock()
      }
    }
    vi.stubGlobal("BroadcastChannel", ThrowingBroadcastChannel)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal("fetch", fetchMock)

    await enqueue({ label: "success", idempotencyKey: "key-success" })
    await processPendingReports()

    expect(await readPendingReports()).toEqual([
      expect.objectContaining({ label: "success", retryCount: 0 }),
    ])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(closeMock).not.toHaveBeenCalled()
  })

  it("does not broadcast or increment retries for an unbound record", async () => {
    const closeMock = vi.fn()
    class TrackingBroadcastChannel {
      postMessage = vi.fn()

      close() {
        closeMock()
      }
    }
    vi.stubGlobal("BroadcastChannel", TrackingBroadcastChannel)
    const fetchMock = vi.fn().mockRejectedValue(new Error("network down"))
    vi.stubGlobal("fetch", fetchMock)

    await enqueue({ label: "failed", idempotencyKey: "key-failed" })
    await processPendingReports()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(closeMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([
      expect.objectContaining({ label: "failed", retryCount: 0 }),
    ])
  })

  it("preserves unbound records and retry counts regardless of prior retry state", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockRejectedValueOnce(new Error("network down"))
    vi.stubGlobal("fetch", fetchMock)
    vi.stubGlobal("BroadcastChannel", undefined)

    await enqueue({ label: "bad-request", idempotencyKey: "key-400" })
    await enqueue({ label: "server-error", idempotencyKey: "key-500" })
    await enqueue({ label: "network-error", idempotencyKey: "key-network" })
    await enqueue({ label: "exhausted", idempotencyKey: "key-exhausted", retryCount: 5 })

    await processPendingReports()

    const remaining = await readPendingReports()
    expect(remaining.map((record) => record.label)).toEqual([
      "bad-request",
      "server-error",
      "network-error",
      "exhausted",
    ])
    expect(remaining.map((record) => record.retryCount)).toEqual([0, 0, 0, 5])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([403, 404, 429, 500])(
    "does not send an unbound record even when the response would be %s",
    async (status) => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status })
      vi.stubGlobal("fetch", fetchMock)
      await enqueue({ label: `status-${status}`, idempotencyKey: `key-${status}` })

      await processPendingReports()

      const remaining = await readPendingReports()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(remaining).toEqual([
        expect.objectContaining({ label: `status-${status}`, retryCount: 0 }),
      ])
    }
  )

  it("retains the idempotency key and JSON payload of an unbound record", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal("fetch", fetchMock)
    await enqueue({
      label: "headers",
      idempotencyKey: "key-headers",
      payload: { value: "payload" },
    })

    await processPendingReports()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([
      expect.objectContaining({
        method: "POST",
        payload: { value: "payload" },
        idempotencyKey: "key-headers",
      }),
    ])
  })
})
