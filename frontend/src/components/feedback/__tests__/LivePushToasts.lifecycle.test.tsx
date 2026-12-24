import { StrictMode, useEffect, useLayoutEffect, useState } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { UserState } from "@/types/Auth"
import { useAuthStore } from "@/stores/useAuthStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import {
  ensurePushMessageBridge,
  getCurrentPushIdentitySnapshot,
  subscribeToPushMessages,
} from "@/push/pushMessageBus"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const translations: Record<string, string> = {
  "notifications:defaultTitle": "Notification",
  "notifications:defaultBody": "You have a new notification.",
  "notifications:sync.title": "Sync complete",
  "notifications:sync.body": "Your data is up to date.",
  "notifications:toast.open": "Open",
  "common:buttons.close": "Close",
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => translations[key] ?? key,
    i18n: { language: "en" },
  }),
}))

import LivePushToasts, {
  type ActiveToast,
  createToastEnqueueCallback,
  getBufferStorageKey,
  readBuffer,
  writeBuffer,
} from "../LivePushToasts"

const USER_A_ID = "lifecycle-user-a"
const USER_B_ID = "lifecycle-user-b"
const USER_A = { id: USER_A_ID } as UserState
const USER_B = { id: USER_B_ID } as UserState
const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"

function dispatchPush(
  worker: EventTarget,
  recipientUserId: string,
  toast: { id: string; title: string; body: string }
) {
  worker.dispatchEvent(
    new MessageEvent("message", {
      data: {
        type: "PUSH_NOTIFICATION",
        recipientUserId,
        toast,
      },
    })
  )
}

function LoginBOnSignOut({ active }: { active: boolean }) {
  useEffect(() => {
    if (active) {
      useAuthStore.setState({ user: USER_B, loading: false })
    }
  }, [active])
  return null
}

