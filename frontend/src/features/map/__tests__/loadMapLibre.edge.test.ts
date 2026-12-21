import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mockState = vi.hoisted(() => ({
  workerUrl: "/assets/maplibre-worker-hash.mjs",
  setWorkerUrl: vi.fn(),
  createTrustedScriptURL: vi.fn(),
  workerCalls: [] as Array<{
    constructorName: string
    scriptURL: unknown
    options: unknown
  }>,
}))

vi.mock("maplibre-gl", () => ({ setWorkerUrl: mockState.setWorkerUrl }))
vi.mock("@/utils/trustedTypes", () => ({
  createTrustedScriptURL: mockState.createTrustedScriptURL,
}))
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?url", () => ({
  get default() {
    return mockState.workerUrl
  },
}))

class InitialWorker {
  constructor(scriptURL: string | URL, options?: WorkerOptions) {
    mockState.workerCalls.push({ constructorName: "InitialWorker", scriptURL, options })
  }
}

class ReplacementWorker {
  constructor(scriptURL: string | URL, options?: WorkerOptions) {
    mockState.workerCalls.push({ constructorName: "ReplacementWorker", scriptURL, options })
  }
}

describe("loadMapLibre worker proxy reinstallation", () => {
  beforeEach(() => {
    mockState.workerUrl = "/assets/maplibre-worker-hash.mjs"
    mockState.setWorkerUrl.mockReset()
    mockState.createTrustedScriptURL.mockReset()
    mockState.createTrustedScriptURL.mockImplementation((value: string) => ({ value }))
    mockState.workerCalls.length = 0
    vi.stubGlobal("Worker", InitialWorker)
    vi.resetModules()
    vi.doUnmock("@/components/map/MapLibreMap")
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("wraps a replaced global Worker constructor on retry even when the worker URL is unchanged", async () => {
    mockState.setWorkerUrl.mockImplementationOnce(() => {
      throw new Error("transient MapLibre worker registration failure")
    })
    vi.doMock("@/components/map/MapLibreMap", () => ({ MapLibreMapComponent: () => null }))
    const trustedURL = Object.freeze({ toString: () => mockState.workerUrl })
    mockState.createTrustedScriptURL.mockReturnValue(trustedURL)

    const { loadMapLibre } = await import("@/features/map/loadMapLibre")

    await expect(loadMapLibre()).rejects.toThrow("transient MapLibre worker registration failure")
    const firstInstalledProxy = globalThis.Worker
    expect(firstInstalledProxy).not.toBe(InitialWorker)

    // Simulate another runtime shim replacing globalThis.Worker before retry.
    vi.stubGlobal("Worker", ReplacementWorker)

    await expect(loadMapLibre()).resolves.toHaveProperty("default")
    expect(globalThis.Worker).not.toBe(ReplacementWorker)
    expect(globalThis.Worker).not.toBe(firstInstalledProxy)

    const worker = new Worker(mockState.workerUrl, { type: "module" })
    expect(worker).toBeInstanceOf(ReplacementWorker)
    expect(mockState.createTrustedScriptURL).toHaveBeenCalledExactlyOnceWith(mockState.workerUrl)
    expect(mockState.workerCalls).toEqual([
      {
        constructorName: "ReplacementWorker",
        scriptURL: trustedURL,
        options: { type: "module" },
      },
    ])
  })

  it("rejects a retry if global Worker was removed after a prior installation attempt", async () => {
    mockState.setWorkerUrl.mockImplementationOnce(() => {
      throw new Error("transient MapLibre worker registration failure")
    })
    vi.doMock("@/components/map/MapLibreMap", () => ({ MapLibreMapComponent: () => null }))

    const { loadMapLibre } = await import("@/features/map/loadMapLibre")

    await expect(loadMapLibre()).rejects.toThrow("transient MapLibre worker registration failure")

    vi.stubGlobal("Worker", undefined)

    await expect(loadMapLibre()).rejects.toThrow("MapLibre requires the browser Worker constructor")
    expect(mockState.setWorkerUrl).toHaveBeenCalledTimes(1)
  })
})
