import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import EventDetail from "../EventDetail"

const event = {
  id: "event-1",
  title: "Open lecture",
  description: "A practical event description.",
  image_url: "https://example.test/event.jpg",
  event_type: "lecture",
  participant_count: 8,
  is_registered: false,
  is_active: true,
  starts_at: "2026-08-01T10:00:00.000Z",
}

const mocks = vi.hoisted(() => ({
  detail: {} as Record<string, unknown>,
  id: "event-1",
  user: { id: "admin-1", role: "admin" } as { id: string; role: string } | null,
  language: "en",
  detailQueryArgs: [] as unknown[],
  media: { reduced: false, narrow: false },
  navigation: {
    prevId: null as string | null,
    nextId: null as string | null,
    prevTitle: null as string | null,
    nextTitle: null as string | null,
  },
  relatedEvents: [] as unknown[],
  registration: {
    participantCount: 8,
    isRegistered: false,
    isLoading: false,
    register: vi.fn(),
    unregister: vi.fn(),
  },
  onRegistrationNotify: null as ((message: string) => void) | null,
  swipeOptions: null as { onSwipeLeft: () => void; onSwipeRight: () => void } | null,
  navigate: vi.fn(),
  historyCanGoBack: vi.fn(() => false),
  historyBack: vi.fn(),
  invalidateQueries: vi.fn(),
  delete: vi.fn(),
  setEventsHeroId: vi.fn(),
  t: (key: string) => key,
}))

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ id: mocks.id }),
  useNavigate: () => mocks.navigate,
  useRouter: () => ({
    history: {
      canGoBack: mocks.historyCanGoBack,
      back: mocks.historyBack,
    },
  }),
}))

vi.mock("@tanstack/react-query", () => ({
  useIsRestoring: () => false,
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t, i18n: { language: mocks.language } }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user }),
}))

vi.mock("@/api/hooks/events", () => ({
  useEventDetailQuery: (id: string | undefined, language: string) => {
    mocks.detailQueryArgs = [id, language]
    return mocks.detail
  },
  useEventNavigation: () => mocks.navigation,
}))

vi.mock("@/api/client", () => ({ default: { delete: mocks.delete } }))
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) =>
    query.includes("prefers") ? mocks.media.reduced : mocks.media.narrow,
}))
vi.mock("@/hooks/useSwipe", () => ({
  useSwipe: (options: { onSwipeLeft: () => void; onSwipeRight: () => void }) => {
    mocks.swipeOptions = options
    return {}
  },
}))
vi.mock("@/hooks/useRelatedEvents", () => ({ useRelatedEvents: () => mocks.relatedEvents }))
vi.mock("@/hooks/useEventRegistration", () => ({
  useEventRegistration: (options: { onNotify?: (message: string) => void }) => {
    mocks.onRegistrationNotify = options.onNotify ?? null
    return mocks.registration
  },
}))
vi.mock("@/features/events/categories", () => ({ inferEventCategory: () => "lecture" }))
vi.mock("@/utils/eventsTransition", () => ({ setEventsHeroId: mocks.setEventsHeroId }))

vi.mock("@/components/ui/Button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
    leadingIcon,
  }: {
    children: ReactNode
    onClick?: () => void
    disabled?: boolean
    leadingIcon?: ReactNode
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {leadingIcon}
      {children}
    </button>
  ),
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    title,
    confirmText,
    cancelText,
    onConfirm,
    onCancel,
    isLoading,
  }: {
    open: boolean
    title: string
    confirmText: string
    cancelText: string
    onConfirm: () => void
    onCancel: () => void
    isLoading?: boolean
  }) =>
    open ? (
      <div role="alertdialog" aria-label={title}>
        <span data-testid="delete-loading">{String(Boolean(isLoading))}</span>
        <button type="button" onClick={onCancel}>
          {cancelText}
        </button>
        <button type="button" onClick={onConfirm}>
          {confirmText}
        </button>
      </div>
    ) : null,
}))
vi.mock("@/components/ui/Snackbar", () => ({
  default: ({ open, message, onClose }: { open: boolean; message: string; onClose: () => void }) =>
    open ? (
      <div role="status">
        <span>{message}</span>
        <button type="button" onClick={onClose}>
          close snackbar
        </button>
      </div>
    ) : null,
}))
vi.mock("@/components/ui/SEO", async () =>
  vi.importActual<typeof import("@/components/ui/SEO")>("@/components/ui/SEO")
)

