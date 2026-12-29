import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { useNotifications } from "@/hooks/useNotifications"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"

const useNotificationsMock = vi.hoisted(() => vi.fn())
const translationState = vi.hoisted(() => ({ language: "en" }))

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
  "system:notificationsBell.empty": "Nothing yet",
  "system:notificationsBell.error": "Error loading notifications",
  "system:notificationsBell.markRead": "Mark as read",
  "system:notificationsBell.markReadItem": "Mark “{{title}}” as read",
  "system:notificationsBell.justNow": "just now",
  "system:notificationsBell.loadMore": "Load more",
  "system:notificationsBell.loadingMore": "Loading more…",
  "system:notificationsBell.loadMoreError": "Couldn't load more notifications",
  "system:errorBoundary.title": "Something went wrong",
  "system:errorBoundary.retry": "Try again",
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      (translations[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name])
      ),
    i18n: { language: translationState.language },
  }),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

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
    ...overrides,
  }
}

describe("NotificationsBell interactions", () => {
  beforeEach(() => {
    useNotificationsMock.mockReset()
    useNotificationsMock.mockReturnValue(createNotificationsState())
    translationState.language = "en"
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("formats relative timestamps in English for a language tag like en-RU", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-05-01T12:05:00Z"))
    translationState.language = "en-RU"
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [
          {
            id: "locale-1",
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
      <CampusTimezoneProvider timeZone="UTC">
        <NotificationsBell />
      </CampusTimezoneProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

    expect(screen.getByText("5 minutes ago")).toBeInTheDocument()
  })

  it("skips a read unlinked notification on Tab from Clear and closes the panel back to the trigger", () => {
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [
          {
            id: "read-unlinked",
            title: "Already read notice",
            body: "No link destination",
            created_at: "2026-05-01T12:00:00Z",
            read: true,
          },
        ],
      })
    )

    render(<NotificationsBell />)

    const trigger = screen.getByRole("button", { name: "Open notifications" })
    fireEvent.click(trigger)

    const readAnchor = screen.getByText("Already read notice").closest("a")
    expect(readAnchor).not.toBeNull()
    expect(readAnchor).toHaveAttribute("tabindex", "-1")

    const clearButton = screen.getByRole("button", { name: "Clear" })
    act(() => {
      clearButton.focus()
    })
    expect(clearButton).toHaveFocus()

    fireEvent.keyDown(clearButton, { key: "Tab" })

    expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("closes an empty panel on forward Tab when both header action buttons are disabled", () => {
    render(<NotificationsBell />)

    const trigger = screen.getByRole("button", { name: "Open notifications" })
    fireEvent.click(trigger)

    const dialog = screen.getByRole("dialog", { name: "Notifications" })
    expect(screen.getByRole("button", { name: "Mark all as read" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled()
    expect(dialog).toHaveFocus()

    fireEvent.keyDown(dialog, { key: "Tab" })

    expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("closes the panel and returns focus to the trigger on Shift+Tab directly from the focused panel", () => {
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [
          {
            id: "shift-tab-1",
            title: "Unread notice",
            body: "Details",
            created_at: "2026-05-01T12:00:00Z",
            read: false,
            link: "/news",
          },
        ],
        unreadCount: 1,
      })
    )

    render(<NotificationsBell />)

    const trigger = screen.getByRole("button", { name: "Open notifications: 1 unread" })
    fireEvent.click(trigger)

    const dialog = screen.getByRole("dialog", { name: "Notifications" })
    expect(dialog).toHaveFocus()

    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true })

    expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("shows the matching notification title in a mark-read failure alert when multiple notifications exist", () => {
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [
          {
            id: "notif-1",
            title: "First notification",
            body: "First body",
            created_at: "2026-05-01T12:00:00Z",
            read: false,
          },
          {
            id: "notif-2",
            title: "Second notification",
            body: "Second body",
            created_at: "2026-05-01T12:01:00Z",
            read: false,
          },
        ],
        unreadCount: 2,
        mutationFailures: [
          {
            operation: "mark-read",
            notificationId: "notif-2",
            ownerId: "user-1",
            ownerRevision: 1,
            failureKey: '["user-1",1,"mark-read","notif-2"]',
            attemptId: 1,
            mutationSequence: 1,
          },
        ],
      })
    )

    render(<NotificationsBell />)
    fireEvent.click(screen.getByRole("button", { name: "Open notifications: 2 unread" }))

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Something went wrong: Mark as read: Second notification")
    expect(
      screen.getByRole("button", { name: "Try again: Mark as read: Second notification" })
    ).toBeInTheDocument()
  })

  it("blocks unread link clicks while loading without blocking already-read links", () => {
    const markRead = vi.fn().mockResolvedValue(undefined)
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        isLoading: true,
        markRead,
        unreadCount: 1,
        data: [
          {
            id: "unread-linked",
            title: "Unread schedule item",
            body: "Pending readiness",
            created_at: "2026-05-01T12:00:00Z",
            read: false,
            link: "/schedule",
          },
          {
            id: "read-linked",
            title: "Read news item",
            body: "Already read",
            created_at: "2026-05-01T12:01:00Z",
            read: true,
            link: "/news",
          },
        ],
      })
    )

    const attemptedNavigations: string[] = []
    const captureBrowserNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return
      const anchor = event.target.closest("a[href]")
      if (!anchor) return
      attemptedNavigations.push(anchor.getAttribute("href") ?? "")
      event.preventDefault()
    }
    document.addEventListener("click", captureBrowserNavigation)

    try {
      render(<NotificationsBell />)
      fireEvent.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

      const unreadLink = screen.getByRole("link", { name: /Unread schedule item/ })
      const unreadClick = new MouseEvent("click", { bubbles: true, cancelable: true })
      fireEvent(unreadLink, unreadClick)

      expect(unreadClick.defaultPrevented).toBe(true)
      expect(markRead).not.toHaveBeenCalled()
      expect(attemptedNavigations).toEqual([])

      const readLink = screen.getByRole("link", { name: /Read news item/ })
      const readClick = new MouseEvent("click", { bubbles: true, cancelable: true })
      fireEvent(readLink, readClick)

      expect(markRead).not.toHaveBeenCalled()
      expect(attemptedNavigations).toEqual(["/news"])
    } finally {
      document.removeEventListener("click", captureBrowserNavigation)
    }
  })

  it("preserves native navigation on meta-click and middle-click of unread links while marking read", () => {
    const markRead = vi.fn(() => new Promise<void>(() => undefined))
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        markRead,
        unreadCount: 1,
        data: [
          {
            id: "unread-event",
            title: "Campus event",
            body: "Open details",
            created_at: "2026-05-01T12:00:00Z",
            read: false,
            link: "/events/1",
          },
        ],
      })
    )

    const attemptedNavigations: string[] = []
    const captureBrowserNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return
      const anchor = event.target.closest("a[href]")
      if (!anchor) return
      attemptedNavigations.push(anchor.getAttribute("href") ?? "")
      event.preventDefault()
    }
    document.addEventListener("click", captureBrowserNavigation)

    try {
      render(<NotificationsBell />)
      fireEvent.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

      const eventLink = screen.getByRole("link", { name: /Campus event/ })

      const metaClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        metaKey: true,
      })
      fireEvent(eventLink, metaClick)

      expect(markRead).toHaveBeenCalledTimes(1)
      expect(markRead).toHaveBeenCalledWith("unread-event")
      expect(attemptedNavigations).toEqual(["/events/1"])

      const middleClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 1,
      })
      fireEvent(eventLink, middleClick)

      expect(markRead).toHaveBeenCalledTimes(2)
      expect(attemptedNavigations).toEqual(["/events/1", "/events/1"])
    } finally {
      document.removeEventListener("click", captureBrowserNavigation)
    }
  })

  it("allows long unbroken notification titles and bodies to wrap inside the flex column", () => {
    const longTitle = "A".repeat(120)
    const longBody = "B".repeat(200)
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [
          {
            id: "long-unbroken-1",
            title: longTitle,
            body: longBody,
            created_at: "2026-05-01T12:00:00Z",
            read: false,
          },
        ],
        unreadCount: 1,
      })
    )

    render(<NotificationsBell />)
    fireEvent.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

    const titleElement = screen.getByText(longTitle)
    const bodyElement = screen.getByText(longBody)
    const contentWrapper = titleElement.parentElement

    expect(titleElement.tagName).toBe("P")
    expect(bodyElement.tagName).toBe("P")
    expect(contentWrapper).not.toBeNull()
    expect(contentWrapper).toHaveClass("flex-1", "min-w-0")
    expect(titleElement).toHaveClass("break-words")
    expect(bodyElement).toHaveClass("break-words")
  })

  it("omits the raw notification ID from a mark-read failure banner when the item is absent from the list", () => {
    const missingNotificationId = "11111111-2222-3333-4444-555555555555"
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [
          {
            id: "present-notification-1",
            title: "Existing notice",
            body: "Still in the list",
            created_at: "2026-05-01T12:00:00Z",
            read: false,
          },
        ],
        unreadCount: 1,
        mutationFailures: [
          {
            operation: "mark-read",
            notificationId: missingNotificationId,
            ownerId: "user-1",
            ownerRevision: 1,
            failureKey: `["user-1",1,"mark-read","${missingNotificationId}"]`,
            attemptId: 1,
            mutationSequence: 1,
          },
        ],
      })
    )

    render(<NotificationsBell />)
    fireEvent.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Something went wrong: Mark as read")
    expect(alert).not.toHaveTextContent(missingNotificationId)

    const retryButton = screen.getByRole("button", { name: "Try again: Mark as read" })
    expect(retryButton).toBeInTheDocument()
    expect(retryButton).not.toHaveTextContent(missingNotificationId)
  })

  it("disables header actions when the list is empty while keeping the failure banner retry enabled", () => {
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [],
        unreadCount: 0,
        mutationFailures: [
          {
            operation: "clear",
            ownerId: "user-1",
            ownerRevision: 1,
            failureKey: '["user-1",1,"clear",null]',
            attemptId: 1,
            mutationSequence: 1,
          },
        ],
      })
    )

    render(<NotificationsBell />)
    fireEvent.click(screen.getByRole("button", { name: "Open notifications" }))

    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong: Clear")
    expect(screen.getByRole("button", { name: "Mark all as read" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Try again: Clear" })).toBeEnabled()
  })
})
