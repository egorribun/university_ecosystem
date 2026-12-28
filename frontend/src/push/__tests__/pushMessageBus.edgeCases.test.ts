// Behavioral edge-case tests for pushMessageBus.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { UserState } from "@/types/Auth"

const TEST_USER_A_ID = "edge-push-user-a"
const TEST_USER_B_ID = "edge-push-user-b"
const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"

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

describe("push message bus edge cases", () => {
  let bus: typeof import("../pushMessageBus")
  let auth: typeof import("@/stores/useAuthStore")
  let sessionEpoch: typeof import("@/stores/sessionEpoch")

  beforeEach(async () => {
    vi.resetModules()
    const storage = globalThis.localStorage
    storage.clear()
    const windowTarget = new EventTarget()
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
    })

    auth = await import("@/stores/useAuthStore")
    sessionEpoch = await import("@/stores/sessionEpoch")
    auth.useAuthStore.setState({
      user: createUserState(TEST_USER_A_ID),
      loading: false,
    })
    bus = await import("../pushMessageBus")
  })

  afterEach(() => {
    globalThis.localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("retains a confirmed numeric account id while auth is transiently loading", () => {
    const numericUser = createRuntimeUserWithId(42)
    expect(bus.resolvePushUserId({ user: numericUser, loading: true }, "42")).toBe("42")
  })

  it("retains a confirmed string account id with surrounding whitespace while auth is loading", () => {
    const paddedUser = createUserState(`  ${TEST_USER_A_ID}  `)
    expect(bus.resolvePushUserId({ user: paddedUser, loading: true }, TEST_USER_A_ID)).toBe(
      TEST_USER_A_ID
    )
  })

  it("rejects a null-prototype malformed runtime id while auth is loading without throwing", () => {
    const nullPrototypeId: unknown = Object.create(null)
    const malformedUser = createRuntimeUserWithId(nullPrototypeId)
    expect(bus.resolvePushUserId({ user: malformedUser, loading: true }, TEST_USER_A_ID)).toBeNull()
  })

  it("increments the identity snapshot revision monotonically across transitions", async () => {
    vi.resetModules()
    auth = await import("@/stores/useAuthStore")
    auth.useAuthStore.setState({ user: null, loading: false })
    bus = await import("../pushMessageBus")

    expect(bus.getCurrentPushIdentitySnapshot()).toEqual({ userId: null, revision: 0 })

    auth.useAuthStore.setState({ user: createUserState(TEST_USER_A_ID), loading: false })
    expect(bus.getCurrentPushIdentitySnapshot()).toEqual({ userId: TEST_USER_A_ID, revision: 1 })

    auth.useAuthStore.setState({ user: createUserState(TEST_USER_B_ID), loading: false })
    expect(bus.getCurrentPushIdentitySnapshot()).toEqual({ userId: TEST_USER_B_ID, revision: 2 })

    auth.useAuthStore.setState({ user: null, loading: false })
    expect(bus.getCurrentPushIdentitySnapshot()).toEqual({ userId: null, revision: 3 })
  })

  it("does not notify subscribers synchronously when getCurrentPushIdentitySnapshot detects a silent session change", () => {
    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-before", hash: null })
    )
    sessionEpoch.acceptBrowserSessionGeneration()

    const onIdentityChange = vi.fn()
    const unsubscribe = bus.subscribeToPushIdentity(onIdentityChange)
    expect(bus.getCurrentPushUserId()).toBe(TEST_USER_A_ID)
    expect(onIdentityChange).not.toHaveBeenCalled()

    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-after", hash: null })
    )

    const snapshot = bus.getCurrentPushIdentitySnapshot()
    expect(snapshot.userId).toBeNull()
    expect(onIdentityChange).not.toHaveBeenCalled()
    unsubscribe()
  })

  it("registers only one window storage listener across repeated identity tracking calls", () => {
    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-1", hash: null })
    )
    sessionEpoch.acceptBrowserSessionGeneration()

    bus.getCurrentPushIdentitySnapshot()
    bus.getCurrentPushUserId()
    const onIdentityChange = vi.fn(() => {
      if (onIdentityChange.mock.calls.length === 1) {
        window.localStorage.setItem(
          SESSION_GENERATION_KEY,
          JSON.stringify({ nonce: "gen-1", hash: null })
        )
      }
    })
    const unsubscribe = bus.subscribeToPushIdentity(onIdentityChange)
    bus.ensurePushMessageBridge()

    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-2", hash: null })
    )

    window.dispatchEvent(new StorageEvent("storage", { key: SESSION_GENERATION_KEY }))
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it("ignores unrelated storage keys and notifies identity subscribers on storage clear", () => {
    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-initial", hash: null })
    )
    sessionEpoch.acceptBrowserSessionGeneration()

    const onIdentityChange = vi.fn()
    const unsubscribe = bus.subscribeToPushIdentity(onIdentityChange)
    expect(bus.getCurrentPushUserId()).toBe(TEST_USER_A_ID)

    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-rotated", hash: null })
    )

    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated-preference-key" }))
    expect(onIdentityChange).not.toHaveBeenCalled()

    window.dispatchEvent(new StorageEvent("storage", { key: null }))
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
    expect(bus.getCurrentPushUserId()).toBeNull()
    unsubscribe()
  })

  it("notifies identity subscribers when the session generation storage key changes", () => {
    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-initial", hash: null })
    )
    sessionEpoch.acceptBrowserSessionGeneration()

    const onIdentityChange = vi.fn()
    const unsubscribe = bus.subscribeToPushIdentity(onIdentityChange)
    expect(bus.getCurrentPushUserId()).toBe(TEST_USER_A_ID)

    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-rotated", hash: null })
    )

    window.dispatchEvent(new StorageEvent("storage", { key: SESSION_GENERATION_KEY }))
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
    expect(bus.getCurrentPushUserId()).toBeNull()
    unsubscribe()
  })

  it("attaches only one auth store subscription across repeated tracking calls", () => {
    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "gen-1", hash: null })
    )
    sessionEpoch.acceptBrowserSessionGeneration()

    bus.ensurePushMessageBridge()
    const onIdentityChange = vi.fn(() => {
      if (onIdentityChange.mock.calls.length === 1) {
        window.localStorage.setItem(
          SESSION_GENERATION_KEY,
          JSON.stringify({ nonce: "gen-2", hash: null })
        )
      }
    })
    const unsubscribe = bus.subscribeToPushIdentity(onIdentityChange)
    bus.getCurrentPushIdentitySnapshot()

    auth.useAuthStore.setState({ user: createUserState(TEST_USER_B_ID), loading: false })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it("syncs initial identity on subscribeToPushIdentity so same-user loading retains identity", () => {
    const onIdentityChange = vi.fn()
    const unsubscribe = bus.subscribeToPushIdentity(onIdentityChange)

    auth.useAuthStore.setState({ user: createUserState(TEST_USER_A_ID), loading: true })
    expect(onIdentityChange).not.toHaveBeenCalled()
    expect(bus.getCurrentPushUserId()).toBe(TEST_USER_A_ID)
    unsubscribe()
  })

  it("starts identity tracking during ensurePushMessageBridge before any snapshot read", () => {
    const bufferKey = bus.getPushBufferStorageKey(TEST_USER_A_ID)
    window.localStorage.setItem(bufferKey, JSON.stringify([{ id: "stale-toast" }]))
    vi.stubGlobal("navigator", { serviceWorker: new EventTarget() })

    bus.ensurePushMessageBridge()
    auth.useAuthStore.setState({ user: createUserState(TEST_USER_B_ID), loading: false })

    expect(window.localStorage.getItem(bufferKey)).toBeNull()
  })

  it("stops notifying an identity subscriber after unsubscribe is called", () => {
    const onIdentityChange = vi.fn()
    const unsubscribe = bus.subscribeToPushIdentity(onIdentityChange)

    auth.useAuthStore.setState({ user: createUserState(TEST_USER_B_ID), loading: false })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)

    unsubscribe()
    auth.useAuthStore.setState({ user: createUserState(TEST_USER_A_ID), loading: false })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it("ignores unrecognized message types and non-object callable payloads", () => {
    const container = new EventTarget()
    vi.stubGlobal("navigator", { serviceWorker: container })

    const subscriber = vi.fn()
    const unsubscribe = bus.subscribeToPushMessages(subscriber)

    container.dispatchEvent(new MessageEvent("message", { data: { type: "UNRELATED_EVENT" } }))
    const callablePayload = Object.assign(() => undefined, {
      type: "PUSH_NOTIFICATION",
      recipientUserId: TEST_USER_A_ID,
    })
    container.dispatchEvent(new MessageEvent("message", { data: callablePayload }))
    expect(subscriber).not.toHaveBeenCalled()

    const addressed = { type: "PUSH_NOTIFICATION", recipientUserId: TEST_USER_A_ID }
    container.dispatchEvent(new MessageEvent("message", { data: addressed }))
    expect(subscriber).toHaveBeenCalledTimes(1)
    unsubscribe()
  })
})
