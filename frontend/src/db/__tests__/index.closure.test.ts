import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const {
  addRxPlugin,
  createRxDatabase,
  disableWarnings,
  getRxStorageDexie,
  wrappedValidateZSchemaStorage,
} = vi.hoisted(() => ({
  addRxPlugin: vi.fn(),
  disableWarnings: vi.fn(),
  createRxDatabase: vi.fn(),
  getRxStorageDexie: vi.fn(() => "dexie-storage"),
  wrappedValidateZSchemaStorage: vi.fn(({ storage }: { storage: unknown }) => ({
    storage,
  })),
}))

vi.mock("rxdb", () => ({
  addRxPlugin,
  createRxDatabase,
}))
vi.mock("rxdb/plugins/dev-mode", () => ({
  disableWarnings,
  RxDBDevModePlugin: "dev-mode-plugin",
}))
vi.mock("rxdb/plugins/storage-dexie", () => ({ getRxStorageDexie }))
vi.mock("rxdb/plugins/validate-z-schema", () => ({ wrappedValidateZSchemaStorage }))

let getDatabase: typeof import("../index").getDatabase
let resetDatabaseForTesting: typeof import("../index").resetDatabaseForTesting

const makeDatabase = (overrides: Record<string, unknown> = {}) => ({
  addCollections: vi.fn().mockResolvedValue(undefined),
  ...overrides,
})

beforeEach(async () => {
  vi.resetModules()
  const databaseModule = await import("../index")
  getDatabase = databaseModule.getDatabase
  resetDatabaseForTesting = databaseModule.resetDatabaseForTesting
  await resetDatabaseForTesting()
  vi.clearAllMocks()
})

afterEach(async () => {
  await resetDatabaseForTesting()
})

