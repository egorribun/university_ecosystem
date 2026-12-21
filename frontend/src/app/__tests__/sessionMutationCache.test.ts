import { afterEach, describe, expect, it, vi } from "vitest"
import { MutationObserver, QueryClient, type MutationCacheNotifyEvent } from "@tanstack/react-query"
import { createSessionMutationCache } from "../sessionMutationCache"

const generationKey = "ecosystem.session.generation.v1"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const clients: QueryClient[] = []

function sessionClient() {
  const client = new QueryClient({ mutationCache: createSessionMutationCache() })
  clients.push(client)
  return client
}

afterEach(() => {
  clients.splice(0).forEach((client) => client.clear())
  vi.restoreAllMocks()
})

describe("createSessionMutationCache storage fence", () => {
  it("ignores storage events for unrelated keys while a mutation is in flight", async () => {
    const client = sessionClient()
    const started = deferred<void>()
    const response = deferred<string>()
    const onSuccess = vi.fn()
    const mutation = client.getMutationCache().build(client, {
      mutationFn: () => {
        started.resolve()
        return response.promise
      },
      onSuccess,
    })

    const pending = mutation.execute(undefined)
    await started.promise
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated.setting", newValue: "1" }))
    response.resolve("done")
    await pending

    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("retires an in-flight mutation on the session generation key", async () => {
    const client = sessionClient()
    const started = deferred<void>()
    const response = deferred<string>()
    const onSuccess = vi.fn()
    const mutation = client.getMutationCache().build(client, {
      mutationFn: () => {
        started.resolve()
        return response.promise
      },
      onSuccess,
    })

    const pending = mutation.execute(undefined).catch(() => undefined)
    await started.promise
    window.dispatchEvent(
      new StorageEvent("storage", { key: generationKey, newValue: '{"nonce":"other"}' })
    )
    response.resolve("stale")
    await pending

    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("keeps a live owner fenced when replayed lifecycle events name an unregistered mutation", async () => {
    const sessionCache = createSessionMutationCache()
    const external = new QueryClient()
    clients.push(external)
    const settled = await external
      .getMutationCache()
      .build(external, { mutationFn: async () => "external" })
      .execute(undefined)
    expect(settled).toBe("external")
    const foreign = external.getMutationCache().getAll()[0]!

    // Replayed lifecycle events for a mutation this cache never registered
    // have no owner to release, so the live owner below must stay fenced.
    sessionCache.notify({ type: "removed", mutation: foreign } as MutationCacheNotifyEvent)
    sessionCache.notify({
      type: "updated",
      mutation: foreign,
      action: { type: "success" },
    } as unknown as MutationCacheNotifyEvent)

    const client = new QueryClient({ mutationCache: sessionCache })
    clients.push(client)
    const started = deferred<void>()
    const response = deferred<string>()
    const onSuccess = vi.fn()
    const live = client.getMutationCache().build(client, {
      mutationFn: () => {
        started.resolve()
        return response.promise
      },
      onSuccess,
    })
    const pending = live.execute(undefined).catch(() => undefined)
    await started.promise
    window.dispatchEvent(
      new StorageEvent("storage", { key: generationKey, newValue: '{"nonce":"other"}' })
    )
    response.resolve("stale")
    await pending

    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("shares one storage listener across concurrent mutations and detaches it only when the last settles", async () => {
    const addSpy = vi.spyOn(window, "addEventListener")
    const removeSpy = vi.spyOn(window, "removeEventListener")
    const storageCalls = (spy: { mock: { calls: ReadonlyArray<readonly unknown[]> } }) =>
      spy.mock.calls.filter(([eventName]) => eventName === "storage").length

    const client = sessionClient()
    const firstResponse = deferred<string>()
    const secondResponse = deferred<string>()

    const first = client.getMutationCache().build(client, {
      mutationFn: () => firstResponse.promise,
    })
    const second = client.getMutationCache().build(client, {
      mutationFn: () => secondResponse.promise,
    })

    expect(storageCalls(addSpy)).toBe(1)
    expect(storageCalls(removeSpy)).toBe(0)

    const firstDone = first.execute(undefined)
    const secondDone = second.execute(undefined)
    firstResponse.resolve("first")
    await firstDone

    expect(storageCalls(removeSpy)).toBe(0)

    secondResponse.resolve("second")
    await secondDone

    expect(storageCalls(removeSpy)).toBe(1)

    const third = client.getMutationCache().build(client, {
      mutationFn: async () => {
        throw new Error("rejected")
      },
    })
    expect(storageCalls(addSpy)).toBe(2)

    await expect(third.execute(undefined)).rejects.toThrow("rejected")
    expect(storageCalls(removeSpy)).toBe(2)
  })

  it("releases the storage listener when an idle mutation is removed from the cache", () => {
    const addSpy = vi.spyOn(window, "addEventListener")
    const removeSpy = vi.spyOn(window, "removeEventListener")
    const countStorage = (spy: { mock: { calls: ReadonlyArray<readonly unknown[]> } }) =>
      spy.mock.calls.filter(([eventName]) => eventName === "storage").length

    const client = sessionClient()
    const idle = client.getMutationCache().build(client, {
      mutationFn: async () => "unused",
    })

    expect(countStorage(addSpy)).toBe(1)
    client.getMutationCache().remove(idle)
    expect(countStorage(removeSpy)).toBe(1)
  })

  it("registers and executes mutations safely when window is undefined", async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")!
    Object.defineProperty(globalThis, "window", { configurable: true, value: undefined })
    try {
      const client = sessionClient()
      const mutation = client.getMutationCache().build(client, {
        mutationFn: async () => "server-result",
      })
      await expect(mutation.execute(undefined)).resolves.toBe("server-result")
    } finally {
      Object.defineProperty(globalThis, "window", originalWindow)
    }
  })

  it("retires an in-flight mutation when localStorage is cleared with a null storage event key", async () => {
    const client = sessionClient()
    const started = deferred<void>()
    const response = deferred<string>()
    const onSuccess = vi.fn()
    const mutation = client.getMutationCache().build(client, {
      mutationFn: () => {
        started.resolve()
        return response.promise
      },
      onSuccess,
    })

    const pending = mutation.execute(undefined).catch(() => undefined)
    await started.promise
    window.dispatchEvent(
      new StorageEvent("storage", { key: null, storageArea: window.localStorage })
    )
    response.resolve("stale")
    await pending

    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("retires an in-flight mutation on a localStorage generation event and ignores sessionStorage", async () => {
    const client = sessionClient()
    const firstStarted = deferred<void>()
    const firstResponse = deferred<string>()
    const firstSuccess = vi.fn()
    const first = client.getMutationCache().build(client, {
      mutationFn: () => {
        firstStarted.resolve()
        return firstResponse.promise
      },
      onSuccess: firstSuccess,
    })

    const firstPending = first.execute(undefined)
    await firstStarted.promise
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: generationKey,
        newValue: '{"nonce":"other"}',
        storageArea: window.sessionStorage,
      })
    )
    firstResponse.resolve("kept")
    await firstPending
    expect(firstSuccess).toHaveBeenCalledOnce()

    const secondStarted = deferred<void>()
    const secondResponse = deferred<string>()
    const secondSuccess = vi.fn()
    const second = client.getMutationCache().build(client, {
      mutationFn: () => {
        secondStarted.resolve()
        return secondResponse.promise
      },
      onSuccess: secondSuccess,
    })

    const secondPending = second.execute(undefined).catch(() => undefined)
    await secondStarted.promise
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: generationKey,
        newValue: '{"nonce":"other"}',
        storageArea: window.localStorage,
      })
    )
    secondResponse.resolve("stale")
    await secondPending
    expect(secondSuccess).not.toHaveBeenCalled()
  })

  it("runs onSettled while the creating session is current and drops it after retirement", async () => {
    const client = sessionClient()
    const liveSettled = vi.fn()
    const live = client.getMutationCache().build(client, {
      mutationFn: async () => "ok",
      onSettled: liveSettled,
    })

    await expect(live.execute(undefined)).resolves.toBe("ok")
    expect(liveSettled).toHaveBeenCalledOnce()
    expect(liveSettled.mock.calls[0]?.slice(0, 2)).toEqual(["ok", null])

    const started = deferred<void>()
    const response = deferred<string>()
    const retiredSettled = vi.fn()
    const retired = client.getMutationCache().build(client, {
      mutationFn: () => {
        started.resolve()
        return response.promise
      },
      onSettled: retiredSettled,
    })

    const pending = retired.execute(undefined).catch(() => undefined)
    await started.promise
    window.dispatchEvent(
      new StorageEvent("storage", { key: generationKey, newValue: '{"nonce":"other"}' })
    )
    response.resolve("stale")
    await pending

    expect(retiredSettled).not.toHaveBeenCalled()
  })

  it("wraps a reused MutationObserver once across consecutive mutations", async () => {
    const client = sessionClient()
    const observer = new MutationObserver<number, Error, number>(client, {
      mutationFn: async (value) => value * 2,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    const getItemSpy = vi.spyOn(window.Storage.prototype, "getItem")

    try {
      await expect(observer.mutate(1)).resolves.toBe(2)

      getItemSpy.mockClear()
      await expect(observer.mutate(2)).resolves.toBe(4)
      const secondRunReads = getItemSpy.mock.calls.length

      getItemSpy.mockClear()
      await expect(observer.mutate(3)).resolves.toBe(6)
      const thirdRunReads = getItemSpy.mock.calls.length

      expect(secondRunReads).toBeGreaterThan(0)
      expect(thirdRunReads).toBe(secondRunReads)
    } finally {
      unsubscribe()
    }
  })
})
