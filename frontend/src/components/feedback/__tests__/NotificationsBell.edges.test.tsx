import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList } from "@/tests/helpers/matchMedia"

import type { useNotifications } from "@/hooks/useNotifications"

const useNotificationsMock = vi.hoisted(() => vi.fn())

vi.mock("@/hooks/useNotifications", () => ({
  useNotifications: () => useNotificationsMock(),
}))

const translations: Record<string, string> = {
  "system:notificationsBell.open": "Open notifications",
  "system:notificationsBell.openUnread": "Open notifications: {{count}} unread",
  "system:notificationsBell.title": "Notifications",
  "system:notificationsBell.newCount": "{{count}} New",
  "system:notificationsBell.markAll": "Mark all as read",
  "system:notificationsBell.clear": "Clear",
  "system:notificationsBell.clearConfirmTitle": "Delete all notifications?",
  "system:notificationsBell.clearConfirm": "They can't be restored.",
  "common:buttons.delete": "Delete",
  "common:buttons.cancel": "Cancel",
  "system:notificationsBell.markRead": "Mark as read",
  "system:notificationsBell.markReadItem": "Mark “{{title}}” as read",
  "system:notificationsBell.justNow": "just now",
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      (translations[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name])
      ),
    i18n: { language: "en" },
  }),
}))

import NotificationsBell from "../NotificationsBell"

type NotificationsState = ReturnType<typeof useNotifications>

function createNotificationsState(overrides: Partial<NotificationsState> = {}): NotificationsState {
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
    ...overrides,
  }
}

describe("NotificationsBell edge cases", () => {
  beforeEach(() => {
    useNotificationsMock.mockReset()
    useNotificationsMock.mockReturnValue(createNotificationsState())
    vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("swallows mark-read failures triggered from an item's mark-read button", async () => {
    const markRead = vi.fn().mockRejectedValue(new Error("mark-read failed"))
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [
          {
            id: "mark-read-btn-fail",
            title: "Schedule update",
            body: "Room changed",
            created_at: "2026-05-01T12:00:00Z",
            read: false,
          },
        ],
        unreadCount: 1,
        markRead,
      })
    )

    render(
      <LazyMotion features={domAnimation}>
        <NotificationsBell />
      </LazyMotion>
    )

    fireEvent.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

    const markReadButton = screen.getByRole("button", { name: "Mark “Schedule update” as read" })
    await act(async () => {
      fireEvent.click(markReadButton)
      await Promise.resolve()
    })

    expect(markRead).toHaveBeenCalledTimes(1)
    expect(markRead).toHaveBeenCalledWith("mark-read-btn-fail")
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument()
    expect(screen.getByText("Schedule update")).toBeInTheDocument()
  })

  it("keeps the clear confirmation dialog mounted while it animates out on cancel", async () => {
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [
          {
            id: "clear-exit-1",
            title: "Schedule update",
            body: "Room changed",
            created_at: "2026-05-01T12:00:00Z",
            read: false,
          },
        ],
        unreadCount: 1,
      })
    )

    render(
      <LazyMotion features={domAnimation}>
        <NotificationsBell />
      </LazyMotion>
    )

    fireEvent.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

    const clearButton = screen.getByRole("button", { name: "Clear" })
    act(() => {
      clearButton.focus()
    })
    expect(clearButton).toHaveFocus()
    fireEvent.click(clearButton)

    const alertDialog = await screen.findByRole("alertdialog", {
      name: "Delete all notifications?",
    })
    await waitFor(() => expect(alertDialog.contains(document.activeElement)).toBe(true))

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

      expect(alertDialog).toBeInTheDocument()
      expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument()
    } finally {
      cleanup()
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })
})