describe("RxDB database lifecycle", () => {
  it("treats an empty cache as an idempotent reset", async () => {
    await expect(resetDatabaseForTesting()).resolves.toBeUndefined()
    expect(createRxDatabase).not.toHaveBeenCalled()
  })

  it("does not register the noisy development plugin in the test runtime", async () => {
    vi.stubEnv("DEV", true)
    vi.stubEnv("MODE", "test")
    vi.resetModules()
    addRxPlugin.mockClear()

    try {
      await import("../index")
      expect(addRxPlugin).not.toHaveBeenCalled()
      expect(disableWarnings).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("registers the development plugin for an actual development build", async () => {
    vi.stubEnv("DEV", true)
    vi.stubEnv("MODE", "development")
    vi.resetModules()
    addRxPlugin.mockClear()

    try {
      await import("../index")
      expect(addRxPlugin).toHaveBeenCalledWith("dev-mode-plugin")
      // The checks stay on; only the repeated console banner is silenced.
      expect(disableWarnings).toHaveBeenCalledOnce()
      const [silenced] = disableWarnings.mock.invocationCallOrder
      const [registered] = addRxPlugin.mock.invocationCallOrder
      expect(silenced).toBeLessThan(registered ?? Number.NEGATIVE_INFINITY)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("does not register the development plugin in production", async () => {
    vi.stubEnv("DEV", false)
    vi.resetModules()
    addRxPlugin.mockClear()

    try {
      await import("../index")
      expect(addRxPlugin).not.toHaveBeenCalled()
      expect(disableWarnings).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("creates the validated database once and opens the Dexie collections", async () => {
    const database = makeDatabase()
    createRxDatabase.mockResolvedValue(database)

    const first = await getDatabase()
    const second = await getDatabase()

    expect(first).toBe(database)
    expect(second).toBe(database)
    expect(createRxDatabase).toHaveBeenCalledOnce()
    expect(createRxDatabase).toHaveBeenCalledWith({
      name: "university_ecosystem_rxdb",
      storage: { storage: "dexie-storage" },
    })
    expect(getRxStorageDexie).toHaveBeenCalledOnce()
    expect(wrappedValidateZSchemaStorage).toHaveBeenCalledWith({ storage: "dexie-storage" })
    expect(database.addCollections).toHaveBeenCalledOnce()
    expect(database.addCollections).toHaveBeenCalledWith({
      schedule: expect.objectContaining({ schema: expect.any(Object) }),
      notes: expect.objectContaining({ schema: expect.any(Object) }),
      messages: expect.objectContaining({ schema: expect.any(Object) }),
    })
  })

  it("removes a database when the testing double exposes remove", async () => {
    const remove = vi.fn().mockResolvedValue(undefined)
    const database = makeDatabase({ remove })
    createRxDatabase.mockResolvedValue(database)

    await getDatabase()
    await resetDatabaseForTesting()

    expect(remove).toHaveBeenCalledOnce()
  })

  it("closes a database when remove is unavailable", async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    const database = makeDatabase({ close })
    createRxDatabase.mockResolvedValue(database)

    await getDatabase()
    await resetDatabaseForTesting()

    expect(close).toHaveBeenCalledOnce()
  })

  it("clears the cache when a database exposes no cleanup method", async () => {
    const database = makeDatabase()
    createRxDatabase.mockResolvedValue(database)

    await getDatabase()
    await expect(resetDatabaseForTesting()).resolves.toBeUndefined()

    const replacement = makeDatabase()
    createRxDatabase.mockResolvedValueOnce(replacement)
    await expect(getDatabase()).resolves.toBe(replacement)
  })

  it("clears the cached promise when cleanup rejects", async () => {
    const remove = vi.fn().mockRejectedValue(new Error("cleanup failed"))
    const database = makeDatabase({ remove })
    createRxDatabase.mockResolvedValue(database)

    await getDatabase()
    await expect(resetDatabaseForTesting()).resolves.toBeUndefined()
    expect(remove).toHaveBeenCalledOnce()

    const replacement = makeDatabase()
    createRxDatabase.mockResolvedValueOnce(replacement)
    await expect(getDatabase()).resolves.toBe(replacement)
  })

  it("releases the open database before a purge and opens a fresh one afterwards", async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    const first = makeDatabase({ close })
    createRxDatabase.mockResolvedValueOnce(first)
    await getDatabase()
    const { purgeOfflineDatabase } = await import("../purge")

    await purgeOfflineDatabase()

    expect(close).toHaveBeenCalledOnce()
    const replacement = makeDatabase()
    createRxDatabase.mockResolvedValueOnce(replacement)
    await expect(getDatabase()).resolves.toBe(replacement)
  })

  it("purges while no database was opened", async () => {
    const { purgeOfflineDatabase } = await import("../purge")

    await expect(purgeOfflineDatabase()).resolves.toBeUndefined()
    expect(createRxDatabase).not.toHaveBeenCalled()
  })

  it("purges while the database is still being created and that creation fails", async () => {
    const creation = deferredDatabaseOperation<ReturnType<typeof makeDatabase>>()
    createRxDatabase.mockReturnValueOnce(creation.promise)
    const failed = getDatabase().catch((error: unknown) => error)
    const { purgeOfflineDatabase } = await import("../purge")

    const purging = purgeOfflineDatabase()
    const originalError = new Error("initialization failed")
    creation.reject(originalError)

    await expect(purging).resolves.toBeUndefined()
    await expect(failed).resolves.toBe(originalError)
  })

  it("clears the cached promise when database initialization rejects", async () => {
    createRxDatabase.mockRejectedValueOnce(new Error("initialization failed"))

    await expect(getDatabase()).rejects.toThrow("initialization failed")
    await expect(resetDatabaseForTesting()).resolves.toBeUndefined()

    const replacement = makeDatabase()
    createRxDatabase.mockResolvedValueOnce(replacement)
    await expect(getDatabase()).resolves.toBe(replacement)
  })
})

function deferredDatabaseOperation<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function expectOriginalInitializationError(results: PromiseSettledResult<unknown>[], error: Error) {
  for (const result of results) {
    expect(result.status).toBe("rejected")
    if (result.status === "rejected") {
      expect(result.reason).toBe(error)
    }
  }
}

function trackDatabaseCalls() {
  const calls: ReturnType<typeof getDatabase>[] = []
  return {
    request() {
      const call = getDatabase()
      calls.push(call)
      return call
    },
    settle() {
      return Promise.allSettled(calls)
    },
  }
}

describe("AUD-102 production initialization recovery", () => {
  it("shares a failed creation and caches a later successful retry", async () => {
    createRxDatabase.mockReset()
    const creation = deferredDatabaseOperation<ReturnType<typeof makeDatabase>>()
    const originalError = new Error("temporary database creation failure")
    const replacement = makeDatabase()
    const calls = trackDatabaseCalls()

    createRxDatabase.mockReturnValueOnce(creation.promise).mockResolvedValueOnce(replacement)

    const failedCallers = Promise.allSettled([calls.request(), calls.request()])

    try {
      expect(createRxDatabase).toHaveBeenCalledOnce()
      creation.reject(originalError)
      expectOriginalInitializationError(await failedCallers, originalError)

      const recovered = await Promise.all([calls.request(), calls.request()])
      expect(recovered[0]).toBe(replacement)
      expect(recovered[1]).toBe(replacement)
      expect(createRxDatabase).toHaveBeenCalledTimes(2)
      expect(replacement.addCollections).toHaveBeenCalledOnce()
      await expect(calls.request()).resolves.toBe(replacement)
      expect(createRxDatabase).toHaveBeenCalledTimes(2)
    } finally {
      creation.reject(originalError)
      await Promise.allSettled([creation.promise])
      await failedCallers
      await calls.settle()
    }
  })

  it("does not clear a newer cached creation when an idle reset races with creation rejection", async () => {
    createRxDatabase.mockReset()
    const firstCreation = deferredDatabaseOperation<ReturnType<typeof makeDatabase>>()
    const retryCreation = deferredDatabaseOperation<ReturnType<typeof makeDatabase>>()
    const originalError = new Error("stale database creation failed")
    const replacement = makeDatabase()
    const calls = trackDatabaseCalls()
    createRxDatabase
      .mockReturnValueOnce(firstCreation.promise)
      .mockReturnValueOnce(retryCreation.promise)
      .mockResolvedValue(replacement)

    // The empty-cache reset awaits a null sentinel. Start an older creation
    // before it resumes, then a newer one after the reset releases the cache.
    const idleReset = resetDatabaseForTesting()
    const initialCallers = Promise.allSettled([calls.request(), calls.request()])

    try {
      await idleReset
      const retryCallers = [calls.request(), calls.request()]
      expect(createRxDatabase).toHaveBeenCalledTimes(2)

      firstCreation.reject(originalError)
      expectOriginalInitializationError(await initialCallers, originalError)

      retryCreation.resolve(replacement)
      const recovered = await Promise.all(retryCallers)
      expect(recovered[0]).toBe(replacement)
      expect(recovered[1]).toBe(replacement)
      expect(createRxDatabase).toHaveBeenCalledTimes(2)
      await expect(calls.request()).resolves.toBe(replacement)
      expect(createRxDatabase).toHaveBeenCalledTimes(2)
    } finally {
      firstCreation.reject(originalError)
      retryCreation.resolve(replacement)
      await idleReset
      await initialCallers
      await calls.settle()
    }
  })

  it("keeps a newer cached creation when an older collection failure finishes closing", async () => {
    createRxDatabase.mockReset()
    const firstCreation = deferredDatabaseOperation<ReturnType<typeof makeDatabase>>()
    const retryCreation = deferredDatabaseOperation<ReturnType<typeof makeDatabase>>()
    const closeStarted = deferredDatabaseOperation<void>()
    const closeRelease = deferredDatabaseOperation<boolean>()
    const originalError = new Error("stale collection registration failed")
    const replacement = makeDatabase()
    const remove = vi.fn()
    const close = vi.fn(async () => {
      closeStarted.resolve(undefined)
      await closeRelease.promise
    })
    const failedDatabase = makeDatabase({
      addCollections: vi.fn().mockRejectedValue(originalError),
      close,
      remove,
    })
    const calls = trackDatabaseCalls()
    createRxDatabase
      .mockReturnValueOnce(firstCreation.promise)
      .mockReturnValueOnce(retryCreation.promise)
      .mockResolvedValue(replacement)

    // The reset's null sentinel lets a new initialization start while the
    // stale attempt is still pending, exercising the identity guard on settle.
    const idleReset = resetDatabaseForTesting()
    const initialCallers = Promise.allSettled([calls.request(), calls.request()])

    try {
      await idleReset
      const retryCallers = [calls.request(), calls.request()]
      expect(createRxDatabase).toHaveBeenCalledTimes(2)

      firstCreation.resolve(failedDatabase)
      await closeStarted.promise
      retryCreation.resolve(replacement)
      const recovered = await Promise.all(retryCallers)
      expect(recovered[0]).toBe(replacement)
      expect(recovered[1]).toBe(replacement)

      closeRelease.resolve(true)
      expectOriginalInitializationError(await initialCallers, originalError)
      expect(failedDatabase.addCollections).toHaveBeenCalledOnce()
      expect(close).toHaveBeenCalledOnce()
      expect(remove).not.toHaveBeenCalled()
      expect(createRxDatabase).toHaveBeenCalledTimes(2)
      await expect(calls.request()).resolves.toBe(replacement)
      expect(createRxDatabase).toHaveBeenCalledTimes(2)
    } finally {
      closeRelease.resolve(true)
      closeStarted.resolve(undefined)
      firstCreation.resolve(failedDatabase)
      retryCreation.resolve(replacement)
      await Promise.all([closeStarted.promise, closeRelease.promise])
      await idleReset
      await initialCallers
      await calls.settle()
    }
  })

  it("waits for nondestructive close before permitting another creation", async () => {
    createRxDatabase.mockReset()
    const originalError = new Error("collection registration failed")
    const closeStarted = deferredDatabaseOperation<void>()
    const closeRelease = deferredDatabaseOperation<boolean>()
    const calls = trackDatabaseCalls()
    let closeFinished = false
    let observeLateCaller = Promise.resolve()
    const remove = vi.fn()
    const close = vi.fn(async () => {
      closeStarted.resolve(undefined)
      await closeRelease.promise
      closeFinished = true
      return true
    })
    const database = makeDatabase({
      addCollections: vi.fn().mockRejectedValue(originalError),
      close,
      remove,
    })
    const replacement = makeDatabase()

    createRxDatabase.mockResolvedValueOnce(database).mockImplementationOnce(async () => {
      expect(closeFinished).toBe(true)
      return replacement
    })

    const initialCallers = Promise.allSettled([calls.request(), calls.request()])

    try {
      // Defective source rejects without starting close, so this cannot hang.
      await Promise.race([closeStarted.promise, initialCallers])
      expect(close).toHaveBeenCalledOnce()
      expect(remove).not.toHaveBeenCalled()
      expect(createRxDatabase).toHaveBeenCalledOnce()

      let lateCallerSettled = false
      const lateCaller = calls.request()
      observeLateCaller = lateCaller.then(
        () => {
          lateCallerSettled = true
        },
        () => {
          lateCallerSettled = true
        }
      )
      await Promise.resolve()
      await Promise.resolve()

      expect(lateCallerSettled).toBe(false)
      expect(createRxDatabase).toHaveBeenCalledOnce()
      expect(closeFinished).toBe(false)

      closeRelease.resolve(true)
      expectOriginalInitializationError(await initialCallers, originalError)
      await expect(lateCaller).rejects.toBe(originalError)
      expect(closeFinished).toBe(true)
      expect(database.addCollections).toHaveBeenCalledOnce()
      expect(close).toHaveBeenCalledOnce()
      expect(remove).not.toHaveBeenCalled()

      const recovered = await Promise.all([calls.request(), calls.request()])
      expect(recovered[0]).toBe(replacement)
      expect(recovered[1]).toBe(replacement)
      expect(createRxDatabase).toHaveBeenCalledTimes(2)
      expect(replacement.addCollections).toHaveBeenCalledOnce()
      await expect(calls.request()).resolves.toBe(replacement)
      expect(createRxDatabase).toHaveBeenCalledTimes(2)
    } finally {
      closeRelease.resolve(true)
      closeStarted.resolve(undefined)
      await Promise.all([closeRelease.promise, closeStarted.promise])
      await initialCallers
      await calls.settle()
      await observeLateCaller
    }
  })

  it.each(["reject", "throw"] as const)(
    "fails closed with the original error when cleanup must %s",
    async (failureMode) => {
      createRxDatabase.mockReset()
      const originalError = new Error("collection registration failed")
      const cleanupError = new Error("database close failed")
      const calls = trackDatabaseCalls()
      const remove = vi.fn()
      const close = vi.fn(() => {
        if (failureMode === "throw") throw cleanupError
        return Promise.reject(cleanupError)
      })
      const database = makeDatabase({
        addCollections: vi.fn().mockRejectedValue(originalError),
        close,
        remove,
      })
      const unusedReplacement = makeDatabase()

      createRxDatabase.mockResolvedValueOnce(database).mockResolvedValueOnce(unusedReplacement)

      try {
        const firstCallers = await Promise.allSettled([calls.request(), calls.request()])
        expectOriginalInitializationError(firstCallers, originalError)
        expect(close).toHaveBeenCalledOnce()

        const laterCallers = await Promise.allSettled([calls.request(), calls.request()])
        expectOriginalInitializationError(laterCallers, originalError)
        expect(createRxDatabase).toHaveBeenCalledOnce()
        expect(database.addCollections).toHaveBeenCalledOnce()
        expect(close).toHaveBeenCalledOnce()
        expect(remove).not.toHaveBeenCalled()
        expect(unusedReplacement.addCollections).not.toHaveBeenCalled()
      } finally {
        await calls.settle()
      }
    }
  )
})
