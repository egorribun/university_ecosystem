import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { getDatabase } = vi.hoisted(() => ({ getDatabase: vi.fn() }))

vi.mock("../index", () => ({ getDatabase }))

import { getDatabaseLazily } from "../lazy"

beforeEach(() => {
  getDatabase.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("RxDB runtime closure", () => {
  it("loads the IndexedDB module only when the lazy boundary is invoked", async () => {
    const database = { schedule: {} }
    getDatabase.mockResolvedValue(database)

    await expect(getDatabaseLazily()).resolves.toBe(database)
    expect(getDatabase).toHaveBeenCalledOnce()
  })
})
