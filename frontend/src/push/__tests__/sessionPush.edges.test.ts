import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  logWarning: vi.fn(),
  waitForConfirmedUserId: vi.fn(),
  hasPushConsent: vi.fn(),
  setPushConsent: vi.fn(),
  releasePushServerBinding: vi.fn(),
  syncPushForConfirmedIdentity: vi.fn(),
}))

vi.mock("@/api/client", () => ({ default: { post: mocks.post } }))
vi.mock("@/app/logger", () => ({ logWarning: mocks.logWarning, logError: vi.fn() }))
vi.mock("@/stores/authIdentity", () => ({
  waitForConfirmedUserId: mocks.waitForConfirmedUserId,
}))

const ENDPOINT = "https://push.example.com/this-browser"

const pushCode = () => ({
  hasPushConsent: mocks.hasPushConsent,
  setPushConsent: mocks.setPushConsent,
  releasePushServerBinding: mocks.releasePushServerBinding,
  syncPushForConfirmedIdentity: mocks.syncPushForConfirmedIdentity,
})

const unavailable = (): never => {
  throw new TypeError("Failed to fetch dynamically imported module")
}

async function load(fetchCode: () => object | Promise<object>) {
  vi.resetModules()
  vi.doMock("@/push/subscribe", fetchCode)
  return import("@/push/sessionPush")
}

function installBrowser(subscribed = true) {
  const subscription = { endpoint: ENDPOINT, unsubscribe: vi.fn(async () => true) }
  const getSubscription = vi.fn(async () => (subscribed ? subscription : null))
  const getRegistration = vi.fn(async () => ({ pushManager: { getSubscription } }))
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration } })
  return { subscription, getSubscription }
}

function deferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => {}
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function flushMicrotasks(turns = 10): Promise<void> {
  if (turns <= 0) return Promise.resolve()
  return Promise.resolve().then(() => flushMicrotasks(turns - 1))
}

const KEYS = ["push:last_owner", "push:last_payload", "push-notification-consent"] as const
const stored = () => KEYS.map((key) => localStorage.getItem(key))

function remember(owner: string) {
  localStorage.setItem("push:last_owner", JSON.stringify(owner))
  localStorage.setItem("push:last_payload", JSON.stringify({ endpoint: ENDPOINT }))
  localStorage.setItem("push-notification-consent", JSON.stringify("granted"))
}