vi.mock("@/components/events/EventDetailSkeleton", () => ({
  EventDetailSkeleton: () => <div data-testid="event-detail-skeleton" />,
}))
vi.mock("@/components/events/EventDetailHero", () => ({
  EventDetailHero: ({ imageUrl }: { imageUrl: string }) => <img alt="event" src={imageUrl} />,
}))
vi.mock("@/components/events/EventDetailBody", () => ({
  EventDetailBody: ({
    language,
    isAdmin,
    onRefresh,
    onError,
    onSuccess,
  }: {
    language: string
    isAdmin: boolean
    onRefresh: () => void
    onError: (message: string) => void
    onSuccess: (message: string) => void
  }) => (
    <div data-testid="event-body" data-can-edit={String(isAdmin)}>
      <span data-testid="event-body-language">{language}</span>
      <span>event-body</span>
      <button type="button" onClick={() => void onRefresh()}>
        refresh body
      </button>
      <button type="button" onClick={() => onError("body error")}>
        body error
      </button>
      <button type="button" onClick={() => onSuccess("body success")}>
        body success
      </button>
    </div>
  ),
}))
vi.mock("@/components/events/EventDetailNavigation", () => ({
  EventDetailNavigation: () => <div>event-navigation</div>,
}))
vi.mock("@/components/events/RelatedEvents", () => ({
  RelatedEvents: () => <div>related-events</div>,
}))
vi.mock("@/components/events/EventDetailEditDialog", () => ({
  EventDetailEditDialog: ({
    open,
    onClose,
    onSuccess,
    onError,
  }: {
    open: boolean
    onClose: () => void
    onSuccess: (message: string) => void
    onError: (message: string) => void
  }) =>
    open ? (
      <div>
        <span>event-edit-dialog</span>
        <button type="button" onClick={onSuccess.bind(null, "edit success")}>
          edit success
        </button>
        <button type="button" onClick={onError.bind(null, "edit error")}>
          edit error
        </button>
        <button type="button" onClick={onClose}>
          close edit
        </button>
      </div>
    ) : null,
}))
vi.mock("@/components/events/EventTicketDialog", () => ({
  EventTicketDialog: ({
    open,
    onClose,
    eventId,
    eventTitle,
  }: {
    open: boolean
    onClose: () => void
    eventId: string
    eventTitle: string
  }) =>
    open ? (
      <div>
        <span>{`ticket ${eventId} ${eventTitle}`}</span>
        <button type="button" onClick={onClose}>
          close ticket
        </button>
      </div>
    ) : null,
}))
vi.mock("@/components/events/EventDetailHeader", () => ({
  EventDetailHeader: ({
    title,
    isEnded,
    registrationClosed,
    canManage,
    onShare,
    onRegister,
    onUnregister,
    onTicketOpen,
    onEditOpen,
    onDeleteOpen,
  }: {
    title: string
    isEnded: boolean
    registrationClosed?: boolean
    canManage: boolean
    onShare: () => void
    onRegister: () => void
    onUnregister: () => void
    onTicketOpen?: () => void
    onEditOpen: () => void
    onDeleteOpen: () => void
  }) => (
    <header
      data-ended={String(isEnded)}
      data-registration-closed={String(Boolean(registrationClosed))}
      data-can-manage={String(canManage)}
    >
      <h1>{title}</h1>
      <button type="button" onClick={onShare}>
        share
      </button>
      <button type="button" onClick={onRegister}>
        register
      </button>
      <button type="button" onClick={onUnregister}>
        unregister
      </button>
      <button type="button" onClick={onTicketOpen}>
        ticket
      </button>
      <button onClick={onEditOpen}>edit</button>
      <button onClick={onDeleteOpen}>delete</button>
    </header>
  ),
}))

