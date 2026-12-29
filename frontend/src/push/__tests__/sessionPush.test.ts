import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { pushConsentStorage, pushOwnerStorage } from "@/utils/storage"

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
const UNBIND = ["/push/unsubscribe", { endpoint: ENDPOINT }] as const

const pushCode = () => ({
  hasPushConsent: mocks.hasPushConsent,
  setPushConsent: mocks.setPushConsent,
  releasePushServerBinding: mocks.releasePushServerBinding,
  syncPushForConfirmedIdentity: mocks.syncPushForConfirmedIdentity,
})

/** Offline, or the file is gone after a new release: the import rejects. */
const unavailable = () => {
  throw new TypeError("Failed to fetch dynamically imported module")
}

/** A fresh copy of the module whose fetch of the push code behaves as `fetchCode`. */
async function load(fetchCode: () => unknown) {
  vi.resetModules()
  vi.doMock("@/push/subscribe", fetchCode as () => object)
  return import("@/push/sessionPush")
}

function installBrowser(subscribed = true) {
  const subscription = { endpoint: ENDPOINT, unsubscribe: vi.fn(async () => true) }
  const registration = {
    pushManager: { getSubscription: vi.fn(async () => (subscribed ? subscription : null)) },
  }
  const getRegistration = vi.fn(async () => registration as unknown)
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration } })
  return { subscription, getRegistration }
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

