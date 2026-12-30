import { expectInlineStyle, expectInlineStyleAbsent } from "@/tests/helpers/expectInlineStyle"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { useNotifications } from "@/hooks/useNotifications"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { formatCampusDateTime } from "@/utils/campusTimezone"
import NotificationsBell, {
  canUpdateNotificationPosition,
  focusNotificationTrigger,
  navigateAfterNotificationRead,
  shouldCloseNotificationDropdown,
} from "../feedback/NotificationsBell"

const useNotificationsMock = vi.fn()
const motionState = vi.hoisted(() => ({ reducedMotion: false }))
const translationState = vi.hoisted(() => ({ namespaces: [] as unknown[], language: "en" }))
const mediaQueryState = vi.hoisted(() => ({ queries: [] as string[] }))

vi.mock("@/hooks/useNotifications", () => ({
  useNotifications: () => useNotificationsMock(),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    mediaQueryState.queries.push(query)
    return query === "(prefers-reduced-motion: reduce)" && motionState.reducedMotion
  },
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
  useTranslation: (namespaces: unknown) => {
    translationState.namespaces.push(namespaces)
    return {
      t: (key: string, options?: Record<string, unknown>) =>
        (translations[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
          String(options?.[name])
        ),
      i18n: { language: translationState.language },
    }
  },
}))

// Mock framer-motion to avoid animation issues in tests
vi.mock("framer-motion", () => {
  const motionComponent = (Tag: string) => {
    const Component = ({
      children,
      className,
      onClick,
      ...props
    }: React.ComponentProps<"div"> & { [key: string]: unknown }) => {
      // Filter out framer-motion specific props
      const filteredProps = { ...props }
      const motionVariants = filteredProps.variants
      const motionInitial = filteredProps.initial
      const motionAnimate = filteredProps.animate
      const motionExit = filteredProps.exit
      const motionProps = [
        "initial",
        "animate",
        "exit",
        "variants",
        "transition",
        "whileHover",
        "whileTap",
        "whileFocus",
        "whileDrag",
        "whileInView",
        "viewport",
        "layout",
        "layoutId",
      ]
      motionProps.forEach((prop) => delete filteredProps[prop])
      if (motionVariants !== undefined) {
        filteredProps["data-motion-variants"] = JSON.stringify(motionVariants)
      }
      if (motionInitial !== undefined) filteredProps["data-motion-initial"] = String(motionInitial)
      if (motionAnimate !== undefined) filteredProps["data-motion-animate"] = String(motionAnimate)
      if (motionExit !== undefined) filteredProps["data-motion-exit"] = String(motionExit)
      const motionStyle = filteredProps.style as Record<string, unknown> | undefined
      if (motionStyle !== undefined && "x" in motionStyle) {
        const { x: motionX, ...domStyle } = motionStyle
        filteredProps["data-motion-x"] = String(motionX)
        filteredProps.style = domStyle
      }

      const Element = Tag as React.ElementType
      return (
        <Element className={className} onClick={onClick} {...filteredProps}>
          {children}
        </Element>
      )
    }
    Component.displayName = `Motion(${Tag})`
    return Component as unknown as React.ComponentType<unknown>
  }

  // Also expose `m` (LazyMotion minimal component) since
  // production code now uses `<m.X>` JSX after the framer-motion → m bulk
  // swap. Same proxy shape as `motion` so any tag works.
  const motionProxy = {
    div: motionComponent("div"),
    button: motionComponent("button"),
    span: motionComponent("span"),
  }
  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    LazyMotion: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    MotionConfig: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    domAnimation: {},
    domMax: {},
    motion: motionProxy,
    m: motionProxy,
    useReducedMotion: () => motionState.reducedMotion,
  }
})