describe("EventDetail", () => {
  beforeEach(() => {
    mocks.id = "event-1"
    mocks.detail = { data: event, isLoading: false, error: null }
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.language = "en"
    mocks.detailQueryArgs = []
    mocks.media.reduced = false
    mocks.media.narrow = false
    mocks.navigation = { prevId: null, nextId: null, prevTitle: null, nextTitle: null }
    mocks.relatedEvents = []
    mocks.registration.participantCount = 8
    mocks.registration.isRegistered = false
    mocks.registration.isLoading = false
    mocks.registration.register.mockReset()
    mocks.registration.unregister.mockReset()
    mocks.onRegistrationNotify = null
    mocks.swipeOptions = null
    mocks.navigate.mockReset()
    mocks.historyCanGoBack.mockReset().mockReturnValue(false)
    mocks.historyBack.mockReset()
    mocks.invalidateQueries.mockReset().mockResolvedValue(undefined)
    mocks.delete.mockReset().mockResolvedValue(undefined)
    mocks.setEventsHeroId.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    window.history.replaceState(null, "", "/")
  })

  it.each([
    ["en-US", "en"],
    ["ru-RU", "ru"],
  ])("uses its normalized %s locale for detail fetch and body language", (language, expected) => {
    mocks.language = language
    render(<EventDetail />)

    expect(mocks.detailQueryArgs).toEqual(["event-1", expected])
    expect(screen.getByTestId("event-body-language")).toHaveTextContent(expected)
  })

  it.each([
    [
      "an active event that has not ended",
      { is_active: true, ends_at: 60 * 60_000 },
      "false",
      "false",
    ],
    ["an active event whose end has passed", { is_active: true, ends_at: -60_000 }, "true", "true"],
    ["an inactive event", { is_active: false, ends_at: 60 * 60_000 }, "false", "true"],
    ["an active event without an end", { is_active: true, ends_at: null }, "false", "false"],
  ] as const)(
    "closes registration like the backend for %s",
    (_case, state, expectedEnded, expectedClosed) => {
      mocks.detail = {
        data: {
          ...event,
          is_active: state.is_active,
          ends_at:
            state.ends_at === null ? null : new Date(Date.now() + state.ends_at).toISOString(),
        },
        isLoading: false,
        error: null,
      }

      const { container } = render(<EventDetail />)

      const header = container.querySelector("header")
      expect(header).toHaveAttribute("data-ended", expectedEnded)
      expect(header).toHaveAttribute("data-registration-closed", expectedClosed)
    }
  )

  it("shows registration notifications in the snackbar", () => {
    render(<EventDetail />)

    act(() => {
      mocks.onRegistrationNotify?.("refusal text")
    })

    expect(screen.getByRole("status")).toHaveTextContent("refusal text")
  })

  it("renders the skeleton while the event query is loading", () => {
    mocks.detail = { data: undefined, isLoading: true, error: null }

    render(<EventDetail />)

    expect(screen.getByTestId("event-detail-skeleton")).toBeInTheDocument()
    expect(document.title).toBe("events:pageTitle | brandName")
    expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      "events:pageDescription"
    )
  })

  it("renders a navigable not-found state for an HTTP 404", () => {
    const notFoundError = Object.assign(new Error("not found"), {
      isAxiosError: true,
      response: { status: 404 },
    })
    mocks.detail = { data: undefined, isLoading: false, error: notFoundError }

    render(<EventDetail />)

    expect(screen.getByText("events:detail.messages.notFound")).toBeInTheDocument()
    expect(document.title).toBe("events:pageTitle | brandName")
    expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      "events:pageDescription"
    )
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/events" })
  })

  it.each([
    [
      "an HTTP 503",
      Object.assign(new Error("unavailable"), { isAxiosError: true, response: { status: 503 } }),
    ],
    ["a network error", new Error("offline")],
  ])("shows the load-failed message for %s", (_label, error) => {
    mocks.detail = { data: undefined, isLoading: false, error }

    render(<EventDetail />)

    expect(screen.getByText("events:detail.messages.loadFailed")).toBeInTheDocument()
    expect(screen.queryByText("events:detail.messages.notFound")).not.toBeInTheDocument()
  })

  it("shows the load-failed message when the query has no event and no HTTP error", () => {
    mocks.detail = { data: undefined, isLoading: false, error: null }

    render(<EventDetail />)

    expect(screen.getByText("events:detail.messages.loadFailed")).toBeInTheDocument()
    expect(screen.queryByText("events:detail.messages.notFound")).not.toBeInTheDocument()
  })

  it("renders data and completes the administrator edit and delete flow", async () => {
    render(<EventDetail />)

    expect(screen.getByRole("heading", { name: event.title })).toBeInTheDocument()
    // The description section of the (mocked) body shows the description once;
    // the page itself no longer repeats it above that section.
    expect(screen.queryByText(event.description)).not.toBeInTheDocument()
    expect(screen.getByText("event-body")).toBeInTheDocument()
    expect(document.title).toBe("Open lecture | brandName")
    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      event.description
    )
    expect(document.head.querySelector('meta[property="og:image"]')).toHaveAttribute(
      "content",
      event.image_url
    )
    expect(mocks.setEventsHeroId).toHaveBeenCalledWith(event.id)

    fireEvent.click(screen.getByRole("button", { name: "edit" }))
    expect(screen.getByText("event-edit-dialog")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))

    await waitFor(() => {
      expect(mocks.delete).toHaveBeenCalledWith(`/events/${event.id}`)
      expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["events"] })
      expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["dashboard", "events"] })
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/events" })
    })
  })

  it("offers edit and delete to a teacher only on an event they created", () => {
    mocks.user = { id: "teacher-1", role: "teacher" }
    mocks.detail = {
      data: { ...event, created_by: "teacher-2" },
      isLoading: false,
      error: null,
    }
    const { unmount } = render(<EventDetail />)

    expect(screen.getByRole("heading", { name: event.title }).closest("header")).toHaveAttribute(
      "data-can-manage",
      "false"
    )
    expect(screen.getByTestId("event-body")).toHaveAttribute("data-can-edit", "false")
    fireEvent.click(screen.getByRole("button", { name: "edit" }))
    expect(screen.queryByText("event-edit-dialog")).not.toBeInTheDocument()
    unmount()

    mocks.detail = {
      data: { ...event, created_by: "teacher-1" },
      isLoading: false,
      error: null,
    }
    render(<EventDetail />)

    expect(screen.getByRole("heading", { name: event.title }).closest("header")).toHaveAttribute(
      "data-can-manage",
      "true"
    )
    expect(screen.getByTestId("event-body")).toHaveAttribute("data-can-edit", "true")
    fireEvent.click(screen.getByRole("button", { name: "edit" }))
    expect(screen.getByText("event-edit-dialog")).toBeInTheDocument()
  })

  it("wires registration, swipe navigation, body actions, and edit callbacks", async () => {
    mocks.navigation = {
      prevId: "event-0",
      nextId: "event-2",
      prevTitle: "Previous",
      nextTitle: "Next",
    }
    mocks.relatedEvents = [{ id: "related-1" }]
    render(<EventDetail />)

    fireEvent.click(screen.getByRole("button", { name: "register" }))
    fireEvent.click(screen.getByRole("button", { name: "unregister" }))
    expect(mocks.registration.register).toHaveBeenCalledOnce()
    expect(mocks.registration.unregister).toHaveBeenCalledOnce()

    expect(mocks.swipeOptions).not.toBeNull()
    mocks.swipeOptions?.onSwipeLeft()
    mocks.swipeOptions?.onSwipeRight()
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/events/$id",
      params: { id: "event-2" },
    })
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/events/$id",
      params: { id: "event-0" },
    })

    fireEvent.click(screen.getByRole("button", { name: "refresh body" }))
    await waitFor(() => {
      expect(mocks.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["events", "detail", "event-1"],
      })
      expect(mocks.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["events", "list"],
      })
    })

    fireEvent.click(screen.getByRole("button", { name: "body error" }))
    expect(screen.getByRole("status")).toHaveTextContent("body error")
    fireEvent.click(screen.getByRole("button", { name: "close snackbar" }))
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "body success" }))
    expect(screen.getByRole("status")).toHaveTextContent("body success")
    fireEvent.click(screen.getByRole("button", { name: "close snackbar" }))

    fireEvent.click(screen.getByRole("button", { name: "edit" }))
    fireEvent.click(screen.getByRole("button", { name: "edit success" }))
    expect(screen.getByRole("status")).toHaveTextContent("edit success")
    fireEvent.click(screen.getByRole("button", { name: "close snackbar" }))
    fireEvent.click(screen.getByRole("button", { name: "edit" }))
    fireEvent.click(screen.getByRole("button", { name: "edit error" }))
    expect(screen.getByRole("status")).toHaveTextContent("edit error")
    fireEvent.click(screen.getByRole("button", { name: "close edit" }))
    expect(screen.queryByText("event-edit-dialog")).not.toBeInTheDocument()
  })

  it("loads the attendee ticket on demand and drops it once registration ends", async () => {
    mocks.user = { id: "student-1", role: "student" }
    mocks.registration.isRegistered = true
    const view = render(<EventDetail />)
    expect(screen.queryByText(/^ticket event-1/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "ticket" }))
    expect(await screen.findByText("ticket event-1 Open lecture")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "close ticket" }))
    expect(screen.queryByText("ticket event-1 Open lecture")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "ticket" }))
    expect(await screen.findByText("ticket event-1 Open lecture")).toBeInTheDocument()
    mocks.registration.isRegistered = false
    view.rerender(<EventDetail />)
    expect(screen.queryByText("ticket event-1 Open lecture")).not.toBeInTheDocument()
  })

  it("opens the ticket of an untitled event with an empty title", async () => {
    mocks.user = { id: "student-1", role: "student" }
    mocks.registration.isRegistered = true
    mocks.detail = { data: { ...event, title: undefined }, isLoading: false, error: null }
    render(<EventDetail />)

    fireEvent.click(screen.getByRole("button", { name: "ticket" }))

    expect(await screen.findByText(/^ticket event-1\s*$/)).toBeInTheDocument()
  })

  it("opens the ticket for a registered administrator", async () => {
    mocks.registration.isRegistered = true
    render(<EventDetail />)
    fireEvent.click(screen.getByRole("button", { name: "ticket" }))
    expect(await screen.findByText("ticket event-1 Open lecture")).toBeInTheDocument()
  })

  it("does not open a ticket for an unregistered administrator", () => {
    mocks.registration.isRegistered = false
    render(<EventDetail />)
    fireEvent.click(screen.getByRole("button", { name: "ticket" }))
    expect(screen.queryByText(/^ticket /)).not.toBeInTheDocument()
  })

  it("uses native share when available and ignores a cancelled share", async () => {
    const share = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { share })
    mocks.detail = {
      data: { ...event, title: undefined },
      isLoading: false,
      error: null,
    }
    render(<EventDetail />)

    fireEvent.click(screen.getByRole("button", { name: "share" }))
    await waitFor(() =>
      expect(share).toHaveBeenCalledWith({
        title: "",
        url: window.location.href,
      })
    )

    share.mockRejectedValueOnce(new DOMException("cancelled", "AbortError"))
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "share" }))
    })
    expect(share).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("reports an unexpected native share failure", async () => {
    const share = vi.fn().mockRejectedValue(new DOMException("target failed", "DataError"))
    vi.stubGlobal("navigator", { share })
    render(<EventDetail />)

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "share" }))
    })

    expect(screen.getByRole("status")).toHaveTextContent("events:detail.messages.shareFailed")
  })

  it("copies the link when native share is unavailable and reports clipboard failure", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    render(<EventDetail />)

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "share" }))
    })
    expect(writeText).toHaveBeenCalledWith(window.location.href)
    expect(screen.getByRole("status")).toHaveTextContent("events:detail.messages.linkCopied")
    fireEvent.click(screen.getByRole("button", { name: "close snackbar" }))

    writeText.mockRejectedValueOnce(new DOMException("clipboard denied", "NotAllowedError"))
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "share" }))
    })
    expect(writeText).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("status")).toHaveTextContent("events:detail.messages.shareFailed")
  })

  it("handles failed deletion and cancellation without navigating", async () => {
    mocks.delete.mockRejectedValueOnce(new Error("delete failed"))
    render(<EventDetail />)

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith(`/events/${event.id}`))
    expect(await screen.findByRole("status")).toHaveTextContent(
      "events:card.messages.deleteFailure"
    )
    expect(mocks.navigate).not.toHaveBeenCalledWith({ to: "/events" })
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("uses TanStack history back when available and renders narrow inactive events for non-admins", () => {
    mocks.historyCanGoBack.mockReturnValue(true)
    window.history.replaceState(
      { __TSR_index: 1, __TSR_key: "detail-entry" },
      "",
      "/events/event-1"
    )
    mocks.user = { id: "student-1", role: "student" }
    mocks.media.narrow = true
    mocks.language = "ru"
    mocks.detail = {
      data: {
        id: "event-2",
        title: "Inactive seminar",
        event_type_en: "seminar",
        is_active: false,
      },
      isLoading: false,
      error: null,
    }
    render(<EventDetail />)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))
    expect(mocks.historyBack).toHaveBeenCalledOnce()
    expect(mocks.navigate).not.toHaveBeenCalledWith({ to: "/events" })
    expect(screen.queryByAltText("event")).not.toBeInTheDocument()
    expect(screen.queryByText("event-edit-dialog")).not.toBeInTheDocument()
  })

  it("falls back to the events route for a direct TanStack history entry", () => {
    mocks.user = null
    mocks.historyCanGoBack.mockReturnValue(false)
    window.history.replaceState(
      { __TSR_index: 0, __TSR_key: "direct-entry" },
      "",
      "/events/event-1"
    )
    mocks.detail = { data: { id: "event-sparse" }, isLoading: false, error: null }
    render(<EventDetail />)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))

    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/events" })
    expect(mocks.historyBack).not.toHaveBeenCalled()
  })

  it("uses router history availability instead of a foreign history index", () => {
    mocks.historyCanGoBack.mockReturnValue(false)
    window.history.replaceState({ idx: 1 }, "", "/events/event-1")
    const nativeBack = vi.spyOn(window.history, "back").mockImplementation(() => {})
    render(<EventDetail />)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))

    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/events" })
    expect(mocks.historyBack).not.toHaveBeenCalled()
    expect(nativeBack).not.toHaveBeenCalled()
  })

  it("updates the Firefox reading-progress fallback on scroll", () => {
    vi.stubGlobal("CSS", { supports: () => false })
    let frameCallback: FrameRequestCallback | undefined
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frameCallback = callback
      return 1
    })
    Object.defineProperty(document.documentElement, "scrollHeight", {
      value: 2000,
      configurable: true,
    })
    Object.defineProperty(window, "innerHeight", { value: 1000, configurable: true })
    Object.defineProperty(window, "scrollY", { value: 500, configurable: true })
    const { container } = render(<EventDetail />)

    fireEvent.scroll(window)
    fireEvent.scroll(window)
    frameCallback?.(0)

    expect(container.querySelector(".events-reading-progress")).toHaveStyle(
      "transform: scaleX(0.5)"
    )

    Object.defineProperty(document.documentElement, "scrollHeight", {
      value: 1000,
      configurable: true,
    })
    fireEvent.scroll(window)
    frameCallback?.(0)
    expect(container.querySelector(".events-reading-progress")).toHaveStyle("transform: scaleX(0)")
  })

  it("ignores unavailable navigation and a detached progress element", () => {
    vi.stubGlobal("CSS", { supports: () => false })
    let frameCallback: FrameRequestCallback | undefined
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frameCallback = callback
      return 1
    })
    const cancelAnimationFrame = vi.fn()
    vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrame)
    mocks.id = ""

    const { unmount } = render(<EventDetail />)

    mocks.swipeOptions?.onSwipeLeft()
    mocks.swipeOptions?.onSwipeRight()
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.setEventsHeroId).not.toHaveBeenCalled()

    fireEvent.scroll(window)
    unmount()
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1)
    expect(() => frameCallback?.(0)).not.toThrow()
  })

  it("resets local dialog/snackbar state and remounts body when navigating to another event id", () => {
    mocks.id = "event-1"
    const { rerender } = render(<EventDetail />)

    fireEvent.click(screen.getByRole("button", { name: "body success" }))
    expect(screen.getByRole("status")).toHaveTextContent("body success")

    // Navigate to event-2 -> snackbar and local dialog state must reset cleanly.
    mocks.id = "event-2"
    mocks.detail = {
      data: { ...event, id: "event-2", title: "Second event" },
      isLoading: false,
      error: null,
    }
    rerender(<EventDetail />)

    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })
})
