import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { UserState } from "@/types/Auth"

const TEST_USER_A_ID = "push-bus-user-a"
const TEST_USER_B_ID = "push-bus-user-b"

const createUserState = (id: string): NonNullable<UserState> => ({
  id,
  email: `${id}@example.test`,
  is_active: true,
})

const createRuntimeUserWithId = (id: unknown): NonNullable<UserState> => {
  const user = createUserState("runtime-user")
  Object.defineProperty(user, "id", { value: id })
  return user
}

const createRuntimeNumericIdUser = (): NonNullable<UserState> => createRuntimeUserWithId(42)

describe("push identity tracking", () => {
  let bus: typeof import("../pushMessageBus")
  let auth: typeof import("@/stores/useAuthStore")
  let sessionEpoch: typeof import("@/stores/sessionEpoch")

  beforeEach(async () => {
    vi.resetModules()
    auth = await import("@/stores/useAuthStore")
    sessionEpoch = await import("@/stores/sessionEpoch")
    auth.useAuthStore.setState({
      user: createUserState(TEST_USER_A_ID),
      loading: false,
    })
    bus = await import("../pushMessageBus")
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("updates the confirmed identity and notifies subscribers across account transitions", () => {
    const onIdentityChange = vi.fn()
    const unsubscribe = bus.subscribeToPushIdentity(onIdentityChange)
    expect(bus.getCurrentPushUserId()).toBe(TEST_USER_A_ID)

    auth.useAuthStore.setState({
      user: createUserState(TEST_USER_B_ID),
      loading: false,
    })
    expect(bus.getCurrentPushUserId()).toBe(TEST_USER_B_ID)
    expect(onIdentityChange).toHaveBeenCalledTimes(1)

    auth.useAuthStore.setState({ user: null, loading: false })
    expect(bus.getCurrentPushUserId()).toBeNull()
    expect(onIdentityChange).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it("keeps the confirmed account through a same-user transient loading state", () => {
    expect(bus.getCurrentPushUserId()).toBe(TEST_USER_A_ID)

    auth.useAuthStore.setState({
      user: createUserState(TEST_USER_A_ID),
      loading: true,
    })

    expect(bus.getCurrentPushUserId()).toBe(TEST_USER_A_ID)
  })

  it("rejects unresolved or render-only identities", async () => {
    vi.resetModules()
    auth = await import("@/stores/useAuthStore")
    auth.useAuthStore.setState({ user: null, loading: true })
    bus = await import("../pushMessageBus")

    expect(bus.getCurrentPushUserId()).toBeNull()

    auth.useAuthStore.setState({
      user: createUserState(TEST_USER_B_ID),
      loading: true,
    })
    expect(bus.getCurrentPushUserId()).toBeNull()

    for (const id of ["ssr-stub", "-1", "lhci-audit-user"]) {
      auth.useAuthStore.setState({ user: createUserState(id), loading: false })
      expect(bus.getCurrentPushUserId()).toBeNull()
    }
  })

  it("normalizes a runtime numeric account id before allowing push delivery", () => {
    const numericUser = createRuntimeNumericIdUser()
    auth.useAuthStore.setState({ user: numericUser, loading: false })
    expect(bus.resolvePushUserId({ user: numericUser, loading: false }, null)).toBe("42")
  })

  it("rejects an unsupported runtime account id while auth is loading", () => {
    const invalidUser = createRuntimeUserWithId({ malformed: true })

    expect(bus.resolvePushUserId({ user: invalidUser, loading: true }, TEST_USER_A_ID)).toBeNull()
  })

  it("does not retain an account during loading after its browser session rotates", () => {
    const generationKey = "ecosystem.session.generation.v1"
    window.localStorage.setItem(
      generationKey,
      JSON.stringify({ nonce: "session-before", hash: null })
    )
    sessionEpoch.acceptBrowserSessionGeneration()
    window.localStorage.setItem(
      generationKey,
      JSON.stringify({ nonce: "session-after", hash: null })
    )

    expect(
      bus.resolvePushUserId(
        { user: createUserState(TEST_USER_A_ID), loading: true },
        TEST_USER_A_ID
      )
    ).toBeNull()
  })

  it("handles storage generation events and ignores unrelated storage keys", () => {
    const addEventListener = vi.spyOn(window, "addEventListener")
    const unsubscribe = bus.subscribeToPushIdentity(vi.fn())
    const storageRegistration = addEventListener.mock.calls.find(
      ([type]) => String(type) === "storage"
    ) as
      | [
          type: "storage",
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions,
        ]
      | undefined
    const handler = storageRegistration?.[1]
    expect(handler).toBeDefined()
    if (typeof handler !== "function") {
      throw new Error("storage listener was not registered as a function")
    }

    expect(() =>
      handler(new StorageEvent("storage", { key: "unrelated-storage-key" }))
    ).not.toThrow()
    expect(() => handler(new StorageEvent("storage", { key: null }))).not.toThrow()
    unsubscribe()
  })

  it("does not require a window to resolve the current identity", () => {
    vi.stubGlobal("window", undefined)
    expect(() => bus.getCurrentPushIdentitySnapshot()).not.toThrow()
  })
})