describe("LivePushToasts lifecycle and storage resilience", () => {
  let worker: EventTarget
  let visibilitySpy: ReturnType<typeof vi.spyOn>
  let originalServiceWorker: PropertyDescriptor | undefined
  let originalLocalStorage: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    originalLocalStorage = Object.getOwnPropertyDescriptor(window, "localStorage")
    originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    useAuthStore.setState({ user: USER_A, loading: false })
    worker = new EventTarget()
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker })
    visibilitySpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  })

  afterEach(() => {
    cleanup()
    vi.clearAllTimers()
    vi.useRealTimers()
    if (originalLocalStorage) {
      Object.defineProperty(window, "localStorage", originalLocalStorage)
    }
    useAuthStore.setState({ user: null, loading: false })
    readBuffer()
    if (originalServiceWorker) {
      Object.defineProperty(navigator, "serviceWorker", originalServiceWorker)
    } else {
      Reflect.deleteProperty(navigator, "serviceWorker")
    }
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.restoreAllMocks()
  })

  it("returns an empty buffer instead of stale memory when storage disappears, auth signs out, or JSON is corrupted", () => {
    const cachedToast: ActiveToast = {
      id: "cached-toast-1",
      title: "Cached toast",
      body: "Cached body",
    }

    writeBuffer([cachedToast])
    Object.defineProperty(window, "localStorage", { configurable: true, value: undefined })
    expect(readBuffer()).toEqual([])

    if (originalLocalStorage) {
      Object.defineProperty(window, "localStorage", originalLocalStorage)
    }
    writeBuffer([cachedToast])
    useAuthStore.setState({ user: null, loading: false })
    expect(readBuffer()).toEqual([])

    useAuthStore.setState({ user: USER_A, loading: false })
    writeBuffer([cachedToast])
    window.localStorage.setItem(getBufferStorageKey(USER_A_ID), "{broken-json")
    expect(readBuffer()).toEqual([])
  })

  it("leaves the stored messages of nobody alone while signed out", () => {
    useAuthStore.setState({ user: null, loading: false })
    const read = vi.spyOn(Storage.prototype, "getItem")
    const write = vi.spyOn(Storage.prototype, "setItem")

    writeBuffer([{ id: "signed-out", title: "Title", body: "Body" }])
    expect(readBuffer()).toEqual([])

    const buffers = getBufferStorageKey("")
    for (const spy of [read, write]) {
      expect(spy.mock.calls.filter(([key]) => key.startsWith(buffers))).toEqual([])
    }
  })

  it("rejects createToastEnqueueCallback calls with a mismatched ownerId even on the same revision", () => {
    const currentIdentity = getCurrentPushIdentitySnapshot()
    const seenIdsRef = { current: new Set<string>() }
    const append = vi.fn()
    const enqueue = createToastEnqueueCallback(seenIdsRef, append)

    enqueue(
      { id: "wrong-owner-toast", title: "Wrong owner", body: "Should be rejected" },
      USER_B_ID,
      currentIdentity.revision
    )

    expect(append).not.toHaveBeenCalled()
    expect(seenIdsRef.current.has("wrong-owner-toast")).toBe(false)

    enqueue(
      { id: "right-owner-toast", title: "Right owner", body: "Should be accepted" },
      USER_A_ID,
      currentIdentity.revision
    )

    expect(append).toHaveBeenCalledTimes(1)
  })

  it("caps the live toast queue at 20 by keeping the oldest queued toast and the 19 newest", () => {
    render(<LivePushToasts />)

    act(() => {
      dispatchPush(worker, USER_A_ID, {
        id: "toast-0",
        title: "Toast 0",
        body: "Active toast",
      })
    })
    expect(screen.getByRole("heading", { level: 4, name: "Toast 0" })).toBeInTheDocument()

    act(() => {
      for (let i = 1; i <= 21; i += 1) {
        dispatchPush(worker, USER_A_ID, {
          id: `toast-${i}`,
          title: `Toast ${i}`,
          body: `Queued body ${i}`,
        })
      }
    })

    const shownTitles: string[] = []
    for (let step = 0; step < 25; step += 1) {
      const heading = screen.queryByRole("heading", { level: 4 })
      if (!heading) break
      shownTitles.push(heading.textContent ?? "")
      fireEvent.click(screen.getByRole("button", { name: "Close" }))
      act(() => {
        vi.advanceTimersByTime(300)
      })
    }

    const expectedTitles = [
      "Toast 0",
      "Toast 1",
      ...Array.from({ length: 19 }, (_, idx) => `Toast ${idx + 3}`),
    ]
    expect(shownTitles).toEqual(expectedTitles)
    expect(shownTitles).not.toContain("Toast 2")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("preserves persisted buffered toasts on initial visible mount under StrictMode", () => {
    window.localStorage.setItem(
      getBufferStorageKey(USER_A_ID),
      JSON.stringify([{ id: "strict-1", title: "Strict Mode Toast", body: "Persisted" }])
    )

    render(
      <StrictMode>
        <LivePushToasts />
      </StrictMode>
    )

    expect(screen.getByText("Strict Mode Toast")).toBeInTheDocument()
  })

  it("keeps persisted buffered toasts untouched when mounting while the document is hidden", () => {
    visibilitySpy.mockReturnValue("hidden")
    window.localStorage.setItem(
      getBufferStorageKey(USER_A_ID),
      JSON.stringify([{ id: "hidden-1", title: "Hidden Buffered", body: "Wait for visible" }])
    )

    render(<LivePushToasts />)

    expect(screen.queryByText("Hidden Buffered")).not.toBeInTheDocument()
    expect(window.localStorage.getItem(getBufferStorageKey(USER_A_ID))).toContain("hidden-1")

    visibilitySpy.mockReturnValue("visible")
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })

    expect(screen.getByText("Hidden Buffered")).toBeInTheDocument()
  })

  it("flushes persisted buffered notifications ahead of pending bridge messages on visible mount", () => {
    window.localStorage.setItem(
      getBufferStorageKey(USER_A_ID),
      JSON.stringify([{ id: "persisted-first", title: "Persisted First", body: "From storage" }])
    )

    ensurePushMessageBridge()
    dispatchPush(worker, USER_A_ID, {
      id: "bridge-second",
      title: "Bridge Second",
      body: "From pending bridge",
    })

    render(<LivePushToasts />)

    expect(screen.getByText("Persisted First")).toBeInTheDocument()
    expect(screen.queryByText("Bridge Second")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    act(() => {
      vi.advanceTimersByTime(300)
    })

    expect(screen.getByText("Bridge Second")).toBeInTheDocument()
  })

  it("clears seen notification ids across an account switch so the next account can see the same id", () => {
    render(<LivePushToasts />)

    act(() => {
      dispatchPush(worker, USER_A_ID, {
        id: "shared-id-1",
        title: "Account A Notification",
        body: "First account",
      })
    })
    expect(screen.getByText("Account A Notification")).toBeInTheDocument()

    act(() => {
      useAuthStore.setState({ user: USER_B, loading: false })
    })

    act(() => {
      dispatchPush(worker, USER_B_ID, {
        id: "shared-id-1",
        title: "Account B Notification",
        body: "Second account",
      })
    })
    expect(screen.getByText("Account B Notification")).toBeInTheDocument()
  })

  it("cancels an in-flight dismiss timer when switching accounts so the next account toast stays visible", () => {
    render(<LivePushToasts />)

    act(() => {
      dispatchPush(worker, USER_A_ID, {
        id: "dismiss-a",
        title: "Account A Dismissing",
        body: "Closing now",
      })
    })
    expect(screen.getByText("Account A Dismissing")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Close" }))

    act(() => {
      useAuthStore.setState({ user: USER_B, loading: false })
    })

    act(() => {
      dispatchPush(worker, USER_B_ID, {
        id: "stay-b",
        title: "Account B Active",
        body: "Must survive old dismiss timer",
      })
    })
    expect(screen.getByText("Account B Active")).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(300)
    })

    expect(screen.getByText("Account B Active")).toBeInTheDocument()
  })

  it("does not buffer a hidden message into the incoming account when an earlier push subscriber switches accounts", () => {
    visibilitySpy.mockReturnValue("hidden")
    const unsubscribeSwitcher = subscribeToPushMessages(() => {
      useAuthStore.setState({ user: USER_B, loading: false })
    })

    try {
      render(<LivePushToasts />)

      act(() => {
        dispatchPush(worker, USER_A_ID, {
          id: "cross-account-hidden",
          title: "Private A Hidden",
          body: "Must not enter B storage",
        })
      })

      expect(window.localStorage.getItem(getBufferStorageKey(USER_B_ID))).toBeNull()

      visibilitySpy.mockReturnValue("visible")
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })

      expect(screen.queryByText("Private A Hidden")).not.toBeInTheDocument()
    } finally {
      unsubscribeSwitcher()
    }
  })

  it("discards stale queued toasts on batched same-account logout and login without blocking newer toasts", () => {
    render(<LivePushToasts />)

    act(() => {
      dispatchPush(worker, USER_A_ID, {
        id: "stale-a1",
        title: "Stale A1",
        body: "Prior session",
      })
      useAuthStore.setState({ user: null, loading: false })
      useAuthStore.setState({ user: USER_A, loading: false })
    })

    expect(screen.queryByText("Stale A1")).not.toBeInTheDocument()

    act(() => {
      dispatchPush(worker, USER_A_ID, {
        id: "fresh-a2",
        title: "Fresh A2",
        body: "New session",
      })
    })

    expect(screen.getByText("Fresh A2")).toBeInTheDocument()
  })

  it("never flashes a previous session toast during same-account rotation", () => {
    let watchingRotation = false
    let observedRotationCommits = 0
    let flashedStaleToast = false

    function CommitProbe() {
      const [authUpdates, setAuthUpdates] = useState(0)
      useEffect(() => useAuthStore.subscribe(() => setAuthUpdates((count) => count + 1)), [])
      useLayoutEffect(() => {
        void authUpdates
        if (!watchingRotation) return
        observedRotationCommits += 1
        if (screen.queryByText("Session 1 Toast") !== null) {
          flashedStaleToast = true
        }
      })
      return null
    }

    render(
      <>
        <LivePushToasts />
        <CommitProbe />
      </>
    )

    act(() => {
      dispatchPush(worker, USER_A_ID, {
        id: "session-1-toast",
        title: "Session 1 Toast",
        body: "Old session content",
      })
    })
    expect(screen.getByText("Session 1 Toast")).toBeInTheDocument()

    watchingRotation = true

    act(() => {
      useAuthStore.setState({ user: null, loading: false })
      useAuthStore.setState({ user: USER_A, loading: false })
    })

    expect(observedRotationCommits).toBeGreaterThan(0)
    expect(flashedStaleToast).toBe(false)
    expect(screen.queryByText("Session 1 Toast")).not.toBeInTheDocument()
  })

  it("preserves all buffered toasts for an incoming account that signs in during a sign-out effect", () => {
    window.localStorage.setItem(
      getBufferStorageKey(USER_B_ID),
      JSON.stringify([
        { id: "b1", title: "B First", body: "First buffered for B" },
        { id: "b2", title: "B Second", body: "Second buffered for B" },
      ])
    )

    const { rerender } = render(
      <>
        <LoginBOnSignOut active={false} />
        <LivePushToasts />
      </>
    )

    act(() => {
      useAuthStore.setState({ user: null, loading: false })
      rerender(
        <>
          <LoginBOnSignOut active={true} />
          <LivePushToasts />
        </>
      )
    })

    expect(screen.getByText("B First")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    act(() => {
      vi.advanceTimersByTime(300)
    })

    expect(screen.getByText("B Second")).toBeInTheDocument()
  })

  it("preserves all buffered toasts for an incoming account that signs in while the signed-out stack mounts", () => {
    window.localStorage.setItem(
      getBufferStorageKey(USER_B_ID),
      JSON.stringify([
        { id: "b1", title: "B First", body: "First buffered for B" },
        { id: "b2", title: "B Second", body: "Second buffered for B" },
      ])
    )

    useAuthStore.setState({ user: null, loading: false })
    render(
      <>
        <LoginBOnSignOut active={true} />
        <LivePushToasts />
      </>
    )

    expect(screen.getByText("B First")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    act(() => {
      vi.advanceTimersByTime(300)
    })

    expect(screen.getByText("B Second")).toBeInTheDocument()
  })

  it("hides an active toast on visibilitychange to hidden after another tab rotates session generation", () => {
    render(<LivePushToasts />)

    act(() => {
      dispatchPush(worker, USER_A_ID, {
        id: "private-a-visible",
        title: "Private A",
        body: "Visible before other tab rotation",
      })
    })
    expect(screen.getByText("Private A")).toBeInTheDocument()

    window.localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "other-tab-nonce", hash: null })
    )

    visibilitySpy.mockReturnValue("hidden")
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })

    expect(screen.queryByText("Private A")).not.toBeInTheDocument()
  })
})