beforeEach(() => {
  localStorage.clear()
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.post.mockResolvedValue({})
  mocks.hasPushConsent.mockReturnValue(false)
  mocks.releasePushServerBinding.mockResolvedValue(undefined)
  mocks.syncPushForConfirmedIdentity.mockResolvedValue(null)
  mocks.waitForConfirmedUserId.mockImplementation(
    async ({ expectedUserId }: { expectedUserId: string }) => expectedUserId
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.doUnmock("@/push/subscribe")
  localStorage.clear()
})

describe("sign-out edge cases", () => {
  it("waits for the push code to release the binding without running the fallback", async () => {
    remember("owner-a")
    installBrowser()
    const pendingRelease = deferred<void>()
    mocks.releasePushServerBinding.mockReturnValue(pendingRelease.promise)
    const { releasePushOnSignOut } = await load(pushCode)

    let done = false
    const release = releasePushOnSignOut().then(() => {
      done = true
    })
    await vi.waitFor(() => expect(mocks.releasePushServerBinding).toHaveBeenCalledOnce())
    await flushMicrotasks()

    expect(done).toBe(false)

    pendingRelease.resolve()
    await release

    expect(done).toBe(true)
    expect(mocks.logWarning).not.toHaveBeenCalled()
    expect(mocks.post).not.toHaveBeenCalled()
    expect(stored()).toEqual(['"owner-a"', JSON.stringify({ endpoint: ENDPOINT }), '"granted"'])
  })
})

describe("sign-in edge cases", () => {
  it("clears another account's push data when no subscription exists", async () => {
    remember("owner-a")
    const { getSubscription } = installBrowser(false)
    const { syncPushAfterSignIn } = await load(unavailable)

    syncPushAfterSignIn("7")
    await vi.waitFor(() => expect(getSubscription).toHaveBeenCalledOnce())
    await flushMicrotasks()

    expect(stored()).toEqual([null, null, null])
    expect(mocks.waitForConfirmedUserId).toHaveBeenCalledWith({ expectedUserId: "7" })
    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.logWarning.mock.calls).toEqual([
      ["Push code could not be loaded after sign-in", expect.any(Error)],
    ])
  })

  it("logs failed cleanup after timeout and still syncs once code arrives", async () => {
    remember("owner-a")
    const revokeError = new Error("revoke refused")
    const { subscription } = installBrowser()
    subscription.unsubscribe.mockRejectedValue(revokeError)
    const pendingCode = deferred<object>()
    const { syncPushAfterSignIn } = await load(() => pendingCode.promise)
    vi.useFakeTimers()

    syncPushAfterSignIn("7")
    await vi.advanceTimersByTimeAsync(3_000)
    await vi.waitFor(() =>
      expect(mocks.logWarning).toHaveBeenCalledWith(
        "Push sync after authentication failed",
        revokeError
      )
    )

    pendingCode.resolve(pushCode())
    await vi.waitFor(() =>
      expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledWith({ expectedUserId: "7" })
    )

    expect(mocks.waitForConfirmedUserId).toHaveBeenCalledTimes(1)
    expect(mocks.waitForConfirmedUserId).toHaveBeenCalledWith({ expectedUserId: "7" })
    expect(mocks.logWarning.mock.calls).toEqual([
      ["Push sync after authentication failed", revokeError],
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("waits for foreign-push cleanup after timeout before syncing", async () => {
    remember("owner-a")
    const pendingRevoke = deferred<boolean>()
    const { subscription } = installBrowser()
    subscription.unsubscribe.mockReturnValue(pendingRevoke.promise)
    const pendingCode = deferred<object>()
    const { syncPushAfterSignIn } = await load(() => pendingCode.promise)
    vi.useFakeTimers()

    syncPushAfterSignIn("7")
    await vi.advanceTimersByTimeAsync(3_000)
    await vi.waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce())

    pendingCode.resolve(pushCode())
    await flushMicrotasks()

    expect(mocks.syncPushForConfirmedIdentity).not.toHaveBeenCalled()

    pendingRevoke.resolve(true)
    await vi.waitFor(() =>
      expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledWith({ expectedUserId: "7" })
    )
    expect(stored()).toEqual([null, null, null])
  })

  it("logs when foreign-push cleanup fails after the push code cannot be loaded", async () => {
    remember("owner-a")
    const revokeError = new Error("revoke refused")
    const { subscription } = installBrowser()
    subscription.unsubscribe.mockRejectedValue(revokeError)
    const { syncPushAfterSignIn } = await load(unavailable)

    syncPushAfterSignIn("7")

    await vi.waitFor(() =>
      expect(mocks.logWarning).toHaveBeenCalledWith(
        "Push sync after authentication failed",
        revokeError
      )
    )
    expect(stored()).toEqual(['"owner-a"', null, null])
    expect(mocks.logWarning.mock.calls).toEqual([
      ["Push code could not be loaded after sign-in", expect.any(Error)],
      ["Push sync after authentication failed", revokeError],
    ])
  })

  it("keeps the owner marker and warns when foreign-push revoke returns false after load failure", async () => {
    remember("owner-a")
    const { subscription } = installBrowser()
    subscription.unsubscribe.mockResolvedValue(false)
    const { syncPushAfterSignIn } = await load(unavailable)

    syncPushAfterSignIn("7")
    await vi.waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce())
    await flushMicrotasks()

    expect(stored()).toEqual(['"owner-a"', null, null])
    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.logWarning.mock.calls).toEqual([
      ["Push code could not be loaded after sign-in", expect.any(Error)],
      ["Failed to revoke push subscription in browser"],
    ])
  })

  it("keeps the owner marker before late sync when fallback revoke returns false", async () => {
    remember("owner-a")
    const { subscription } = installBrowser()
    subscription.unsubscribe.mockResolvedValue(false)
    const pendingCode = deferred<object>()
    const observedOwners: (string | null)[] = []
    mocks.syncPushForConfirmedIdentity.mockImplementation(async () => {
      observedOwners.push(localStorage.getItem("push:last_owner"))
      return null
    })
    const { syncPushAfterSignIn } = await load(() => pendingCode.promise)
    vi.useFakeTimers()

    syncPushAfterSignIn("7")
    await vi.advanceTimersByTimeAsync(3_000)
    await vi.waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce())
    await flushMicrotasks()

    expect(stored()).toEqual(['"owner-a"', null, null])
    expect(mocks.syncPushForConfirmedIdentity).not.toHaveBeenCalled()

    pendingCode.resolve(pushCode())
    await vi.waitFor(() =>
      expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledWith({ expectedUserId: "7" })
    )

    expect(observedOwners).toEqual(['"owner-a"'])
    expect(mocks.logWarning.mock.calls).toEqual([["Failed to revoke push subscription in browser"]])
    expect(vi.getTimerCount()).toBe(0)
  })
})
