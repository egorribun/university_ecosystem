import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList } from "@/components/__tests__/mediaQueryStub"

import type { useNotifications } from "@/hooks/useNotifications"

const useNotificationsMock = vi.hoisted(() => vi.fn())

vi.mock("@/hooks/useNotifications", () => ({
  useNotifications: () => useNotificationsMock(),
}))

const translations: Record<string, string> = {
  "system:notificationsBell.open": "Open notifications",
  "system:notificationsBell.openUnread": "Open notifications: {{count}} unread",
  "system:notificationsBell.title": "Notifications",
  "system:notificationsBell.markAll": "Mark all as read",
  "system:notificationsBell.clear": "Clear",
  "system:notificationsBell.clearConfirmTitle": "Delete all notifications?",
  "system:notificationsBell.clearConfirm": "They can't be restored.",
  "common:buttons.delete": "Delete",
  "common:buttons.cancel": "Cancel",
  "system:notificationsBell.empty": "Nothing yet",
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => translations[key] ?? key,
    i18n: { language: "en" },
  }),
}))

import NotificationsBell from "../NotificationsBell"

type NotificationsState = ReturnType<typeof useNotifications>

function createNotificationsState(): NotificationsState {
  return {
    data: [],
    unreadCount: 0,
    hasMore: false,
    nextCursor: null,
    isLoading: false,
    isError: false,
    error: null,
    isRefetching: false,
    refetch: vi.fn(),
    markRead: vi.fn().mockResolvedValue(undefined),
    markAll: vi.fn().mockResolvedValue(undefined),
    clearAll: vi.fn().mockResolvedValue(undefined),
    mutationFailures: [],
    retryMutationFailure: vi.fn().mockResolvedValue(undefined),
    isMarkingAll: false,
    isClearing: false,
    fetchMore: vi.fn(),
    isFetchingMore: false,
    isFetchMoreError: false,
    fetchMoreError: null,
  }
}

describe("NotificationsBell focus retention while panel exits", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useNotificationsMock.mockReset()
    useNotificationsMock.mockReturnValue(createNotificationsState())
    vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))
  })

  afterEach(() => {
    cleanup()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("keeps focus on the trigger button while the closing dialog animates out after Escape", () => {
    render(
      <LazyMotion features={domAnimation}>
        <NotificationsBell />
      </LazyMotion>
    )

    const trigger = screen.getByRole("button", { name: "Open notifications" })
    fireEvent.click(trigger)

    const dialog = screen.getByRole("dialog", { name: "Notifications" })
    expect(trigger).toHaveAttribute("aria-expanded", "true")
    expect(dialog).toHaveFocus()

    fireEvent.keyDown(document, { key: "Escape" })

    expect(trigger).toHaveAttribute("aria-expanded", "false")
    expect(dialog).toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })
})