describe("NotificationsBell", () => {
  type NotificationsState = ReturnType<typeof useNotifications>

  const baseState = (): NotificationsState => ({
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
  })

  beforeEach(() => {
    useNotificationsMock.mockReset()
    motionState.reducedMotion = false
    translationState.namespaces.length = 0
    translationState.language = "en"
    mediaQueryState.queries.length = 0
  })

  afterEach(() => {
    // Spies such as the HTMLElement.prototype.getBoundingClientRect stub must
    // not outlive the test that installed them, whatever order the tests run in.
    vi.restoreAllMocks()
  })

  it.each([false, true])(
    "keeps directional tab order when a focused notification becomes read (reverse: %s)",
    async (reverse) => {
      const state = baseState()
      state.data = [
        { id: "first", title: "First unread", body: "Body", created_at: "2024-01-01", read: false },
        {
          id: "next",
          title: "Next article",
          body: "Body",
          created_at: "2024-01-01",
          read: true,
          link: "/news",
        },
      ]
      useNotificationsMock.mockReturnValue(state)
      const user = userEvent.setup()
      const view = render(<NotificationsBell />)
      await user.click(screen.getByRole("button", { name: "Open notifications" }))
      const first = screen.getByRole("link", { name: /First unread/ })
      const next = screen.getByRole("link", { name: /Next article/ })
      first.focus()
      await user.keyboard("{Enter}")
      expect(state.markRead).toHaveBeenCalledWith("first")

      state.data = state.data.map((entry) =>
        entry.id === "first" ? { ...entry, read: true } : entry
      )
      view.rerender(<NotificationsBell />)
      expect(first).toHaveFocus()
      expect(first).not.toHaveAttribute("href")
      await user.tab({ shift: reverse })
      expect(reverse ? screen.getByRole("button", { name: "Clear" }) : next).toHaveFocus()
    }
  )

  it("does not move focus when a notification is marked read after the user leaves it", async () => {
    const state = baseState()
    let finishMarkRead: (() => void) | undefined
    state.markRead = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishMarkRead = resolve
        })
    )
    state.data = [
      { id: "first", title: "First unread", body: "Body", created_at: "2024-01-01", read: false },
      {
        id: "next",
        title: "Next article",
        body: "Body",
        created_at: "2024-01-01",
        read: true,
        link: "/news",
      },
    ]
    useNotificationsMock.mockReturnValue(state)
    const user = userEvent.setup()
    const view = render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))
    const first = screen.getByRole("link", { name: /First unread/ })
    const next = screen.getByRole("link", { name: /Next article/ })
    first.focus()
    await user.keyboard("{Enter}")
    next.focus()
    expect(finishMarkRead).toBeDefined()
    await act(async () => {
      finishMarkRead?.()
      await Promise.resolve()
    })
    state.data = state.data.map((entry) =>
      entry.id === "first" ? { ...entry, read: true } : entry
    )
    view.rerender(<NotificationsBell />)
    expect(next).toHaveFocus()
    screen.getByRole("button", { name: "Clear" }).focus()
    await user.tab()
    expect(next).toHaveFocus()
  })

  it("starts closed and loads notification strings from the system namespace", () => {
    useNotificationsMock.mockReturnValue(baseState())
    const addEventListener = vi.spyOn(window, "addEventListener")
    render(<NotificationsBell />)

    const trigger = screen.getByRole("button", { name: "Open notifications" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    expect(trigger).not.toHaveAttribute("aria-controls")
    expect(trigger).not.toHaveAttribute("data-unread")
    expect(document.querySelector(".animate-ping")).not.toBeInTheDocument()
    expect(translationState.namespaces).toContainEqual(["system"])
    expect(mediaQueryState.queries).toContain("(prefers-reduced-motion: reduce)")
    expect(addEventListener.mock.calls.some(([type]) => String(type) === "resize")).toBe(false)
    addEventListener.mockRestore()
  })

  it("keeps positioning, focus, and outside-click guards total for missing nodes", () => {
    const trigger = document.createElement("button")
    const dropdown = document.createElement("div")
    const outside = document.createElement("span")
    document.body.append(trigger, dropdown, outside)
    const focus = vi.spyOn(trigger, "focus")

    expect(canUpdateNotificationPosition(false, null)).toBe(false)
    expect(canUpdateNotificationPosition(false, trigger)).toBe(false)
    expect(canUpdateNotificationPosition(true, null)).toBe(false)
    expect(canUpdateNotificationPosition(true, trigger)).toBe(true)

    focusNotificationTrigger(null)
    expect(focus).not.toHaveBeenCalled()
    focusNotificationTrigger(trigger)
    expect(focus).toHaveBeenCalledTimes(1)

    expect(shouldCloseNotificationDropdown(false, trigger, dropdown, outside)).toBe(false)
    expect(shouldCloseNotificationDropdown(true, null, dropdown, outside)).toBe(false)
    expect(shouldCloseNotificationDropdown(true, trigger, null, outside)).toBe(false)
    expect(shouldCloseNotificationDropdown(true, trigger, dropdown, trigger)).toBe(false)
    expect(shouldCloseNotificationDropdown(true, trigger, dropdown, dropdown)).toBe(false)
    expect(shouldCloseNotificationDropdown(true, trigger, dropdown, outside)).toBe(true)

    trigger.remove()
    dropdown.remove()
    outside.remove()
  })

  it("navigates after marking a notification read and stays put when marking fails", async () => {
    const navigate = vi.fn()
    const markRead = vi.fn().mockResolvedValue(undefined)
    await navigateAfterNotificationRead(markRead, "notification-1", "/news/one", navigate)
    expect(markRead).toHaveBeenCalledWith("notification-1")
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith("/news/one")

    navigate.mockClear()
    markRead.mockRejectedValueOnce(new Error("request failed"))
    await expect(
      navigateAfterNotificationRead(markRead, "notification-1", "/news/one", navigate)
    ).rejects.toThrow("request failed")
    expect(navigate).not.toHaveBeenCalled()
  })

  it("uses browser navigation when no navigation callback is injected", async () => {
    const assign = vi.fn()
    vi.stubGlobal("window", { location: { assign } })
    try {
      await navigateAfterNotificationRead(vi.fn().mockResolvedValue(undefined), "n1", "/news/one")
      expect(assign).toHaveBeenCalledWith("/news/one")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("keeps the failed mark-read retry target without exposing the raw notification id when its item is no longer in the list", async () => {
    const state = baseState()
    state.mutationFailures = [
      {
        ownerId: "notifications-test-user",
        ownerRevision: 1,
        operation: "mark-read",
        notificationId: "missing-notification",
        failureKey: "read-failure-key",
        attemptId: 1,
        mutationSequence: 1,
      },
    ]
    state.retryMutationFailure = vi.fn().mockRejectedValue(new Error("still unavailable"))
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))
    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Something went wrong: Mark as read")
    expect(alert).not.toHaveTextContent("missing-notification")

    await user.click(
      screen.getByRole("button", {
        name: "Try again: Mark as read",
      })
    )
    expect(state.retryMutationFailure).toHaveBeenCalledWith(state.mutationFailures[0])
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong: Mark as read")
    expect(screen.getByRole("alert")).not.toHaveTextContent("missing-notification")
  })

  it("does not render an unread badge when the count is zero", async () => {
    const state = baseState()
    state.data = [
      {
        id: "read-only",
        title: "Read update",
        body: "No badge expected",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    useNotificationsMock.mockReturnValue(state)
    const user = userEvent.setup()
    render(<NotificationsBell />)

    await user.click(screen.getByRole("button", { name: "Open notifications" }))
    expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()
    expect(screen.queryByText(/New$/)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Open notifications" })).not.toHaveAttribute(
      "data-unread"
    )
  })

  it("does not access the DOM while rendering on the server", () => {
    useNotificationsMock.mockReturnValue(baseState())
    const serverDocument = globalThis.document
    vi.stubGlobal("document", undefined)
    try {
      expect(() => renderToString(<NotificationsBell />)).not.toThrow()
    } finally {
      vi.stubGlobal("document", serverDocument)
    }
  })

  it("exposes dialog state and closes with Escape while restoring trigger focus", async () => {
    useNotificationsMock.mockReturnValue(baseState())
    const user = userEvent.setup()
    render(<NotificationsBell />)
    const trigger = screen.getByRole("button", { name: "Open notifications" })

    await user.click(trigger)
    expect(trigger).toHaveAttribute("aria-expanded", "true")
    const dialog = screen.getByRole("dialog", { name: "Notifications" })
    expect(dialog.id).not.toBe("")
    expect(trigger).toHaveAttribute("aria-controls", dialog.id)
    expect(screen.getByRole("button", { name: "Mark all as read" })).toHaveAttribute(
      "aria-label",
      "Mark all as read"
    )
    expect(screen.getByRole("button", { name: "Mark all as read" })).toHaveAttribute(
      "title",
      "Mark all as read"
    )
    expect(screen.getByRole("button", { name: "Clear" })).toHaveAttribute("aria-label", "Clear")
    expect(screen.getByRole("button", { name: "Clear" })).toHaveAttribute("title", "Clear")

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(trigger).not.toHaveAttribute("aria-controls")
    expect(trigger).toHaveFocus()
  })

  it("returns focus to the trigger when Escape is pressed inside the panel", async () => {
    const state = baseState()
    state.data = [
      {
        id: "focus-1",
        title: "Focus unread",
        body: "Body",
        created_at: "2024-01-01T00:00:00Z",
        read: false,
      },
    ]
    useNotificationsMock.mockReturnValue(state)
    const user = userEvent.setup()
    render(<NotificationsBell />)
    const trigger = screen.getByRole("button", { name: "Open notifications" })
    await user.click(trigger)
    const clear = screen.getByRole("button", { name: "Clear" })
    act(() => clear.focus())
    expect(clear).toHaveFocus()

    fireEvent.keyDown(document, { key: "Escape" })

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("keeps a mark-read click from reaching surrounding click handlers", async () => {
    const state = baseState()
    state.data = [
      {
        id: "isolated-1",
        title: "Isolated unread",
        body: "Body",
        created_at: "2024-01-01T00:00:00Z",
        read: false,
      },
    ]
    useNotificationsMock.mockReturnValue(state)
    const user = userEvent.setup()
    const outerClick = vi.fn()
    render(
      <div role="presentation" onClick={outerClick}>
        <NotificationsBell />
      </div>
    )
    await user.click(screen.getByRole("button", { name: "Open notifications" }))
    outerClick.mockClear()

    fireEvent.click(screen.getByTitle("Mark as read"))

    expect(state.markRead).toHaveBeenCalledWith("isolated-1")
    expect(outerClick).not.toHaveBeenCalled()
  })

  it("keeps the dialog open for non-Escape keys under reduced motion", async () => {
    motionState.reducedMotion = true
    useNotificationsMock.mockReturnValue(baseState())
    const user = userEvent.setup()
    render(<NotificationsBell />)

    await user.click(screen.getByRole("button", { name: "Open notifications" }))
    fireEvent.keyDown(document, { key: "Enter" })

    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument()
  })

  it("renders an error message and disables bulk actions when loading fails", async () => {
    const state = baseState()
    state.isError = true
    state.error = new Error("failed")
    const refetch = vi.fn()
    state.refetch = refetch
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)

    const openButton = screen.getByRole("button", {
      name: "Open notifications",
    })
    await user.click(openButton)

    expect(screen.getByText("Error loading notifications")).toBeInTheDocument()

    const markAllButton = screen.getByTitle("Mark all as read")
    const clearButton = screen.getByTitle("Clear")

    expect(markAllButton).toBeDisabled()
    expect(clearButton).toBeDisabled()
  })

  it("retries fetching notifications when requested", async () => {
    const state = baseState()
    state.isError = true
    const refetch = vi.fn()
    state.refetch = refetch
    useNotificationsMock.mockImplementation(() => state)

    const user = userEvent.setup()
    render(<NotificationsBell />)

    const openButton = screen.getByRole("button", {
      name: "Open notifications",
    })
    await user.click(openButton)

    const retryButton = screen.getByRole("button", { name: "Try again" })
    await user.click(retryButton)

    expect(refetch).toHaveBeenCalledTimes(1)
  })

  it("renders pagination controls and requests more notifications", async () => {
    const state = baseState()
    state.data = [
      {
        id: "uuid-1",
        title: "Welcome",
        body: "",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    state.hasMore = true
    state.nextCursor = "cursor-123"
    const fetchMore = vi.fn()
    state.fetchMore = fetchMore
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)

    const openButton = screen.getByRole("button", {
      name: "Open notifications",
    })
    await user.click(openButton)

    const loadMoreButton = screen.getByRole("button", { name: "Load more" })
    await user.click(loadMoreButton)

    expect(fetchMore).toHaveBeenCalledWith("cursor-123")
  })

  it("disables the pagination button while loading more", async () => {
    const state = baseState()
    state.data = [
      {
        id: "uuid-1",
        title: "Welcome",
        body: "",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    state.hasMore = true
    state.nextCursor = "cursor-123"
    state.isFetchingMore = true
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)

    const openButton = screen.getByRole("button", {
      name: "Open notifications",
    })
    await user.click(openButton)

    const loadMoreButton = screen.getByRole("button", {
      name: "Loading more…",
    })
    expect(loadMoreButton).toBeDisabled()
  })

  it("disables pagination when the server advertises more data without a cursor", async () => {
    const state = baseState()
    state.data = [
      {
        id: "uuid-no-cursor",
        title: "Welcome",
        body: "",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    state.hasMore = true
    state.nextCursor = null
    const fetchMore = vi.fn()
    state.fetchMore = fetchMore
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const loadMoreButton = screen.getByRole("button", { name: "Load more" })
    expect(loadMoreButton).toBeDisabled()
    await user.click(loadMoreButton)
    expect(fetchMore).not.toHaveBeenCalled()
  })

  it("surfaces pagination errors to the user", async () => {
    const state = baseState()
    state.data = [
      {
        id: "uuid-1",
        title: "Welcome",
        body: "",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    state.hasMore = true
    state.isFetchMoreError = true
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)

    const openButton = screen.getByRole("button", {
      name: "Open notifications",
    })
    await user.click(openButton)

    expect(screen.getByText("Couldn't load more notifications")).toBeInTheDocument()
  })

  it("renders the initial loading state while a refetching error is in flight", async () => {
    const state = baseState()
    state.isLoading = true
    state.isError = true
    state.isRefetching = true
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    expect(document.querySelector(".animate-spin")).toBeInTheDocument()
  })

  it("handles unread links, read markers, and notification icon variants", async () => {
    const state = baseState()
    const markRead = vi.fn(() => new Promise<void>(() => undefined))
    state.markRead = markRead
    state.hasMore = true
    state.nextCursor = "next-page"
    state.data = [
      {
        id: "chat-1",
        title: "Unread chat",
        body: "New message",
        created_at: "2024-01-01T00:00:00Z",
        read: false,
        type: "chat.message",
      },
      {
        id: "schedule-1",
        title: "Unread reminder",
        body: "Lesson starts soon",
        created_at: "2024-01-01T00:00:00Z",
        read: false,
        type: "schedule.reminder",
        link: "/schedule",
      },
      {
        id: "other-1",
        title: "Read update",
        body: "A general update",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const chatLink = screen.getByText("Unread chat").closest("a")!
    const scheduleLink = screen.getByText("Unread reminder").closest("a")!
    const readLink = screen.getByText("Read update").closest("a")!
    const markButtons = screen.getAllByTitle("Mark as read")
    expect(markButtons).toHaveLength(2)
    markButtons[1]!.focus()
    await user.tab()
    expect(screen.getByRole("button", { name: "Load more" })).toHaveFocus()
    expect(chatLink).toHaveAttribute("href", "#")
    expect(chatLink).toHaveClass("flex", "gap-3", "cursor-default", "[@media(hover:none)]:pr-10")
    expect(scheduleLink).toHaveAttribute("href", "/schedule")
    expect(scheduleLink).toHaveClass("cursor-pointer")
    expect(readLink).not.toHaveAttribute("href")
    expect(screen.queryByRole("link", { name: /Read update/ })).not.toBeInTheDocument()
    expect(readLink).toHaveClass("cursor-default")
    expect(readLink).not.toHaveClass("[@media(hover:none)]:pr-10")

    const chatRow = chatLink.parentElement!
    const scheduleRow = scheduleLink.parentElement!
    const readRow = readLink.parentElement!
    expect(chatRow).toHaveClass("relative", "group", "bg-brand/[calc(var(--opacity-faint)*100%)]")
    expect(readRow).not.toHaveClass("bg-brand/[calc(var(--opacity-faint)*100%)]")
    expect(readRow.className).toBe(
      "relative group border-b border-(--border-popover) last:border-0 p-4 transition-colors hover:bg-(--bg-popover-hover)"
    )
    expect(chatLink.children[0]).toHaveClass(
      "w-8",
      "h-8",
      "rounded-full",
      "bg-brand-subtle",
      "text-brand"
    )
    expect(readLink.children[0]).toHaveClass(
      "w-8",
      "h-8",
      "rounded-full",
      "bg-(--bg-popover-hover)",
      "text-(--text-secondary)"
    )
    expect(chatLink.querySelector("svg")).toHaveClass("lucide-message-circle")
    expect(scheduleLink.querySelector("svg")).toHaveClass("lucide-calendar")
    expect(readLink.querySelector("svg")).toHaveClass("lucide-bell")
    expect(screen.getByText("Unread chat")).toHaveClass("text-text-primary")
    expect(screen.getByText("Read update")).toHaveClass("text-(--text-secondary)")
    expect(screen.getByText("Unread chat")).toHaveClass("text-sm", "font-medium", "leading-tight")
    expect(chatRow.querySelector("svg")?.outerHTML).not.toBe(
      scheduleRow.querySelector("svg")?.outerHTML
    )
    expect(scheduleRow.querySelector("svg")?.outerHTML).not.toBe(
      readRow.querySelector("svg")?.outerHTML
    )
    const itemVariants = JSON.parse(chatRow.getAttribute("data-motion-variants") ?? "null") as {
      hidden: { opacity: number; x: number }
      visible: { opacity: number; x: number }
    }
    expect(itemVariants.hidden).toMatchObject({ opacity: 0, x: -10 })
    expect(itemVariants.visible).toMatchObject({ opacity: 1, x: 0 })

    await user.click(screen.getByText("Unread chat"))
    expect(markRead).toHaveBeenCalledWith("chat-1")

    const noLinkClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    })
    fireEvent(chatLink, noLinkClick)
    expect(noLinkClick.defaultPrevented).toBe(true)
    expect(markRead).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByText("Unread reminder"))
    expect(markRead).toHaveBeenCalledWith("schedule-1")

    fireEvent.click(screen.getByText("Read update"))
    expect(markRead).toHaveBeenCalledTimes(3)

    expect(markButtons[0]).toHaveClass(
      "absolute",
      "top-2",
      "right-2",
      "min-h-11",
      "min-w-11",
      "opacity-0",
      "[@media(hover:none)]:opacity-100",
      "group-hover:opacity-100",
      "focus:opacity-100"
    )
    markRead.mockClear()
    const markReadClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    })
    fireEvent(markButtons[0]!, markReadClick)
    expect(markReadClick.defaultPrevented).toBe(true)
    expect(markRead).toHaveBeenCalledTimes(1)
    expect(markRead).toHaveBeenCalledWith("chat-1")
  })

  it("prevents unread link navigation until its mark-read request succeeds", async () => {
    const state = baseState()
    state.data = [
      {
        id: "linked-click",
        title: "Linked update",
        body: "Open the destination",
        created_at: "2024-01-01T00:00:00Z",
        read: false,
        link: "/news/linked-click",
      },
      {
        id: "read-link",
        title: "Previously read update",
        body: "Already handled",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
        link: "/news/already-read",
      },
    ]
    const markRead = vi.fn(() => new Promise<void>(() => undefined))
    state.markRead = markRead
    useNotificationsMock.mockReturnValue(state)

    const attemptedNavigations: string[] = []
    const emulateBrowserDefaultNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return
      const link = event.target.closest("a[href]")
      if (!link) return

      attemptedNavigations.push(link.getAttribute("href")!)
      // Model the browser accepting the navigation while preventing jsdom's
      // unsupported cross-document navigation from running in this test.
      event.preventDefault()
    }
    document.addEventListener("click", emulateBrowserDefaultNavigation)

    const user = userEvent.setup()
    try {
      render(<NotificationsBell />)
      await user.click(screen.getByRole("button", { name: "Open notifications" }))

      const link = screen.getByRole("link", {
        name: /Linked update Open the destination/,
      })
      const click = new MouseEvent("click", { bubbles: true, cancelable: true })
      fireEvent(link, click)

      expect(click.defaultPrevented).toBe(true)
      expect(markRead).toHaveBeenCalledWith("linked-click")
      expect(attemptedNavigations).toEqual([])

      const modifiedClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
      })
      fireEvent(link, modifiedClick)
      expect(modifiedClick.defaultPrevented).toBe(true)
      expect(attemptedNavigations).toEqual(["/news/linked-click"])
      expect(markRead).toHaveBeenCalledTimes(2)

      const readLink = screen.getByRole("link", {
        name: /Previously read update/,
      })
      const readClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      })
      fireEvent(readLink, readClick)
      expect(readClick.defaultPrevented).toBe(true)
      expect(attemptedNavigations).toEqual(["/news/linked-click", "/news/already-read"])
      expect(markRead).toHaveBeenCalledTimes(2)
    } finally {
      document.removeEventListener("click", emulateBrowserDefaultNavigation)
    }
  })

  it("swallows mark-read failures for unread notifications without a link", async () => {
    const state = baseState()
    state.data = [
      {
        id: "unlinked-rejection",
        title: "Unlinked update",
        body: "No destination",
        created_at: "2024-01-01T00:00:00Z",
        read: false,
      },
    ]
    const markRead = vi.fn().mockRejectedValue(new Error("mark-read failed"))
    state.markRead = markRead
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const link = screen.getByText("Unlinked update").closest("a")
    expect(link).toHaveAttribute("href", "#")
    const click = new MouseEvent("click", { bubbles: true, cancelable: true })
    await act(async () => {
      fireEvent(link!, click)
      await Promise.resolve()
    })

    expect(click.defaultPrevented).toBe(true)
    expect(markRead).toHaveBeenCalledTimes(1)
    expect(markRead).toHaveBeenCalledWith("unlinked-rejection")
    expect(link).toBeInTheDocument()
  })

  it("preserves modified navigation when marking an unread link fails", async () => {
    const state = baseState()
    state.data = [
      {
        id: "modified-link-rejection",
        title: "Linked update",
        body: "Open the destination",
        created_at: "2024-01-01T00:00:00Z",
        read: false,
        link: "/news/modified-link-rejection",
      },
    ]
    const markRead = vi.fn().mockRejectedValue(new Error("mark-read failed"))
    state.markRead = markRead
    useNotificationsMock.mockReturnValue(state)

    const attemptedNavigations: string[] = []
    const emulateBrowserDefaultNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return
      const link = event.target.closest("a[href]")
      if (!link) return

      attemptedNavigations.push(link.getAttribute("href")!)
      event.preventDefault()
    }
    document.addEventListener("click", emulateBrowserDefaultNavigation)

    const user = userEvent.setup()
    try {
      render(<NotificationsBell />)
      await user.click(screen.getByRole("button", { name: "Open notifications" }))

      const link = screen.getByText("Linked update").closest("a")
      const modifiedClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
      })
      await act(async () => {
        fireEvent(link!, modifiedClick)
        await Promise.resolve()
      })

      expect(modifiedClick.defaultPrevented).toBe(true)
      expect(attemptedNavigations).toEqual(["/news/modified-link-rejection"])
      expect(markRead).toHaveBeenCalledTimes(1)
      expect(markRead).toHaveBeenCalledWith("modified-link-rejection")
      expect(link).toBeInTheDocument()
    } finally {
      document.removeEventListener("click", emulateBrowserDefaultNavigation)
    }
  })

  it("uses the localized new-notifications label for the unread badge", async () => {
    const state = baseState()
    state.unreadCount = 2
    state.data = [
      {
        id: "unread-1",
        title: "Unread update",
        body: "A new update",
        created_at: "2024-01-01T00:00:00Z",
        read: false,
      },
    ]
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)
    // The bell's name carries the unread count, not only the red dot.
    const trigger = screen.getByRole("button", { name: "Open notifications: 2 unread" })
    await user.click(trigger)

    expect(screen.getByText("2 New")).toBeInTheDocument()
    expect(trigger).toHaveAttribute("data-unread", "")
    expect(document.querySelector(".animate-ping")).toBeInTheDocument()
  })

  it("reflects open state in the trigger styling and bell rotation", async () => {
    useNotificationsMock.mockReturnValue(baseState())
    const user = userEvent.setup()
    render(<NotificationsBell />)
    const trigger = screen.getByRole("button", { name: "Open notifications" })
    const bell = trigger.querySelector("svg")

    expect(trigger).toHaveClass("relative", "nav-action-btn", "group", "text-text-primary")
    expect(trigger).toHaveClass("hover:text-(--primary-main)")
    expect(bell).toHaveClass("nav-action-icon", "bell-wiggle")
    expect(bell).not.toHaveClass("rotate-[-10deg]")

    await user.click(trigger)
    expect(trigger).toHaveClass(
      "bg-(--primary-main)/[calc(var(--opacity-subtle)*100%)]",
      "!border-(--primary-main)/[calc(var(--opacity-soft)*100%)]",
      "text-(--primary-main)"
    )
    expect(trigger).not.toHaveClass("shadow-sm")
    expect(bell).toHaveClass("rotate-[-10deg]")

    await user.click(trigger)
    expect(trigger).toHaveClass("text-text-primary", "hover:text-(--primary-main)")
    expect(bell).not.toHaveClass("rotate-[-10deg]")
  })

  it("uses the trigger geometry and desktop breakpoint at exactly 640px", async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 640,
    })
    const state = baseState()
    useNotificationsMock.mockReturnValue(state)

    const user = userEvent.setup()
    render(<NotificationsBell />)
    const trigger = screen.getByRole("button", { name: "Open notifications" })
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      top: 10,
      left: 20,
      right: 100,
      bottom: 42,
      width: 80,
      height: 32,
      x: 20,
      y: 10,
      toJSON: () => ({}),
    })

    await user.click(trigger)
    const dropdown = screen.getByRole("dialog", { name: "Notifications" })
    expect(dropdown).toHaveStyle({ top: "54px", right: "540px" })
    expectInlineStyleAbsent(dropdown, { width: "calc(100vw - 2rem)" })

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1024,
    })
  })

  it("centres the phone panel on its first open", async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 390,
    })
    try {
      useNotificationsMock.mockReturnValue(baseState())
      const user = userEvent.setup()
      render(<NotificationsBell />)

      await user.click(screen.getByRole("button", { name: "Open notifications" }))
      const dropdown = screen.getByRole("dialog", { name: "Notifications" })
      expect(dropdown).toHaveAttribute("data-motion-x", "-50%")
      expectInlineStyle(dropdown, { width: "calc(100vw - 2rem)" })
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1024,
      })
    }
  })

  it("installs and removes the Escape listener only while open", async () => {
    useNotificationsMock.mockReturnValue(baseState())
    const addEventListener = vi.spyOn(document, "addEventListener")
    const removeEventListener = vi.spyOn(document, "removeEventListener")
    const user = userEvent.setup()
    render(<NotificationsBell />)

    expect(addEventListener.mock.calls.filter(([type]) => type === "keydown")).toHaveLength(0)

    await user.click(screen.getByRole("button", { name: "Open notifications" }))
    const keydownRegistration = addEventListener.mock.calls.find(([type]) => type === "keydown")
    expect(keydownRegistration).toBeDefined()

    await user.keyboard("{Escape}")
    expect(removeEventListener).toHaveBeenCalledWith("keydown", keydownRegistration?.[1])
  })

  it("removes the exact resize handler when the dropdown closes", async () => {
    useNotificationsMock.mockReturnValue(baseState())
    const addEventListener = vi.spyOn(window, "addEventListener")
    const removeEventListener = vi.spyOn(window, "removeEventListener")
    const user = userEvent.setup()
    render(<NotificationsBell />)
    const trigger = screen.getByRole("button", { name: "Open notifications" })

    await user.click(trigger)
    const resizeRegistration = addEventListener.mock.calls.find(
      ([type]) => String(type) === "resize"
    )
    expect(resizeRegistration).toBeDefined()

    await user.click(trigger)
    expect(removeEventListener).toHaveBeenCalledWith("resize", resizeRegistration?.[1])
  })

  it("keeps bulk actions disabled for each in-flight mutation with notifications present", async () => {
    const state = baseState()
    state.data = [
      {
        id: "uuid-1",
        title: "Welcome",
        body: "Hello",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    useNotificationsMock.mockReturnValue(state)
    const user = userEvent.setup()
    const rendered = render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    for (const field of [
      "isLoading",
      "isError",
      "isRefetching",
      "isMarkingAll",
      "isClearing",
    ] as const) {
      state[field] = true
      rendered.rerender(<NotificationsBell />)
      expect(screen.getByTitle("Mark all as read")).toBeDisabled()
      expect(screen.getByTitle("Clear")).toBeDisabled()
      state[field] = false
      rendered.rerender(<NotificationsBell />)
    }
  })

  it("renders existing notifications instead of a spinner during background loading", async () => {
    const state = baseState()
    state.isLoading = true
    state.data = [
      {
        id: "uuid-1",
        title: "Welcome",
        body: "Hello",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    useNotificationsMock.mockReturnValue(state)
    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    expect(screen.getByText("Welcome")).toBeInTheDocument()
    expect(document.querySelector(".animate-spin")).not.toBeInTheDocument()
  })

  it("renders the compact empty state when there are no notifications", async () => {
    useNotificationsMock.mockReturnValue(baseState())
    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    expect(screen.getByText("Nothing yet")).toBeInTheDocument()
    const emptyMessage = screen.getByText("Nothing yet")
    expect(emptyMessage).toHaveClass("text-sm", "font-medium")
    // Full-opacity secondary text keeps the empty state at AA contrast.
    expect(emptyMessage).not.toHaveClass("opacity-medium")
    expect(emptyMessage.parentElement).toHaveClass(
      "p-12",
      "text-center",
      "text-(--text-secondary)",
      "flex",
      "flex-col",
      "items-center",
      "gap-3"
    )
    expect(screen.queryByTitle("Mark as read")).not.toBeInTheDocument()
  })

  it("keeps the panel and bulk-action touch targets on the shared surface contract", async () => {
    const state = baseState()
    state.data = [
      {
        id: "surface-contract",
        title: "Surface contract",
        body: "Verify controls",
        created_at: "2024-01-01T00:00:00Z",
        read: true,
      },
    ]
    useNotificationsMock.mockReturnValue(state)
    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    expect(screen.getByRole("dialog", { name: "Notifications" })).toHaveClass(
      "fixed",
      "z-popover",
      "origin-top-right",
      "max-sm:left-1/2",
      "sm:w-96",
      "overflow-hidden",
      "rounded-xl",
      "border",
      "border-(--border-popover)",
      "bg-(--bg-popover)",
      "text-text-primary",
      "shadow-md"
    )
    // Solid popover tokens only: no blur and no palette ring.
    expect(screen.getByRole("dialog", { name: "Notifications" }).className).not.toMatch(
      /blur|ring-/u
    )
    expect(screen.getByTitle("Mark all as read")).toHaveClass(
      "min-h-11",
      "min-w-11",
      "p-2",
      "text-(--text-secondary)",
      "hover:text-text-primary",
      "hover:bg-(--bg-popover-hover)",
      "rounded-lg",
      "transition-colors",
      "focus-ring-premium",
      "disabled:opacity-soft",
      "disabled:hover:bg-transparent"
    )
    expect(screen.getByTitle("Clear")).toHaveClass(
      "min-h-11",
      "min-w-11",
      "p-2",
      "text-(--text-secondary)",
      "hover:text-error-text",
      "hover:bg-error-bg",
      "rounded-lg",
      "transition-colors",
      "focus-ring-premium",
      "disabled:opacity-soft",
      "disabled:hover:bg-transparent"
    )
  })

  it("exposes exact motion state and reduced-motion variants for the dropdown", async () => {
    motionState.reducedMotion = true
    useNotificationsMock.mockReturnValue(baseState())
    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const dropdown = screen.getByRole("dialog", { name: "Notifications" })
    expect(dropdown).toHaveAttribute("data-motion-initial", "hidden")
    expect(dropdown).toHaveAttribute("data-motion-animate", "visible")
    expect(dropdown).toHaveAttribute("data-motion-exit", "exit")
    const variants = JSON.parse(dropdown.getAttribute("data-motion-variants") ?? "null") as {
      hidden: { opacity: number; y: number; scale: number; x: number | string }
      visible: {
        opacity: number
        y: number
        scale: number
        x: number | string
        transition: { duration: number; ease: string; staggerChildren: number }
      }
      exit: {
        opacity: number
        y: number
        scale: number
        x: number | string
        transition: { duration: number; ease: string }
      }
    }
    expect(variants.hidden).toMatchObject({ opacity: 0, y: 0, scale: 1 })
    expect(variants.visible).toMatchObject({ opacity: 1, y: 0, scale: 1 })
    expect(variants.hidden).not.toHaveProperty("x")
    expect(variants.visible).not.toHaveProperty("x")
    expect(dropdown).toHaveAttribute("data-motion-x", "0")
    expect(variants.visible.transition.duration).toBe(0)
    expect(variants.visible.transition).toMatchObject({
      ease: "easeOut",
      staggerChildren: 0,
    })
    expect(variants.exit).toMatchObject({ opacity: 0, y: 0, scale: 1 })
    expect(variants.exit).not.toHaveProperty("x")
    expect(variants.exit.transition.duration).toBe(0)
    expect(variants.exit.transition.ease).toBe("easeIn")
  })

  it("uses the documented motion durations when reduced motion is not requested", async () => {
    motionState.reducedMotion = false
    useNotificationsMock.mockReturnValue(baseState())
    const user = userEvent.setup()
    render(<NotificationsBell />)
    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const dropdown = screen.getByRole("dialog", { name: "Notifications" })
    const variants = JSON.parse(dropdown.getAttribute("data-motion-variants") ?? "null") as {
      hidden: { y: number }
      visible: { transition: { duration: number } }
      exit: { y: number; transition: { duration: number } }
    }
    // The panel drops in from above and leaves the same way.
    expect(variants.hidden.y).toBe(-10)
    expect(variants.exit.y).toBe(-10)
    expect(variants.visible.transition.duration).toBe(0.2)
    expect(variants.exit.transition.duration).toBe(0.15)
  })

  it("moves focus into the panel without scrolling the page", async () => {
    useNotificationsMock.mockReturnValue(baseState())
    const focus = vi.spyOn(HTMLElement.prototype, "focus")
    const user = userEvent.setup()
    render(<NotificationsBell />)

    await user.click(screen.getByRole("button", { name: "Open notifications" }))

    const panel = screen.getByRole("dialog", { name: "Notifications" })
    const call = focus.mock.instances.indexOf(panel)
    expect(focus.mock.calls[call]).toEqual([{ preventScroll: true }])
    focus.mockRestore()
  })

  describe("dropdown positioning", () => {
    const originalInnerWidth = window.innerWidth

    const setInnerWidth = (width: number) => {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: width,
      })
    }

    afterEach(() => {
      setInnerWidth(originalInnerWidth)
    })

    it("computes desktop coordinates (right offset, no mobile width)", async () => {
      setInnerWidth(1024)
      const state = baseState()
      useNotificationsMock.mockReturnValue(state)

      const user = userEvent.setup()
      render(<NotificationsBell />)

      await user.click(screen.getByRole("button", { name: "Open notifications" }))

      const dropdown = screen.getByRole("heading", { name: "Notifications" }).closest("div")!
        .parentElement!.parentElement as HTMLElement
      // jsdom getBoundingClientRect is all-zero → top = 0 + 12, right = 1024 - 0
      expect(dropdown.style.top).toBe("12px")
      expect(dropdown.style.right).toBe("1024px")
      // Desktop branch leaves width unset (undefined → empty string)
      expect(dropdown.style.width).toBe("")
    })

    it("computes mobile coordinates (no right offset, viewport-relative width)", async () => {
      setInnerWidth(500)
      const state = baseState()
      useNotificationsMock.mockReturnValue(state)

      const user = userEvent.setup()
      render(<NotificationsBell />)

      await user.click(screen.getByRole("button", { name: "Open notifications" }))

      const dropdown = screen.getByRole("heading", { name: "Notifications" }).closest("div")!
        .parentElement!.parentElement as HTMLElement
      expect(dropdown.style.top).toBe("12px")
      // Mobile branch sets right to null → undefined → empty string
      expect(dropdown.style.right).toBe("")
      expectInlineStyle(dropdown, { width: "calc(100vw - 2rem)" })
      const variants = JSON.parse(dropdown.getAttribute("data-motion-variants") ?? "null") as {
        hidden: { x: number | string }
        visible: { x: number | string }
        exit: { x: number | string }
      }
      expect(variants.hidden).not.toHaveProperty("x")
      expect(variants.visible).not.toHaveProperty("x")
      expect(variants.exit).not.toHaveProperty("x")
      expect(dropdown).toHaveAttribute("data-motion-x", "-50%")
    })

    it("recomputes position when the window resizes", async () => {
      setInnerWidth(1024)
      const state = baseState()
      useNotificationsMock.mockReturnValue(state)

      const user = userEvent.setup()
      render(<NotificationsBell />)

      await user.click(screen.getByRole("button", { name: "Open notifications" }))

      const findDropdown = () =>
        screen.getByRole("heading", { name: "Notifications" }).closest("div")!.parentElement!
          .parentElement as HTMLElement

      expect(findDropdown().style.right).toBe("1024px")

      // Shrink below the mobile breakpoint and fire the resize listener
      setInnerWidth(500)
      act(() => {
        window.dispatchEvent(new Event("resize"))
      })

      const dropdown = findDropdown()
      expect(dropdown.style.right).toBe("")
      expectInlineStyle(dropdown, { width: "calc(100vw - 2rem)" })
    })
  })

  describe("click-outside handling", () => {
    it("closes the dropdown when clicking outside the button and dropdown", async () => {
      const state = baseState()
      useNotificationsMock.mockReturnValue(state)

      const user = userEvent.setup()
      render(<NotificationsBell />)

      await user.click(screen.getByRole("button", { name: "Open notifications" }))
      expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()

      // mousedown on document.body — outside both refs → closes
      fireEvent.mouseDown(document.body)

      expect(screen.queryByRole("heading", { name: "Notifications" })).not.toBeInTheDocument()
    })

    it("keeps the dropdown open when clicking inside it", async () => {
      const state = baseState()
      useNotificationsMock.mockReturnValue(state)

      const user = userEvent.setup()
      render(<NotificationsBell />)

      await user.click(screen.getByRole("button", { name: "Open notifications" }))

      const heading = screen.getByRole("heading", { name: "Notifications" })
      // mousedown inside the dropdown → guard short-circuits, stays open
      fireEvent.mouseDown(heading)

      expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()
    })

    it("keeps the dropdown open when clicking the trigger button itself", async () => {
      const state = baseState()
      useNotificationsMock.mockReturnValue(state)

      const user = userEvent.setup()
      render(<NotificationsBell />)

      const openButton = screen.getByRole("button", {
        name: "Open notifications",
      })
      await user.click(openButton)

      // mousedown on the button is inside buttonRef → contains() guard keeps it open
      fireEvent.mouseDown(openButton)

      expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()
    })

    it("removes the document listener on unmount", () => {
      useNotificationsMock.mockReturnValue(baseState())
      const addEventListener = vi.spyOn(document, "addEventListener")
      const removeEventListener = vi.spyOn(document, "removeEventListener")
      const rendered = render(<NotificationsBell />)
      const registration = addEventListener.mock.calls.find(
        ([type]) => String(type) === "mousedown"
      )

      expect(registration).toBeDefined()
      rendered.unmount()
      expect(removeEventListener).toHaveBeenCalledWith("mousedown", registration?.[1])
    })
  })

  describe("keyboard reach and short viewports", () => {
    const withUnread = () => {
      const state = baseState()
      state.data = [
        {
          id: "kb-1",
          title: "Timetable changed",
          body: "Body",
          created_at: "2024-01-01T00:00:00Z",
          read: false,
        },
      ]
      state.unreadCount = 1
      useNotificationsMock.mockReturnValue(state)
      return state
    }

    const openPanel = async () => {
      const user = userEvent.setup()
      render(
        <>
          <NotificationsBell />
          <button type="button">After the bell</button>
        </>
      )
      const trigger = screen.getByRole("button", { name: /^Open notifications/ })
      await user.click(trigger)
      return { user, trigger, panel: screen.getByRole("dialog") }
    }

    it("moves focus into the panel when it opens", async () => {
      withUnread()
      const { panel } = await openPanel()
      expect(panel).toHaveFocus()
      expect(panel).toHaveAttribute("tabindex", "-1")
    })

    it("closes and returns to the bell when Shift+Tab leaves the first control", async () => {
      withUnread()
      const { user, trigger } = await openPanel()
      act(() => screen.getByRole("button", { name: "Mark all as read" }).focus())
      await user.tab({ shift: true })
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(trigger).toHaveFocus()
    })

    it("closes and returns to the bell when Tab leaves the last control", async () => {
      withUnread()
      const { user, trigger } = await openPanel()
      act(() => screen.getByRole("button", { name: "Mark “Timetable changed” as read" }).focus())
      await user.tab()
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(trigger).toHaveFocus()
    })

    it("keeps Tab inside the panel between its first and last controls", async () => {
      withUnread()
      const { user } = await openPanel()
      await user.tab()
      expect(screen.getByRole("button", { name: "Mark all as read" })).toHaveFocus()
      await user.tab()
      expect(screen.getByRole("button", { name: "Clear" })).toHaveFocus()
      expect(screen.getByRole("dialog")).toBeInTheDocument()
    })

    it("closes when focus moves to a control outside the panel", async () => {
      withUnread()
      await openPanel()
      act(() => screen.getByRole("button", { name: "After the bell" }).focus())
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    })

    it("names each mark-read button after its notification", async () => {
      withUnread()
      await openPanel()
      expect(
        screen.getByRole("button", { name: "Mark “Timetable changed” as read" })
      ).toHaveAttribute("title", "Mark as read")
    })

    it("caps the panel at the viewport below its top so the list scrolls instead", async () => {
      withUnread()
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        bottom: 52,
        right: 300,
      } as DOMRect)
      const { panel } = await openPanel()
      expect(panel.getAttribute("style")).toContain("max-height: calc(100dvh - 64px - 1rem)")
      expect(panel).toHaveClass("flex", "flex-col")
    })
  })

  describe("bulk actions", () => {
    it("marks all notifications as read", async () => {
      const state = baseState()
      state.data = [
        {
          id: "uuid-1",
          title: "Welcome",
          body: "",
          created_at: "2024-01-01T00:00:00Z",
          read: false,
        },
      ]
      state.unreadCount = 1
      const markAll = vi.fn().mockResolvedValue(undefined)
      state.markAll = markAll
      useNotificationsMock.mockReturnValue(state)

      const user = userEvent.setup()
      render(<NotificationsBell />)

      await user.click(screen.getByRole("button", { name: "Open notifications: 1 unread" }))
      await user.click(screen.getByTitle("Mark all as read"))

      expect(markAll).toHaveBeenCalledTimes(1)
    })

    it("clears all notifications and closes the dropdown on success", async () => {
      const state = baseState()
      state.data = [
        {
          id: "uuid-1",
          title: "Welcome",
          body: "",
          created_at: "2024-01-01T00:00:00Z",
          read: true,
        },
      ]
      const clearAll = vi.fn().mockResolvedValue(undefined)
      state.clearAll = clearAll
      useNotificationsMock.mockReturnValue(state)

      const user = userEvent.setup()
      render(<NotificationsBell />)

      await user.click(screen.getByRole("button", { name: "Open notifications" }))
      expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()

      await user.click(screen.getByTitle("Clear"))
      // One click only asks: nothing is deleted before the confirmation.
      expect(clearAll).not.toHaveBeenCalled()
      await user.click(await screen.findByRole("button", { name: "Delete" }))

      expect(clearAll).toHaveBeenCalledTimes(1)
      // onSuccess callback flips isOpen → false, unmounting the dropdown
      expect(screen.queryByRole("heading", { name: "Notifications" })).not.toBeInTheDocument()
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      // The panel that held focus is gone, so focus goes back to the bell.
      expect(screen.getByRole("button", { name: "Open notifications" })).toHaveFocus()
    })

    describe("clear confirmation", () => {
      const openConfirmation = async () => {
        const state = baseState()
        state.data = [
          {
            id: "uuid-1",
            title: "Welcome",
            body: "",
            created_at: "2024-01-01T00:00:00Z",
            read: true,
          },
        ]
        const clearAll = vi.fn().mockResolvedValue(undefined)
        state.clearAll = clearAll
        useNotificationsMock.mockReturnValue(state)

        const user = userEvent.setup()
        render(<NotificationsBell />)
        await user.click(screen.getByRole("button", { name: "Open notifications" }))
        await user.click(screen.getByTitle("Clear"))
        // The dialog is loaded when it is first asked for, then takes the focus.
        const dialog = await screen.findByRole("alertdialog")
        await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
        return { user, clearAll }
      }

      it("names what will be deleted and moves focus into the dialog", async () => {
        await openConfirmation()

        const dialog = screen.getByRole("alertdialog", { name: "Delete all notifications?" })
        expect(dialog).toHaveAccessibleDescription("They can't be restored.")
        expect(dialog.contains(document.activeElement)).toBe(true)
      })

      it("keeps every notification when cancelled and returns focus to Clear", async () => {
        const { user, clearAll } = await openConfirmation()

        await user.click(screen.getByRole("button", { name: "Cancel" }))

        expect(clearAll).not.toHaveBeenCalled()
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
        expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()
        expect(screen.getByText("Welcome")).toBeInTheDocument()
        expect(screen.getByTitle("Clear")).toHaveFocus()
      })

      it("keeps every notification when dismissed with Escape, and leaves the panel open", async () => {
        const { user, clearAll } = await openConfirmation()

        await user.keyboard("{Escape}")

        expect(clearAll).not.toHaveBeenCalled()
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
        expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()
        expect(screen.getByTitle("Clear")).toHaveFocus()
      })

      it("does not treat clicks or focus inside the dialog as leaving the panel", async () => {
        const { user, clearAll } = await openConfirmation()

        // The dialog sits outside the panel, so a click on it and the focus that
        // moved into it must not close the panel they belong to.
        fireEvent.mouseDown(screen.getByRole("alertdialog"))
        await user.tab()

        expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()
        expect(clearAll).not.toHaveBeenCalled()
      })

      it("keeps the panel open when a confirmed clear fails", async () => {
        const state = baseState()
        state.data = [
          {
            id: "uuid-1",
            title: "Welcome",
            body: "",
            created_at: "2024-01-01T00:00:00Z",
            read: true,
          },
        ]
        const clearAll = vi.fn().mockRejectedValue(new Error("offline"))
        state.clearAll = clearAll
        useNotificationsMock.mockReturnValue(state)
        const user = userEvent.setup()
        render(<NotificationsBell />)
        await user.click(screen.getByRole("button", { name: "Open notifications" }))
        await user.click(screen.getByTitle("Clear"))

        await user.click(await screen.findByRole("button", { name: "Delete" }))

        expect(clearAll).toHaveBeenCalledTimes(1)
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
        expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()
      })
    })
  })

  describe("arrival time", () => {
    // 15:00 on 7 December 2026 in Moscow.
    const NOW = new Date("2026-12-07T12:00:00.000Z")
    const MSK = "Europe/Moscow"

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(NOW)
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    const renderAt = (data: NotificationsState["data"]) => {
      const state = baseState()
      state.data = data
      useNotificationsMock.mockReturnValue(state)
      render(
        <CampusTimezoneProvider timeZone={MSK}>
          <NotificationsBell />
        </CampusTimezoneProvider>
      )
    }
    const openPanel = (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByRole("button", { name: "Open notifications" }))
    const notification = (id: string, createdAt: string) => ({
      id,
      title: `Title ${id}`,
      body: `Body ${id}`,
      created_at: createdAt,
      read: true,
      link: `/news/${id}`,
    })

    it("tells how long ago each notification arrived and keeps the full time as a tooltip", async () => {
      renderAt([
        notification("recent", "2026-12-07T11:55:00Z"),
        notification("evening", "2026-12-06T18:00:00Z"),
        notification("unreadable", "not a date"),
      ])
      await openPanel(userEvent.setup())

      const recent = screen.getByText("5 minutes ago")
      expect(recent.tagName).toBe("TIME")
      expect(recent).toHaveAttribute("dateTime", "2026-12-07T11:55:00.000Z")
      expect(recent).toHaveAttribute(
        "title",
        formatCampusDateTime("2026-12-07T11:55:00Z", "en-US", MSK)
      )
      expect(screen.getByRole("link", { name: /Title recent/ })).toContainElement(recent)
      expect(screen.getByText("yesterday").tagName).toBe("TIME")
      // An instant the client cannot read gets no time at all.
      expect(screen.getByRole("link", { name: /Title unreadable/ })).toHaveAccessibleName(
        "Title unreadable Body unreadable"
      )
      expect(document.querySelectorAll("time")).toHaveLength(2)
    })

    it("phrases the time in the interface language", async () => {
      translationState.language = "ru"
      renderAt([
        notification("now", "2026-12-07T11:59:30Z"),
        notification("recent", "2026-12-07T11:55:00Z"),
        notification("evening", "2026-12-06T18:00:00Z"),
      ])
      await openPanel(userEvent.setup())

      expect(screen.getByText("just now").tagName).toBe("TIME")
      expect(screen.getByText("5 минут назад").tagName).toBe("TIME")
      expect(screen.getByText("вчера").tagName).toBe("TIME")
    })

    it("measures from the moment the panel opens, not from page load", async () => {
      renderAt([notification("recent", "2026-12-07T11:55:00Z")])
      vi.setSystemTime(new Date(NOW.getTime() + 2 * 60 * 60_000))

      await openPanel(userEvent.setup())

      expect(screen.getByText("2 hours ago").tagName).toBe("TIME")
      expect(screen.queryByText("5 minutes ago")).toBeNull()
    })

    it("keeps the relative time current while the panel stays open", async () => {
      renderAt([notification("recent", "2026-12-07T11:55:00Z")])
      await openPanel(userEvent.setup())
      expect(screen.getByText("5 minutes ago")).toBeInTheDocument()

      vi.setSystemTime(new Date(NOW.getTime() + 10 * 60_000))
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })

      expect(screen.getByText("15 minutes ago").tagName).toBe("TIME")
    })
  })
})

