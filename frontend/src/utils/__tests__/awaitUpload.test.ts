import { describe, expect, it, vi } from "vitest"
import { awaitUpload } from "@/utils/awaitUpload"

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("awaitUpload", () => {
  it("resolves normally and invokes onValue when signal is not aborted", async () => {
    const controller = new AbortController()
    const onValue = vi.fn<(value: string) => void>()

    await expect(
      awaitUpload(Promise.resolve("uploaded-url"), controller.signal, onValue)
    ).resolves.toBeUndefined()

    expect(onValue).toHaveBeenCalledTimes(1)
    expect(onValue).toHaveBeenCalledWith("uploaded-url")
  })

  it("rejects with the original error when the promise rejects before abort", async () => {
    const controller = new AbortController()
    const onValue = vi.fn<(value: string) => void>()
    const failure = new Error("network failed")

    await expect(awaitUpload(Promise.reject(failure), controller.signal, onValue)).rejects.toBe(
      failure
    )

    expect(onValue).not.toHaveBeenCalled()
  })

  it("resolves cleanly without calling onValue when aborted before a late resolve", async () => {
    const controller = new AbortController()
    const addSpy = vi.spyOn(controller.signal, "addEventListener")
    const deferred = createDeferred<string>()
    const onValue = vi.fn<(value: string) => void>()

    const pending = awaitUpload(deferred.promise, controller.signal, onValue)
    controller.abort()

    await expect(pending).resolves.toBeUndefined()

    deferred.resolve("late-value")
    await deferred.promise
    await Promise.resolve()

    expect(onValue).not.toHaveBeenCalled()
    expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true })
  })

  it("resolves cleanly without calling onValue when aborted before a late reject", async () => {
    const controller = new AbortController()
    const deferred = createDeferred<string>()
    const onValue = vi.fn<(value: string) => void>()

    const pending = awaitUpload(deferred.promise, controller.signal, onValue)
    controller.abort()

    await expect(pending).resolves.toBeUndefined()

    deferred.reject(new Error("late-error"))
    await deferred.promise.catch(() => undefined)
    await Promise.resolve()

    expect(onValue).not.toHaveBeenCalled()
  })

  it("does not call onValue when signal is already aborted before awaitUpload is called", async () => {
    const controller = new AbortController()
    controller.abort()
    const deferred = createDeferred<string>()
    const onValue = vi.fn<(value: string) => void>()

    await expect(awaitUpload(deferred.promise, controller.signal, onValue)).resolves.toBeUndefined()

    deferred.resolve("ignored-value")
    await deferred.promise
    await Promise.resolve()

    expect(onValue).not.toHaveBeenCalled()
  })

  it("cleans up the abort listener after the promise resolves", async () => {
    const controller = new AbortController()
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
    const onValue = vi.fn<(value: string) => void>()

    await awaitUpload(Promise.resolve("done"), controller.signal, onValue)

    expect(removeSpy).toHaveBeenCalledTimes(1)
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function))
  })

  it("cleans up the abort listener after the promise rejects", async () => {
    const controller = new AbortController()
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
    const onValue = vi.fn<(value: string) => void>()
    const failure = new Error("upload failed")

    await expect(awaitUpload(Promise.reject(failure), controller.signal, onValue)).rejects.toBe(
      failure
    )

    expect(removeSpy).toHaveBeenCalledTimes(1)
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function))
  })
})
