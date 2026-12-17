import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TIMEOUTS } from "@/config/timeouts"

type PushIdentitySnapshot = { userId: string | null; revision: number }
type PushMessageSubscriber = (event: MessageEvent<unknown>, ownerId: string) => void

const busMock = vi.hoisted(() => {
  let snapshot: PushIdentitySnapshot = { userId: "guard-user-a", revision: 1 }
  const identitySubscribers = new Set<() => void>()
  const messageSubscribers = new Set<PushMessageSubscriber>()

  return {
    reset(next: PushIdentitySnapshot) {
      snapshot = next
      identitySubscribers.clear()
      messageSubscribers.clear()
    },
    setIdentity(next: PushIdentitySnapshot) {
      snapshot = next
      for (const subscriber of [...identitySubscribers]) subscriber()
    },
    emitPush(ownerId: string, toast: { id: string; title: string; body: string }) {
      const event = new MessageEvent("message", {
        data: {
          type: "PUSH_NOTIFICATION",
          recipientUserId: ownerId,
          toast,
        },
      })
      for (const subscriber of [...messageSubscribers]) subscriber(event, ownerId)
    },
    getCurrentPushIdentitySnapshot: () => snapshot,
    getCurrentPushUserId: () => snapshot.userId,
    getPushBufferStorageKey: (userId: string) =>
      `livePushToastBuffer:${encodeURIComponent(userId)}`,
    subscribeToPushIdentity: (subscriber: () => void) => {
      identitySubscribers.add(subscriber)
      return () => {
        identitySubscribers.delete(subscriber)
      }
    },
    subscribeToPushMessages: (subscriber: PushMessageSubscriber) => {
      messageSubscribers.add(subscriber)
      return () => {
        messageSubscribers.delete(subscriber)
      }
    },
  }
})

vi.mock("@/push/pushMessageBus", () => ({
  getCurrentPushIdentitySnapshot: busMock.getCurrentPushIdentitySnapshot,
  getCurrentPushUserId: busMock.getCurrentPushUserId,
  getPushBufferStorageKey: busMock.getPushBufferStorageKey,
  subscribeToPushIdentity: busMock.subscribeToPushIdentity,
  subscribeToPushMessages: busMock.subscribeToPushMessages,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const translations: Record<string, string> = {
  "notifications:defaultTitle": "Notification",
  "notifications:defaultBody": "You have a new notification.",
  "notifications:toast.open": "Open",
  "common:buttons.close": "Close",
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => translations[key] ?? key,
    i18n: { language: "en" },
  }),
}))

import LivePushToasts from "../LivePushToasts"

describe("LivePushToasts owner identity guards under unchanged revision", () => {
  let visibilitySpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    busMock.reset({ userId: "guard-user-a", revision: 1 })
    visibilitySpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  })

  afterEach(() => {
    cleanup()
    vi.clearAllTimers()
    vi.useRealTimers()
    visibilitySpy.mockRestore()
    vi.restoreAllMocks()
  })

  it("hides the active toast and pauses auto-dismiss while userId diverges under the same revision", () => {
    render(<LivePushToasts />)

    act(() => {
      busMock.emitPush("guard-user-a", {
        id: "active-a",
        title: "Owner A Active",
        body: "Visible only to A",
      })
    })
    expect(screen.getByText("Owner A Active")).toBeInTheDocument()

    act(() => {
      busMock.setIdentity({ userId: "guard-user-b", revision: 1 })
    })
    expect(screen.queryByText("Owner A Active")).not.toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(TIMEOUTS.TOAST_LONG + 300)
    })

    act(() => {
      busMock.setIdentity({ userId: "guard-user-a", revision: 1 })
    })
    expect(screen.getByText("Owner A Active")).toBeInTheDocument()
  })

  it("drops a mismatched-owner toast at the front of the queue and promotes the matching toast behind it", () => {
    render(<LivePushToasts />)

    act(() => {
      busMock.emitPush("guard-user-a", {
        id: "queued-a1",
        title: "Owner A Queued",
        body: "Belongs to previous owner",
      })
      busMock.setIdentity({ userId: "guard-user-b", revision: 1 })
      busMock.emitPush("guard-user-b", {
        id: "queued-b1",
        title: "Owner B Queued",
        body: "Belongs to active owner",
      })
    })

    expect(screen.queryByText("Owner A Queued")).not.toBeInTheDocument()
    expect(screen.getByText("Owner B Queued")).toBeInTheDocument()
  })
})
