import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

describe("notification preference persistence", () => {
  const storageKey = "notification-preferences"

  beforeEach(() => {
    localStorage.removeItem(storageKey)
    vi.resetModules()
  })

  afterEach(() => {
    localStorage.removeItem(storageKey)
    vi.resetModules()
  })

  it("restores topic choices without persisting permission or transient toasts", async () => {
    const firstModule = await import("@/stores/notificationStore")
    const firstStore = firstModule.useNotificationStore

    firstStore.getState().setTopic("schedule.changed", false)
    firstStore.getState().setPermission("granted")
    firstStore.getState().addToast("Transient notification")

    const serialized = localStorage.getItem(storageKey)
    expect(serialized).not.toBeNull()
    const persisted = JSON.parse(serialized!) as {
      state: Record<string, unknown>
      version: number
    }
    expect(persisted.version).toBe(2)
    expect(persisted.state).toEqual({
      topics: {
        "news.published": true,
        "schedule.changed": false,
        "events.published": true,
        "chat.message.created": true,
        "system.release": true,
      },
    })

    vi.resetModules()
    const restoredModule = await import("@/stores/notificationStore")
    const restoredStore = restoredModule.useNotificationStore
    await restoredStore.persist.rehydrate()

    expect(restoredStore.getState().topics["schedule.changed"]).toBe(false)
    expect(restoredStore.getState().topics["news.published"]).toBe(true)
    expect(restoredStore.getState().permission).toBe("default")
    expect(restoredStore.getState().toasts).toEqual([])
  })
})

describe("notification store behaviour", () => {
  const storageKey = "notification-preferences"

  beforeEach(() => {
    localStorage.removeItem(storageKey)
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.removeItem(storageKey)
    vi.resetModules()
  })

  it("keeps the 20 newest toasts and removes only the toast it is asked to remove", async () => {
    const { useNotificationStore } = await import("@/stores/notificationStore")
    const store = useNotificationStore.getState()

    for (let index = 0; index < 25; index += 1) store.addToast(`toast ${index}`)

    const toasts = useNotificationStore.getState().toasts
    expect(toasts.map((toast) => toast.message)).toEqual(
      Array.from({ length: 20 }, (_, index) => `toast ${index + 5}`)
    )

    const [first, second] = toasts
    store.removeToast(first!.id)
    expect(useNotificationStore.getState().toasts.map((toast) => toast.id)).not.toContain(first!.id)
    expect(useNotificationStore.getState().toasts).toHaveLength(19)
    expect(useNotificationStore.getState().toasts[0]).toEqual(second)
  })

  it("names the store and each of its actions for Redux DevTools", async () => {
    const send = vi.fn()
    const connect = vi.fn(() => ({
      init: vi.fn(),
      send,
      subscribe: vi.fn(() => vi.fn()),
      unsubscribe: vi.fn(),
      error: vi.fn(),
    }))
    vi.stubGlobal("__REDUX_DEVTOOLS_EXTENSION__", { connect })

    const { useNotificationStore } = await import("@/stores/notificationStore")
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ name: "NotificationStore" }))

    const store = useNotificationStore.getState()
    store.setTopic("news.published", false)
    store.setAllTopics({ ...store.topics })
    store.setPermission("granted")
    store.addToast("hello")
    store.removeToast(useNotificationStore.getState().toasts[0]!.id)
    store.clearToasts()
    store.resetTopics()

    expect(send.mock.calls.map(([action]) => (action as { type: string }).type)).toEqual([
      "setTopic",
      "setAllTopics",
      "setPermission",
      "addToast",
      "removeToast",
      "clearToasts",
      "resetTopics",
    ])
  })
})
