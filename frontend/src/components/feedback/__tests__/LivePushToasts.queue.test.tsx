// What the reader sees of the toast queue: its order, its bound and its owner.
import { useLayoutEffect, useSyncExternalStore } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import LivePushToasts from "@/components/feedback/LivePushToasts"
import { TIMEOUTS } from "@/config/timeouts"
import { getCurrentPushIdentitySnapshot, subscribeToPushIdentity } from "@/push/pushMessageBus"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const USER_A = { id: "queue-owner-a" } as UserState
const USER_B = { id: "queue-owner-b" } as UserState

function send(worker: EventTarget, recipientUserId: string, title: string) {
  worker.dispatchEvent(
    new MessageEvent("message", {
      data: {
        type: "PUSH_NOTIFICATION",
        recipientUserId,
        toast: { id: title, title, body: "Body" },
      },
    })
  )
}

const shownTitle = () => screen.queryByRole("heading", { level: 4 })?.textContent ?? null

/** Lets the closing toast leave. */
const leave = () => act(() => vi.advanceTimersByTime(300))

const closeShown = () => {
  fireEvent.click(screen.getByRole("button", { name: "common:buttons.close" }))
  leave()
}

describe("LivePushToasts queue", () => {
  let worker: EventTarget
  let originalServiceWorker: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    useAuthStore.setState({ user: USER_A, loading: false, authOperation: false })
    originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    worker = new EventTarget()
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker })
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    useAuthStore.setState({ user: null, loading: false, authOperation: false })
    if (originalServiceWorker) {
      Object.defineProperty(navigator, "serviceWorker", originalServiceWorker)
    } else {
      Reflect.deleteProperty(navigator, "serviceWorker")
    }
    window.localStorage.clear()
  })

  it("keeps every message of a burst of twenty, in order", () => {
    render(<LivePushToasts />)
    const titles = Array.from({ length: 20 }, (_, index) => `Message ${index + 1}`)

    act(() => titles.forEach((title) => send(worker, USER_A!.id, title)))

    const shown: Array<string | null> = []
    for (const _title of titles) {
      shown.push(shownTitle())
      closeShown()
    }
    expect(shown).toEqual(titles)
    expect(shownTitle()).toBeNull()
  })

  it("shows the next message right after one is closed at the end of its time", () => {
    render(<LivePushToasts />)
    act(() => {
      send(worker, USER_A!.id, "First")
      send(worker, USER_A!.id, "Second")
    })
    act(() => vi.advanceTimersByTime(TIMEOUTS.TOAST_LONG - 100))

    closeShown()

    expect(shownTitle()).toBe("Second")
  })

  it("never shows the previous account's toast to the next one, not even while switching", () => {
    const committed: string[] = []
    function AfterSwitch() {
      const { userId } = useSyncExternalStore(
        subscribeToPushIdentity,
        getCurrentPushIdentitySnapshot
      )
      useLayoutEffect(() => {
        if (userId === USER_B!.id) committed.push(document.body.textContent ?? "")
      }, [userId])
      return null
    }
    render(
      <>
        <LivePushToasts />
        <AfterSwitch />
      </>
    )
    act(() => send(worker, USER_A!.id, "Private of A"))
    expect(shownTitle()).toBe("Private of A")

    act(() => useAuthStore.setState({ user: USER_B }))

    expect(committed).toHaveLength(1)
    expect(committed[0]).not.toContain("Private of A")
    expect(shownTitle()).toBeNull()
  })

  it("is not held up by a message that was still waiting when the account changed", () => {
    render(<LivePushToasts />)
    act(() => {
      send(worker, USER_A!.id, "Waiting for A")
      useAuthStore.setState({ user: USER_B })
    })

    act(() => send(worker, USER_B!.id, "For B"))

    expect(shownTitle()).toBe("For B")
  })

  it("keeps the next account's message after the previous account's toast would have expired", () => {
    render(<LivePushToasts />)
    act(() => send(worker, USER_A!.id, "For A"))
    expect(shownTitle()).toBe("For A")

    act(() => useAuthStore.setState({ user: USER_B }))
    // Longer than any toast stays on screen.
    act(() => vi.advanceTimersByTime(TIMEOUTS.TOAST_LONG + 100))
    act(() => send(worker, USER_B!.id, "For B"))
    act(() => vi.advanceTimersByTime(400))

    expect(shownTitle()).toBe("For B")
  })
})