describe("sign-out", () => {
  it.each([true, false])(
    "releases the binding through the push code (consent given: %s)",
    async (consent) => {
      mocks.hasPushConsent.mockReturnValue(consent)
      const { releasePushOnSignOut } = await load(pushCode)

      await releasePushOnSignOut()

      expect(mocks.setPushConsent.mock.calls).toEqual(consent ? [[false]] : [])
      expect(mocks.releasePushServerBinding).toHaveBeenCalledOnce()
      expect(mocks.post).not.toHaveBeenCalled()
    }
  )

  it("detaches this browser's endpoint itself when the code cannot be fetched", async () => {
    remember("owner-a")
    const { subscription } = installBrowser()
    const { releasePushOnSignOut } = await load(unavailable)

    await releasePushOnSignOut()

    expect(mocks.post.mock.calls).toEqual([UNBIND])
    // As with the code: the confirmed sign-out removes the subscription itself.
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(stored()).toEqual(['"owner-a"', null, null])
    expect(mocks.logWarning.mock.calls).toEqual([["Push code could not be loaded for sign-out"]])
  })

  it("keeps an explicit opt-out when the code cannot be fetched", async () => {
    pushOwnerStorage.set("owner-a")
    pushConsentStorage.set("denied")
    installBrowser()
    const { releasePushOnSignOut } = await load(unavailable)

    await releasePushOnSignOut()

    expect(pushConsentStorage.get()).toBe("denied")
    expect(pushOwnerStorage.get()).toBe("owner-a")
  })

  it("revokes the endpoint in the browser when the server cannot be told", async () => {
    remember("owner-a")
    mocks.post.mockRejectedValue(new Error("offline"))
    const { subscription } = installBrowser()
    const { releasePushOnSignOut } = await load(unavailable)

    await releasePushOnSignOut()

    expect(mocks.post.mock.calls).toEqual([UNBIND])
    expect(subscription.unsubscribe).toHaveBeenCalledOnce()
    expect(stored()).toEqual([null, null, null])
    expect(mocks.logWarning).toHaveBeenLastCalledWith("Failed to release push subscription binding")
  })

  it("passes on a browser that refuses to revoke, for the caller to log", async () => {
    mocks.post.mockRejectedValue(new Error("offline"))
    const { subscription } = installBrowser()
    subscription.unsubscribe.mockRejectedValue(new Error("revoke refused"))
    const { releasePushOnSignOut } = await load(unavailable)

    await expect(releasePushOnSignOut()).rejects.toThrow("revoke refused")
  })

  it("keeps the owner marker and warns when browser revoke returns false", async () => {
    remember("owner-a")
    mocks.post.mockRejectedValue(new Error("offline"))
    const { subscription } = installBrowser()
    subscription.unsubscribe.mockResolvedValue(false)
    const { releasePushOnSignOut } = await load(unavailable)

    await releasePushOnSignOut()

    expect(mocks.post.mock.calls).toEqual([UNBIND])
    expect(subscription.unsubscribe).toHaveBeenCalledOnce()
    expect(pushOwnerStorage.get()).toBe("owner-a")
    expect(stored()).toEqual(['"owner-a"', null, null])
    expect(mocks.logWarning).toHaveBeenCalledTimes(3)
    expect(mocks.logWarning).toHaveBeenLastCalledWith(
      "Failed to revoke push subscription in browser"
    )
  })

  it("keeps the owner marker when the browser rejects revoke after the server cannot be told", async () => {
    remember("owner-a")
    mocks.post.mockRejectedValue(new Error("offline"))
    const { subscription } = installBrowser()
    subscription.unsubscribe.mockRejectedValue(new Error("revoke refused"))
    const { releasePushOnSignOut } = await load(unavailable)

    await expect(releasePushOnSignOut()).rejects.toThrow("revoke refused")
    expect(pushOwnerStorage.get()).toBe("owner-a")
    expect(stored()).toEqual(['"owner-a"', null, null])
  })

  it("stops waiting for a code that does not arrive, and does the same without it", async () => {
    const { subscription } = installBrowser()
    let arrive: (code: object) => void = () => {}
    const code = new Promise<object>((resolve) => {
      arrive = resolve
    })
    const { releasePushOnSignOut } = await load(() => code)
    vi.useFakeTimers()
    try {
      let done = false
      const release = releasePushOnSignOut().then(() => {
        done = true
      })

      await vi.advanceTimersByTimeAsync(2_999)
      expect(done).toBe(false)
      expect(mocks.post).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      await release
      expect(mocks.post.mock.calls).toEqual([UNBIND])
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      arrive(pushCode())
    }
  })

  it("does not raise an unhandled rejection when loading the push code fails after the sign-out timeout", async () => {
    installBrowser()
    let failLoad: (error: unknown) => void = () => {}
    const code = new Promise<object>((_resolve, reject) => {
      failLoad = reject
    })
    const { releasePushOnSignOut } = await load(() => code)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    vi.useFakeTimers()
    try {
      const release = releasePushOnSignOut()
      await vi.advanceTimersByTimeAsync(3_000)
      await release

      failLoad(new TypeError("late import failure"))
      await vi.advanceTimersByTimeAsync(0)
      await Promise.resolve()
      await Promise.resolve()

      expect(unhandled).toEqual([])
    } finally {
      vi.useRealTimers()
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("does not wait for a browser that never answers", async () => {
    const { getRegistration } = installBrowser()
    getRegistration.mockReturnValue(new Promise(() => {}))
    const { releasePushOnSignOut } = await load(unavailable)
    vi.useFakeTimers()

    const release = releasePushOnSignOut()
    await vi.waitFor(() => expect(getRegistration).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(3_000)

    await expect(release).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ["without a subscription", () => void installBrowser(false)],
    ["without a registration", () => installBrowser().getRegistration.mockResolvedValue(undefined)],
    ["without service workers", () => void vi.stubGlobal("navigator", {})],
    ["without a push manager", () => installBrowser().getRegistration.mockResolvedValue({})],
  ])("only forgets the stored data %s", async (_case, arrange) => {
    remember("owner-a")
    arrange()
    const { releasePushOnSignOut } = await load(unavailable)

    await releasePushOnSignOut()

    expect(stored()).toEqual(['"owner-a"', null, null])
    expect(mocks.post).not.toHaveBeenCalled()
  })
})

describe("sign-in", () => {
  it("hands the account to the push code", async () => {
    const { syncPushAfterSignIn } = await load(pushCode)

    syncPushAfterSignIn("7")
    await vi.dynamicImportSettled()

    expect(mocks.syncPushForConfirmedIdentity.mock.calls).toEqual([[{ expectedUserId: "7" }]])
    expect(mocks.logWarning).not.toHaveBeenCalled()
  })

  it("logs a failed sync", async () => {
    const failure = new Error("sync failed")
    mocks.syncPushForConfirmedIdentity.mockRejectedValue(failure)
    const { syncPushAfterSignIn } = await load(pushCode)

    syncPushAfterSignIn("7")

    await vi.waitFor(() =>
      expect(mocks.logWarning).toHaveBeenCalledWith(
        "Push sync after authentication failed",
        failure
      )
    )
  })

  it("leaves push alone when a sign-out began while the code was still loading", async () => {
    let arrive: (code: object) => void = () => {}
    const code = new Promise<object>((resolve) => {
      arrive = resolve
    })
    const { syncPushAfterSignIn, releasePushOnSignOut } = await load(() => code)

    syncPushAfterSignIn("7")
    const release = releasePushOnSignOut()
    arrive(pushCode())
    await release
    await vi.dynamicImportSettled()

    expect(mocks.releasePushServerBinding).toHaveBeenCalledOnce()
    expect(mocks.syncPushForConfirmedIdentity).not.toHaveBeenCalled()
  })

  it("does not let a load that hangs keep another account's subscription here", async () => {
    remember("owner-a")
    const { subscription } = installBrowser()
    let arrive: (code: object) => void = () => {}
    const code = new Promise<object>((resolve) => {
      arrive = resolve
    })
    const { syncPushAfterSignIn } = await load(() => code)
    vi.useFakeTimers()

    syncPushAfterSignIn("7")
    await vi.advanceTimersByTimeAsync(2_999)
    expect(subscription.unsubscribe).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(subscription.unsubscribe).toHaveBeenCalledOnce()
    expect(stored()).toEqual([null, null, null])
    expect(mocks.syncPushForConfirmedIdentity).not.toHaveBeenCalled()

    // The account is still registered once the code arrives.
    arrive(pushCode())
    await vi.waitFor(() =>
      expect(mocks.syncPushForConfirmedIdentity.mock.calls).toEqual([[{ expectedUserId: "7" }]])
    )
    expect(mocks.logWarning).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("still revokes another account's subscription when the code cannot be fetched", async () => {
    remember("owner-a")
    const { subscription } = installBrowser()
    const { syncPushAfterSignIn } = await load(unavailable)

    syncPushAfterSignIn("7")

    await vi.waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce())
    // That endpoint is not this session's to unbind.
    expect(mocks.post).not.toHaveBeenCalled()
    expect(stored()).toEqual([null, null, null])
    expect(mocks.waitForConfirmedUserId).toHaveBeenCalledWith({ expectedUserId: "7" })
    expect(mocks.logWarning).toHaveBeenCalledWith(
      "Push code could not be loaded after sign-in",
      expect.any(Error)
    )
  })

  it("prunes another account's topics and shared topics when push code cannot be fetched", async () => {
    remember("owner-a")
    localStorage.setItem(
      "push:last_topics",
      JSON.stringify({
        version: 2,
        shared: ["news.published"],
        perUser: {
          "owner-a": ["news.published"],
          "7": ["events.published"],
        },
      })
    )
    const { subscription } = installBrowser()
    const { syncPushAfterSignIn } = await load(unavailable)

    syncPushAfterSignIn("7")

    await vi.waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce())
    expect(JSON.parse(localStorage.getItem("push:last_topics") ?? "null")).toEqual({
      version: 2,
      perUser: { "7": ["events.published"] },
    })
  })

  it.each([
    ["keeps the account's own subscription", "7"],
    ["has nothing to revoke without an owner", null],
  ])("without the code %s and forgets what was sent", async (_case, owner) => {
    if (owner !== null) remember(owner)
    else localStorage.setItem("push:last_payload", JSON.stringify({ endpoint: ENDPOINT }))
    const { subscription } = installBrowser()
    const { syncPushAfterSignIn } = await load(unavailable)

    syncPushAfterSignIn("7")

    await vi.waitFor(() => expect(localStorage.getItem("push:last_payload")).toBeNull())
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(localStorage.getItem("push:last_owner")).toBe(owner && JSON.stringify(owner))
  })

  it("changes nothing when the account is never confirmed", async () => {
    remember("owner-a")
    const { subscription } = installBrowser()
    mocks.waitForConfirmedUserId.mockResolvedValue(null)
    const { syncPushAfterSignIn } = await load(unavailable)

    syncPushAfterSignIn("7")
    await vi.waitFor(() => expect(mocks.waitForConfirmedUserId).toHaveBeenCalledOnce())
    await vi.dynamicImportSettled()

    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(stored()).not.toContain(null)
  })
})
