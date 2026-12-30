import type { ReactNode } from "react"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
    i18n: { language: "en" },
  }),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import NotificationsBell, { focusNotificationItemOrPanel } from "../NotificationsBell"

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

describe("NotificationsBell action focus and error alert", () => {
  beforeEach(() => {
    useNotificationsMock.mockReset()
    useNotificationsMock.mockReturnValue(createNotificationsState())
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("moves focus to the linked notification after marking it read via Enter", async () => {
    const user = userEvent.setup()
    const markRead = vi.fn().mockResolvedValue(undefined)
    const notification = {
      id: "linked-1",
      title: "Schedule update",
      body: "Room changed",
      created_at: "2026-05-01T12:00:00Z",
      read: false,
      link: "/schedule",
    }
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [notification],
        unreadCount: 1,
        markRead,
      })
    )

    const { rerender } = render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

    const panel = screen.getByRole("dialog", { name: "Notifications" })
    const markReadButton = screen.getByRole("button", { name: "Mark “Schedule update” as read" })
    act(() => {
      markReadButton.focus()
    })
    expect(markReadButton).toHaveFocus()

    await user.keyboard("{Enter}")

    expect(markRead).toHaveBeenCalledTimes(1)
    expect(markRead).toHaveBeenCalledWith("linked-1")

    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [{ ...notification, read: true }],
        unreadCount: 0,
        markRead,
      })
    )
    rerender(<NotificationsBell />)

    expect(
      screen.queryByRole("button", { name: "Mark “Schedule update” as read" })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument()
    const link = screen.getByRole("link", { name: /Schedule update/ })
    expect(panel.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(link)
    expect(document.activeElement).not.toBe(document.body)
  })

  it("moves focus to the unlinked notification after marking it read via Enter", async () => {
    const user = userEvent.setup()
    const markRead = vi.fn().mockResolvedValue(undefined)
    const notification = {
      id: "unlinked-1",
      title: "Plain notice",
      body: "No link destination",
      created_at: "2026-05-01T12:00:00Z",
      read: false,
    }
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [notification],
        unreadCount: 1,
        markRead,
      })
    )

    const { rerender } = render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

    const panel = screen.getByRole("dialog", { name: "Notifications" })
    const markReadButton = screen.getByRole("button", { name: "Mark “Plain notice” as read" })
    act(() => {
      markReadButton.focus()
    })
    expect(markReadButton).toHaveFocus()

    await user.keyboard("{Enter}")

    expect(markRead).toHaveBeenCalledTimes(1)
    expect(markRead).toHaveBeenCalledWith("unlinked-1")

    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [{ ...notification, read: true }],
        unreadCount: 0,
        markRead,
      })
    )
    rerender(<NotificationsBell />)

    const readAnchor = screen.getByText("Plain notice").closest("a")
    expect(readAnchor).not.toBeNull()
    expect(readAnchor).toHaveAttribute("tabindex", "-1")
    expect(readAnchor).not.toHaveAttribute("href")
    expect(
      screen.queryByRole("button", { name: "Mark “Plain notice” as read" })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument()
    expect(panel.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(readAnchor)
    expect(document.activeElement).not.toBe(document.body)
  })

  it("moves focus to the panel when marking all read disables the button", async () => {
    const user = userEvent.setup()
    const markAll = vi.fn().mockResolvedValue(undefined)
    const notification = {
      id: "unread-1",
      title: "Unread notice",
      body: "Pending update",
      created_at: "2026-05-01T12:00:00Z",
      read: false,
    }
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [notification],
        unreadCount: 1,
        markAll,
      })
    )

    const { rerender } = render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))

    const panel = screen.getByRole("dialog", { name: "Notifications" })
    const markAllButton = screen.getByRole("button", { name: "Mark all as read" })
    act(() => {
      markAllButton.focus()
    })
    expect(markAllButton).toHaveFocus()

    await user.keyboard("{Enter}")

    expect(markAll).toHaveBeenCalledTimes(1)

    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [notification],
        unreadCount: 1,
        markAll,
        isMarkingAll: true,
      })
    )
    rerender(<NotificationsBell />)

    expect(screen.getByRole("button", { name: "Mark all as read" })).toBeDisabled()
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument()
    expect(panel.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(panel)
    expect(document.activeElement).not.toBe(document.body)
  })

  it("announces the first-load error as an alert with a retry button", async () => {
    const user = userEvent.setup()
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        isError: true,
        isRefetching: false,
      })
    )

    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const alert = screen.getByRole("alert")
    expect(alert).toBeInTheDocument()
    expect(alert).toHaveTextContent("Error loading notifications")
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument()
  })

  it("handles detached buttons safely in focusNotificationItemOrPanel", () => {
    const detachedButton = document.createElement("button")
    expect(detachedButton.parentElement).toBeNull()
    expect(() => focusNotificationItemOrPanel(detachedButton, null)).not.toThrow()

    const panel = document.createElement("div")
    panel.tabIndex = -1
    document.body.appendChild(panel)
    try {
      const focusSpy = vi.spyOn(panel, "focus")
      focusNotificationItemOrPanel(detachedButton, panel)
      expect(focusSpy).toHaveBeenCalledTimes(1)
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
      expect(document.activeElement).toBe(panel)
    } finally {
      panel.remove()
    }
  })

  it("closes the dialog and restores focus to the bell trigger after retrying a failed clear", async () => {
    const user = userEvent.setup()
    let resolveRetry!: () => void
    const retryPromise = new Promise<void>((resolve) => {
      resolveRetry = resolve
    })
    const retryMutationFailure = vi.fn().mockReturnValue(retryPromise)

    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        mutationFailures: [
          {
            ownerId: "user-1",
            ownerRevision: 1,
            failureKey: JSON.stringify(["user-1", 1, "clear", null]),
            attemptId: 1,
            mutationSequence: 1,
            operation: "clear",
          },
        ],
        retryMutationFailure,
      })
    )

    render(<NotificationsBell />)
    const trigger = screen.getByRole("button", { name: "Open notifications" })
    await user.click(trigger)

    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument()
    const retryButton = screen.getByRole("button", { name: "Try again: Clear" })
    await user.click(retryButton)
    expect(retryMutationFailure).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRetry()
      await retryPromise
    })

    expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("moves focus to the panel when retrying a failed mark-all removes the retry button", async () => {
    const user = userEvent.setup()
    let rerenderView: (ui: ReactNode) => void = () => {}
    const retryMutationFailure = vi.fn().mockImplementation(async () => {
      useNotificationsMock.mockReturnValue(
        createNotificationsState({
          mutationFailures: [],
          retryMutationFailure,
        })
      )
      rerenderView(<NotificationsBell />)
    })

    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        mutationFailures: [
          {
            ownerId: "user-1",
            ownerRevision: 1,
            failureKey: JSON.stringify(["user-1", 1, "mark-all", null]),
            attemptId: 1,
            mutationSequence: 1,
            operation: "mark-all",
          },
        ],
        retryMutationFailure,
      })
    )

    const { rerender } = render(<NotificationsBell />)
    rerenderView = rerender
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const panel = screen.getByRole("dialog", { name: "Notifications" })
    const retryButton = screen.getByRole("button", { name: "Try again: Mark all as read" })
    act(() => {
      retryButton.focus()
    })
    expect(retryButton).toHaveFocus()

    await user.keyboard("{Enter}")
    await act(async () => {
      await Promise.resolve()
    })

    expect(retryMutationFailure).toHaveBeenCalledTimes(1)
    expect(
      screen.queryByRole("button", { name: "Try again: Mark all as read" })
    ).not.toBeInTheDocument()
    expect(panel.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(panel)
    expect(document.activeElement).not.toBe(document.body)
  })

  it("moves focus to the panel when retrying a first-load error starts refetching", async () => {
    const user = userEvent.setup()
    let rerenderView: (ui: ReactNode) => void = () => {}
    const refetch = vi.fn().mockImplementation(() => {
      useNotificationsMock.mockReturnValue(
        createNotificationsState({
          isError: true,
          isRefetching: true,
          refetch,
        })
      )
      rerenderView(<NotificationsBell />)
    })

    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        isError: true,
        isRefetching: false,
        refetch,
      })
    )

    const { rerender } = render(<NotificationsBell />)
    rerenderView = rerender
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const panel = screen.getByRole("dialog", { name: "Notifications" })
    const retryButton = screen.getByRole("button", { name: "Try again" })
    act(() => {
      retryButton.focus()
    })
    expect(retryButton).toHaveFocus()

    await user.keyboard("{Enter}")
    await act(async () => {
      await Promise.resolve()
    })

    expect(refetch).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
    expect(panel.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(panel)
    expect(document.activeElement).not.toBe(document.body)
  })

  it("moves focus to the panel when confirming clear disables the button and clearAll rejects", async () => {
    const user = userEvent.setup()
    let rejectClear!: (reason?: unknown) => void
    const clearPromise = new Promise<void>((_resolve, reject) => {
      rejectClear = reject
    })
    let rerenderView: (ui: ReactNode) => void = () => {}
    const notification = {
      id: "unread-1",
      title: "Unread notice",
      body: "Pending update",
      created_at: "2026-05-01T12:00:00Z",
      read: false,
    }
    const renderBell = () => (
      <>
        <main id="main-content" tabIndex={-1} />
        <NotificationsBell />
      </>
    )
    const clearAll = vi.fn().mockImplementation(() => {
      useNotificationsMock.mockReturnValue(
        createNotificationsState({
          data: [notification],
          unreadCount: 1,
          clearAll,
          isClearing: true,
        })
      )
      rerenderView(renderBell())
      return clearPromise
    })

    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [notification],
        unreadCount: 1,
        clearAll,
      })
    )

    const { rerender } = render(renderBell())
    rerenderView = rerender
    const mainContent = screen.getByRole("main")

    await user.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))
    const panel = screen.getByRole("dialog", { name: "Notifications" })

    await user.click(screen.getByRole("button", { name: "Clear" }))

    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "Delete all notifications?",
    })
    await user.click(within(confirmDialog).getByRole("button", { name: "Delete" }))

    expect(clearAll).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    await act(async () => {
      rejectClear(new Error("Clear failed"))
      await clearPromise.catch(() => undefined)
      await Promise.resolve()
      useNotificationsMock.mockReturnValue(
        createNotificationsState({
          data: [notification],
          unreadCount: 1,
          clearAll,
          isClearing: false,
        })
      )
      rerenderView(renderBell())
    })

    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument()
    await waitFor(() => expect(document.activeElement).toBe(panel))
    expect(panel.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(mainContent)
    expect(document.activeElement).not.toBe(document.body)
  })

  it("returns focus to the bell trigger instead of the closing panel when Clear All resolves quickly", async () => {
    const user = userEvent.setup()
    let rerenderView: (ui: ReactNode) => void = () => {}
    const notification = {
      id: "quick-clear-1",
      title: "Notice",
      body: "Body",
      created_at: "2026-05-01T12:00:00Z",
      read: false,
    }
    const renderBell = () => (
      <>
        <main id="main-content" tabIndex={-1} />
        <NotificationsBell />
      </>
    )
    const clearAll = vi.fn().mockImplementation(() => {
      useNotificationsMock.mockReturnValue(
        createNotificationsState({
          data: [notification],
          unreadCount: 1,
          clearAll,
          isClearing: true,
        })
      )
      rerenderView(renderBell())
      return Promise.resolve(undefined)
    })
    useNotificationsMock.mockReturnValue(
      createNotificationsState({
        data: [notification],
        unreadCount: 1,
        clearAll,
      })
    )

    const { rerender } = render(renderBell())
    rerenderView = rerender
    const bellTrigger = screen.getByRole("button", { name: "Open notifications: 1 unread" })
    await user.click(bellTrigger)
    const panel = screen.getByRole("dialog", { name: "Notifications" })

    await user.click(screen.getByRole("button", { name: "Clear" }))
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "Delete all notifications?",
    })
    await user.click(within(confirmDialog).getByRole("button", { name: "Delete" }))

    expect(clearAll).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(document.activeElement).toBe(bellTrigger))
    expect(document.activeElement).not.toBe(panel)
  })
})