describe("NotificationsBell stacking layer", () => {
  const read = (path: string): string =>
    readFileSync(resolve(process.cwd(), path), "utf8").replace(/\r\n/gu, "\n")
  const layers = new Map(
    [...read("src/styles/tokens/primitives.css").matchAll(/--z-([a-z]+): (-?\d+);/gu)].map(
      ([, name, value]) => [name, Number(value)]
    )
  )

  it("emits the popover layer so the fixed panel stays above page content", () => {
    // Without the utility the class compiled to nothing and the phone
    // notifications panel sat under footer content (z-surface).
    expect(read("src/styles/tailwind.css")).toContain(
      "@utility z-popover {\n  z-index: var(--z-popover);\n}"
    )
    expect(read("src/components/feedback/NotificationsBell.tsx")).toContain(
      '"fixed z-popover origin-top-right"'
    )
    const popover = layers.get("popover") ?? Number.NaN
    expect(popover).toBe(1200)
    expect(popover).toBeGreaterThan(layers.get("surface") ?? Number.POSITIVE_INFINITY)
    expect(popover).toBeGreaterThan(layers.get("dropdown") ?? Number.POSITIVE_INFINITY)
    expect(popover).toBeLessThan(layers.get("modal") ?? Number.NEGATIVE_INFINITY)
  })
})
