import { afterEach, describe, expect, it, vi } from "vitest"

import { broadcastMessage, isOnline } from "../utils"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("service-worker utilities", () => {
  it("treats a missing navigator as online and otherwise follows onLine", () => {
    vi.stubGlobal("self", { navigator: undefined })
    expect(isOnline()).toBe(true)

    vi.stubGlobal("self", { navigator: { onLine: true } })
    expect(isOnline()).toBe(true)

    vi.stubGlobal("self", { navigator: { onLine: false } })
    expect(isOnline()).toBe(false)
  })

  it("broadcasts a message to every window client", async () => {
    const first = { postMessage: vi.fn() }
    const second = { postMessage: vi.fn() }
    const matchAll = vi.fn().mockResolvedValue([first, second])
    vi.stubGlobal("self", { clients: { matchAll } })

    const message = { type: "SYNC_COMPLETE" }
    await broadcastMessage(message)

    expect(matchAll).toHaveBeenCalledWith({ type: "window" })
    expect(first.postMessage).toHaveBeenCalledWith(message)
    expect(second.postMessage).toHaveBeenCalledWith(message)
  })
})
